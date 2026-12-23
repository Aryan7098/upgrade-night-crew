// One upgrade (or one base check) as an Omega workflow: the crew's agents are
// registered as tools and joined with branch and loop edges.
//
//   input → prep → wait_ci → triage ─┬─ passing ───────────────────────→ review → gate ─┐
//                    ↑               ├─ flaky-infra → rerun ⟲ wait_ci (once)             │
//                    │               └─ code-break → fix → recheck_ci ─ green ─→ review → gate
//                                                     ↑        │ red         │ rejected  │ rejected
//                                                     └────────┴─────────────┴─ while attempts < MAX_ATTEMPTS ┘
//   (a refused or npm-failed Fixer attempt is tried again inside fix while attempts and budget remain)
//   prep → fix directly for job.refix: a waiting job whose later re-check found a failed SonarQube gate
//   review: a second, read-only Tirion session judges the Fixer's change, for an upgrade
//   and for a base repair alike; jobs without a pushed fix go straight on. approved/skipped
//   → gate; rejected → fix, or needs-human when no attempts or budget remain. A head
//   already reviewed is never reviewed again. It never uses MAX_FIXES.
//   ci-cancelled (only cancelled jobs): rerun once like flaky-infra, cancelled again → out, never fix
//   needs-human, no-ci, timeout, base-broken, ci-cancelled, gave-up, budget, config-error, waiting, passed → out
//
// A loop pass re-runs its body nodes with their original upstream input, so
// nothing travels between steps but the job and a route. Everything a step
// learns (head sha, CI result, history, attempts) goes to the job's state file;
// the next step reads it from there. That is also what makes a resume after a
// kill pick up where it was.

import {
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  tool,
  ToolRegistry,
  toolStep,
  workflowEdge,
} from '@future-agi/omega-core';

import { FixerConfigError } from './agents/fixer.mjs';
import { BASE_BRANCH, baseStatePath, saveTriage, upgradeStatePath } from './agents/prep.mjs';
import { triage } from './agents/triage.mjs';
import { log } from './log.mjs';
import { readJson, writeJsonAtomic } from './state.mjs';
import { traceSpan } from './trace.mjs';

export const DEFAULT_MAX_ATTEMPTS = 3;
export const WORKFLOW_ID = 'night-shift-upgrade';
/** The main path, for "step N of M" on resume (rerun counts as wait_ci). */
export const PIPELINE = ['prep', 'wait_ci', 'triage', 'fix', 'recheck_ci', 'review', 'gate'];
const DEFAULT_RETRY = { maxAttempts: 3, backoffMs: 10_000, backoffFactor: 3, maxIntervalMs: 30_000 };

export const isBase = (job) => job?.base === true;
/** Tirion's cost so far in a job's state: every attempt and review with a cost. */
export const costOf = (state) =>
  [...(state?.attempts ?? []), ...(state?.reviews ?? [])].reduce((n, s) => n + (typeof s?.costUsd === 'number' && Number.isFinite(s.costUsd) ? s.costUsd : 0), 0);
export const jobStatePath = (job) => (isBase(job) ? baseStatePath(job.repo) : upgradeStatePath(job.repo, job.upstreamPr));
const short = (sha) => String(sha ?? '').slice(0, 7);
const LOG_TEXT_MAX = 200;
/** One line of at most 200 characters for the night log. */
const clip = (text) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > LOG_TEXT_MAX ? `${flat.slice(0, LOG_TEXT_MAX - 1)}…` : flat;
};
const REVIEW_STATUSES = new Set(['approved', 'rejected', 'skipped']);

/** A Reviewer result as saved in state (never trusts its shape). */
function normalizeReview(r) {
  const status = REVIEW_STATUSES.has(r?.status) ? r.status : 'skipped';
  const reasons = Array.isArray(r?.reasons) ? r.reasons.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  if (status === 'rejected' && reasons.length === 0) return { status: 'skipped', reasons: ['a reject without reasons'], summary: '', costUsd: null };
  if (status === 'skipped' && reasons.length === 0) reasons.push(String(r?.reason ?? 'no reason given'));
  return { status, reasons, summary: String(r?.summary ?? '').trim(), costUsd: typeof r?.costUsd === 'number' ? r.costUsd : null };
}

async function patchState(job, fields) {
  const file = jobStatePath(job);
  const state = { ...(await readJson(file, {})), ...fields };
  await writeJsonAtomic(file, state);
  return state;
}

/** Thrown for a Tirion "retry-later" so the step's retry with backoff takes over. */
export class RetryLaterError extends Error {}

/** Fixer outcomes that push nothing but count as an attempt: tried again inside the fix step. */
export const RETRY_IN_STEP = new Set(['refused', 'npm-failed']);
const IN_STEP_ENDING = {
  refused: 'Tirion was refused a permission',
  'npm-failed': 'npm could not update package-lock.json',
};

/**
 * The step logic, separate from Omega so it can be read (and tested) on its own.
 * deps: {ops, maxAttempts, budget: {allowed(), use()}, savedRunIds(job, sha),
 * onRunIds(job, sha, ids), logger}. ops are the agents (see night.mjs realOps).
 */
export function createSteps(deps) {
  const { ops, maxAttempts = DEFAULT_MAX_ATTEMPTS, logger = log } = deps;
  const label = (job) => (isBase(job) ? `${job.repo}#base` : `${job.repo}#${job.upstreamPr}`);
  const end = (job, status, reason = '') => ({ job, route: 'end', status, reason });

  // Another Fixer attempt, or give up.
  function fixOrEnd(job, state, why) {
    const done = state.fixAttempts ?? 0;
    if (done >= maxAttempts) return end(job, 'gave-up', `still failing after ${done} Tirion attempt${done === 1 ? '' : 's'}: ${why}`);
    return { job, route: 'fix' };
  }

  async function waitCi(job) {
    const state = await readJson(jobStatePath(job), {});
    const sha = state.headSha;
    const runIds = deps.savedRunIds?.(job, sha) ?? state.reruns?.[sha]?.runIds ?? [];
    // After a finished re-run only its new attempt counts (never the result it re-ran).
    const rerun = state.reruns?.[sha];
    const minAttempts = rerun && !rerun.pending ? (rerun.minAttempts ?? {}) : {};
    const ci = await ops.waitForCi(job, sha, { runIds, minAttempts, onRunIds: (ids) => deps.onRunIds?.(job, sha, ids) });
    await patchState(job, { ci: { ...ci, headSha: sha } });
    return { ...ci, headSha: sha };
  }

  async function classify(job) {
    const state = await readJson(jobStatePath(job), {});
    const baseCi = isBase(job) ? null : ((await readJson(baseStatePath(job.repo), {})).ci ?? null);
    const result = triage(state.ci, baseCi);
    await saveTriage(jobStatePath(job), result, state.headSha, { class: result.class, keyLine: result.keyLine });
    logger('triage', `${label(job)}@${short(state.headSha)} ${result.class}${result.keyLine ? `: ${result.keyLine}` : ''}`);
    return { state: await readJson(jobStatePath(job), {}), result };
  }

  // Save one head sha's re-run record next to the others.
  async function saveRerun(job, sha, record) {
    const latest = await readJson(jobStatePath(job), {});
    await patchState(job, { reruns: { ...(latest.reruns ?? {}), [sha]: { at: new Date().toISOString(), ...record } } });
  }

  // Ask GitHub to re-run the failed jobs once per head sha. {ok, reason, minAttempts}.
  // The attempts before the POST are saved first (pending): a restart then never posts twice.
  async function rerunOnce(job, state) {
    const sha = state.headSha;
    const prev = state.reruns?.[sha];
    const runIds = [...new Set((state.ci?.failedJobs ?? []).map((j) => j.runId).filter(Boolean))];
    const ids = prev?.pending && prev.runIds?.length ? prev.runIds : runIds.length > 0 ? runIds : (state.ci?.runIds ?? []);
    const options = { before: prev?.pending ? prev.attemptsBefore : undefined, onBefore: (attemptsBefore) => saveRerun(job, sha, { runIds: ids, attemptsBefore, pending: true }) };
    const res = ids.length > 0 ? await ops.rerun(job, ids, options) : { ok: false, reason: 'no workflow run to re-run' };
    await saveRerun(job, sha, { runIds: ids, ok: res.ok, ...(res.minAttempts ? { minAttempts: res.minAttempts } : {}) });
    if (!res.ok) logger('triage', `${label(job)}@${short(sha)} could not re-run: ${res.reason}, treating as not flaky`);
    return res;
  }

  // No finished re-run for this head yet (a pending one was cut short by a kill).
  const notRerun = (state) => !state.reruns?.[state.headSha] || state.reruns[state.headSha].pending === true;

  // What happens after a triage result; `afterFix` is true for recheck_ci.
  function routeTriage(job, state, result, afterFix) {
    switch (result.class) {
      case 'passing': {
        const fixed = (state.attempts ?? []).some((a) => a.status === 'pushed');
        if (isBase(job) && !fixed) return end(job, 'healthy', 'the base CI passes as it is');
        return { job, route: 'review' };
      }
      case 'flaky-infra':
        if (notRerun(state)) return { job, route: afterFix ? 'rerun-inline' : 'rerun' };
        return fixOrEnd(job, state, result.keyLine);
      // Only cancelled jobs: re-run once, then end; never the Fixer, never the gate.
      case 'ci-cancelled':
        if (notRerun(state)) return { job, route: afterFix ? 'rerun-inline' : 'rerun' };
        return end(job, 'ci-cancelled', result.keyLine);
      case 'base-broken':
        return end(job, 'base-broken', result.keyLine);
      case 'no-ci':
      case 'timeout':
        return end(job, result.class, result.keyLine);
      default:
        return fixOrEnd(job, state, result.keyLine);
    }
  }

  return {
    async prep({ job }) {
      // A waiting job whose re-check found a failed SonarQube gate: straight back
      // to the Fixer, which reads the issues from state.ci.
      if (job.refix) return fixOrEnd(job, await readJson(jobStatePath(job), {}), 'the SonarQube quality gate failed');
      const r = await ops.prep(job);
      await patchState(job, {
        name: job.repo,
        ...(isBase(job) ? {} : { upstreamPr: job.upstreamPr, jobId: job.id }),
        branch: r.branch,
        ...(r.baseRef ? { baseRef: r.baseRef } : {}),
        ...(r.headSha ? { headSha: r.headSha } : {}),
        ...(r.pr ? { pr: r.pr.number, prUrl: r.pr.url } : {}),
      });
      if (r.status === 'needs-human') return end(job, 'needs-human', r.reason);
      return { job, route: 'wait' };
    },

    async wait_ci({ job }) {
      await waitCi(job);
      return { job, route: 'triage' };
    },

    async triage({ job }) {
      const { state, result } = await classify(job);
      return routeTriage(job, state, result, false);
    },

    async rerun({ job }) {
      const state = await readJson(jobStatePath(job), {});
      const res = await rerunOnce(job, state);
      if (res.ok) return { job, route: 'wait' };
      if (state.class === 'ci-cancelled') return end(job, 'ci-cancelled', `${state.keyLine}; the re-run failed: ${res.reason}`);
      return fixOrEnd(job, state, state.keyLine ?? 'flaky CI that could not be re-run');
    },

    // One Fixer attempt; a refused or npm-failed one is tried again right here
    // while attempts and budget remain, then the job gives up.
    async fix({ job }) {
      let tries = 0;
      let last = null;
      for (;;) {
        if (deps.budget && !deps.budget.allowed()) {
          if (!last) return end(job, 'budget', 'MAX_FIXES reached for tonight');
          return end(job, 'gave-up', `${last}; MAX_FIXES reached for tonight`);
        }
        let r;
        try {
          r = await ops.fix(job);
        } catch (err) {
          if (err instanceof FixerConfigError) return end(job, 'config-error', err.reason);
          throw err;
        }
        if (r.status === 'retry-later') {
          // Tirion never ran: no MAX_FIXES budget used. night.mjs defers the job
          // (no ledger entry) when the step's retries run out.
          await patchState(job, { tirionUnavailable: { at: new Date().toISOString(), reason: r.reason ?? '' } });
          throw new RetryLaterError(`Tirion unavailable: ${r.reason}`);
        }
        await deps.budget?.use?.();
        const state = await readJson(jobStatePath(job), {});
        if (state.tirionUnavailable) {
          const { tirionUnavailable: _gone, ...rest } = state;
          await writeJsonAtomic(jobStatePath(job), rest);
        }
        tries += 1;
        if (RETRY_IN_STEP.has(r.status)) {
          const done = Math.max(state.fixAttempts ?? 0, tries);
          last = `${IN_STEP_ENDING[r.status]} on attempt ${done} of ${maxAttempts}: ${r.reason ?? ''}`.trim();
          if (done >= maxAttempts) return end(job, 'gave-up', last);
          logger('fixer', `${label(job)}: attempt ${done} ${r.status}, trying again (${done} of ${maxAttempts} attempts used)`);
          continue;
        }
        if (r.status !== 'pushed') return end(job, r.status ?? 'gave-up', r.reason ?? '');
        await patchState(job, { headSha: r.sha });
        return { job, route: 'wait' };
      }
    },

    async recheck_ci({ job }) {
      await waitCi(job);
      let { state, result } = await classify(job);
      let next = routeTriage(job, state, result, true);
      if (next.route === 'rerun-inline') {
        const res = await rerunOnce(job, state);
        if (res.ok) {
          await waitCi(job);
          ({ state, result } = await classify(job));
          next = routeTriage(job, state, result, true);
        } else if (result.class === 'ci-cancelled') {
          next = end(job, 'ci-cancelled', `${result.keyLine}; the re-run failed: ${res.reason}`);
        } else {
          next = fixOrEnd(job, state, result.keyLine);
        }
        if (next.route === 'rerun-inline') next = fixOrEnd(job, state, result.keyLine);
      }
      return next;
    },

    // A second, read-only Tirion session judges the Fixer's change. It can send
    // the job back to the Fixer, never stop it: anything odd is 'skipped'.
    async review({ job }) {
      const state = await readJson(jobStatePath(job), {});
      const pushed = (state.attempts ?? []).some((a) => a.status === 'pushed');
      // A base repair is reviewed like an upgrade's fix; a base or upgrade with no pushed fix is not.
      if (!pushed || !ops.review) return { job, route: 'gate' };
      const sha = state.headSha;
      let r;
      if (state.review?.sha === sha && REVIEW_STATUSES.has(state.review.status)) {
        // Saved before a restart: never review the same head twice.
        r = normalizeReview(state.review);
        logger('reviewer', `${label(job)}: ${short(sha)} already reviewed (${r.status}), not reviewing again`);
      } else {
        logger('reviewer', `${label(job)}: reviewing ${short(sha)}`);
        try {
          r = normalizeReview(await ops.review(job, state));
        } catch (err) {
          r = normalizeReview({ status: 'skipped', reasons: [`the Reviewer failed: ${err?.message ?? err}`] });
        }
        const latest = await readJson(jobStatePath(job), {});
        const saved = { sha, ...r, at: new Date().toISOString() };
        const totalCostUsd = r.costUsd !== null ? Math.round(((latest.totalCostUsd ?? 0) + r.costUsd) * 100) / 100 : latest.totalCostUsd;
        await patchState(job, { review: saved, reviews: [...(latest.reviews ?? []), saved], ...(totalCostUsd !== undefined ? { totalCostUsd } : {}) });
        if (r.status === 'approved') logger('reviewer', `${label(job)}: approved: ${clip(r.summary || 'no summary')}`);
        else if (r.status === 'rejected') logger('reviewer', `${label(job)}: rejected: ${clip(r.reasons.join('; '))}`);
        else logger('reviewer', `${label(job)}: skipped (${clip(r.reasons[0])}), going on to the gate`);
      }
      if (r.status !== 'rejected') return { job, route: 'gate' };
      const why = `a reviewer rejected the fix: ${r.reasons.join('; ')}`;
      const after = await patchState(job, { ci: { ...(state.ci ?? {}), reviewReasons: r.reasons } });
      const noBudget = deps.budget && !deps.budget.allowed();
      // Out of attempts or budget: a human decides, and the PR stays a draft (the gate never runs).
      if ((after.fixAttempts ?? 0) >= maxAttempts || noBudget) return end(job, 'needs-human', why);
      return fixOrEnd(job, after, why);
    },

    async gate({ job }) {
      const state = await readJson(jobStatePath(job), {});
      const g = await ops.gate(job, state.ci);
      const ci =
        g.status === 'gate-failed'
          ? { ...state.ci, sonarIssues: g.issues }
          : g.status === 'policy-rejected'
            ? { ...state.ci, gateReasons: g.reasons }
            : state.ci;
      const after = await patchState(job, { ci, gate: { ...g, at: new Date().toISOString() } });
      if (['gate-failed', 'policy-rejected', 'ci-failed'].includes(g.status)) {
        return fixOrEnd(job, after, (g.reasons ?? []).join('; '));
      }
      return { ...end(job, g.status, (g.reasons ?? []).join('; ')), prUrl: g.prUrl ?? null };
    },
  };
}

/**
 * A step's {job}: the run input at prep, else the previous tool result's
 * content. A step fed by two edges (review after triage and after recheck_ci)
 * gets a join, {inputs: [...]}; the newest one counts.
 */
export function stepInput(input) {
  if (Array.isArray(input?.inputs)) return stepInput(input.inputs.at(-1));
  return input?.content ?? input;
}

const is = (route) => ({ path: 'output.content.route', equals: route });
const isNot = (route) => ({ path: 'output.content.route', equals: route, not: true });
const loopEdge = (source, target, whileRoute, maxPasses) => ({
  id: `${source}-loop-${target}`,
  source,
  target,
  kind: 'next',
  label: `${whileRoute}, again`,
  loop: { until: isNot(whileRoute), maxPasses },
});

/**
 * The workflow and the tools behind it. Returns {workflow, registry, steps}.
 * `retry` is the step retry (Tirion and network calls); tests pass {maxAttempts: 1}.
 */
export function createUpgradeWorkflow(deps) {
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const steps = createSteps({ ...deps, maxAttempts });
  const tools = Object.entries(steps).map(([name, run]) =>
    tool({
      name: `night_${name}`,
      description: `Upgrade Night Crew step: ${name}`,
      inputSchema: { type: 'object', additionalProperties: true },
      // A step's input is the previous step's tool result ({content}), or the run input at prep.
      // Each step is one trace span inside its job's span: ids and outcomes only.
      execute: async (input) => {
        const args = stepInput(input);
        const job = args?.job;
        const before = job ? costOf(await readJson(jobStatePath(job), {})) : 0;
        return traceSpan(`step:${name}`, () => run(args), async (r) => {
          const state = job ? await readJson(jobStatePath(job), {}) : {};
          return { jobId: job?.id ?? null, step: name, route: r?.route ?? null, status: r?.status ?? null, sha: state.headSha ?? null, costUsd: Math.round((costOf(state) - before) * 100) / 100 };
        });
      },
    }),
  );
  const registry = new ToolRegistry({ validateInput: false });
  for (const t of tools) registry.register(t);

  const step = (id) => toolStep(id, `night_${id}`);
  const passes = maxAttempts + 1;
  const { workflow } = defineWorkflow({
    id: WORKFLOW_ID,
    name: 'Upgrade Night Crew: one upgrade',
    steps: [inputStep('input'), ...PIPELINE.slice(0, 3).map(step), step('rerun'), ...PIPELINE.slice(3).map(step), outputStep('out')],
    stepDefaults: { retry: deps.retry ?? DEFAULT_RETRY },
    edges: [
      workflowEdge('input', 'prep'),
      workflowEdge('prep', 'wait_ci', { kind: 'branch', condition: is('wait') }),
      workflowEdge('prep', 'fix', { kind: 'branch', condition: is('fix') }),
      workflowEdge('prep', 'out', { kind: 'fallback' }),
      workflowEdge('wait_ci', 'triage'),
      workflowEdge('triage', 'review', { kind: 'branch', condition: is('review') }),
      workflowEdge('triage', 'rerun', { kind: 'branch', condition: is('rerun') }),
      workflowEdge('triage', 'fix', { kind: 'branch', condition: is('fix') }),
      workflowEdge('triage', 'out', { kind: 'fallback' }),
      loopEdge('rerun', 'wait_ci', 'wait', 2),
      workflowEdge('rerun', 'fix', { kind: 'branch', condition: is('fix') }),
      workflowEdge('rerun', 'out', { kind: 'fallback' }),
      workflowEdge('fix', 'recheck_ci', { kind: 'branch', condition: is('wait') }),
      workflowEdge('fix', 'out', { kind: 'fallback' }),
      loopEdge('recheck_ci', 'fix', 'fix', passes),
      workflowEdge('recheck_ci', 'review', { kind: 'branch', condition: is('review') }),
      workflowEdge('recheck_ci', 'out', { kind: 'fallback' }),
      workflowEdge('review', 'gate', { kind: 'branch', condition: is('gate') }),
      loopEdge('review', 'fix', 'fix', passes),
      workflowEdge('review', 'out', { kind: 'fallback' }),
      loopEdge('gate', 'fix', 'fix', passes),
      workflowEdge('gate', 'out', { kind: 'fallback' }),
    ],
  });
  return { workflow, registry, steps };
}

/** A runner for the workflow; onEvent sees workflow.checkpointed among others. */
export function createRunner(registry, onEvent) {
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: registry }), journal: false, maxSupersteps: 200, onEvent });
}

/** "step 2 of 6" for a checkpoint: where the resume goes next on the main path. */
export function progressOf(checkpoint) {
  const next = checkpoint?.nextNodeIds?.[0];
  const at = PIPELINE.indexOf(next === 'rerun' ? 'wait_ci' : next);
  return { step: at === -1 ? PIPELINE.length : at + 1, total: PIPELINE.length, node: next ?? 'out' };
}

/** The job outcome from a finished run: {status, reason, prUrl}. */
export function outcomeOf(run) {
  if (run.status !== 'succeeded') {
    const failed = (run.steps ?? []).filter((s) => s.status === 'failed').at(-1);
    const why = run.statusReason ?? (failed ? `${failed.nodeId}: ${failed.error ?? 'failed'}` : '');
    return { status: 'error', reason: `workflow ${run.status}${why ? `: ${why}` : ''}` };
  }
  const content = run.output?.content ?? run.output ?? {};
  if (content.route === 'end') return { status: content.status, reason: content.reason ?? '', prUrl: content.prUrl ?? null };
  return { status: 'gave-up', reason: `stopped at route "${content.route}" (loop limit)` };
}

export { BASE_BRANCH };
