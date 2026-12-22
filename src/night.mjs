// The night loop ("npm run night"), after Omega cookbook 39 (crash-safe workflow):
//
//   1. "shift started"; if state/checkpoint.json exists, resume that workflow first
//      ("picked up again from step N of M (<job id>)")
//   2. per target: sync the fork, run the base check workflow (a base job), and
//      record whether upgrades build on night-shift/base
//   3. scout every target (once a night), then one workflow per queued job that
//      is not in state/ledger.jsonl yet
//   4. until SHIFT_END: every 30 min re-scout and re-check gates still "waiting";
//      a heartbeat every 10 min
//   5. at SHIFT_END the Reporter, exit 0
//
// Every workflow.checkpointed event is saved atomically to state/checkpoint.json,
// with the CI run ids being polled; a finished workflow goes to the ledger and the
// checkpoint is cleared. SIGINT/SIGTERM log "process stopped" and leave state as
// it is. A Fixer config-error stops the night with exit code 2. When Tirion stays
// unavailable (exit 75, plan limit) a job is deferred: no ledger entry, tried
// again at the next watch. A step that errors (crash, network, GitHub down) is
// deferred the same way up to 3 times (count in the job's state file), then
// ledgered as 'error'. A night that stops early (config error, unexpected
// error) still gets its morning report, saying when and why it stopped.
// Gave-up reasons in night.log and the ledger are cut to their first sentence
// (max 200 characters); the job's state file keeps the full text.
//
// The shift date is fixed when the night starts: the date in
// state/checkpoint.json when resuming, else the running shift's date from
// state/night.json, else today. Every log line, ledger entry and the morning
// report go to runs/<shiftDate>/, also after midnight and after a restart.

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { rerunFailedJobs, waitForCi } from './agents/ciwatch.mjs';
import { runAttempt, shortSummary } from './agents/fixer.mjs';
import { gate } from './agents/gatekeeper.mjs';
import { baseRefFor, BASE_BRANCH, checkBase, prepUpgrade, readBaseState, syncFork } from './agents/prep.mjs';
import { report } from './agents/reporter.mjs';
import { review } from './agents/reviewer.mjs';
import { scout } from './agents/scout.mjs';
import { loadEnv, settings } from './env.mjs';
import { createGit } from './git.mjs';
import { createGitHub, GitHubError } from './github.mjs';
import { localDate, log, setShiftDate } from './log.mjs';
import {
  appendLedger,
  clearCheckpoint,
  loadCheckpoint,
  queuePath,
  readJson,
  readLedger,
  saveCheckpoint,
  stateDir,
  writeJsonAtomic,
} from './state.mjs';
import { createRunner, createUpgradeWorkflow, DEFAULT_MAX_ATTEMPTS, isBase, jobStatePath, outcomeOf, progressOf } from './workflow.mjs';

const MINUTE_MS = 60_000;
const REASON_MAX_CHARS = 200;
// How often a job whose step errored is deferred before it is ledgered as 'error'.
export const MAX_ERROR_DEFERRALS = 3;
// Omega refuses to resume a checkpoint written under a different workflow graph.
const OLDER_GRAPH = /graph|fingerprint/i;
const WATCH_MS = 30 * MINUTE_MS;
const HEARTBEAT_MS = 10 * MINUTE_MS;
export const EXIT_CONFIG_ERROR = 2;

export const nightPath = () => path.join(stateDir(), 'night.json');
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The next local HH:MM after `now` (today, or tomorrow when it has passed). */
export function shiftEndAfter(now, { hour, minute }) {
  const end = new Date(now);
  end.setHours(hour, minute, 0, 0);
  if (end.getTime() <= now) end.setDate(end.getDate() + 1);
  return end.getTime();
}

const baseJobFor = (name, night) => ({ id: `${name}#base@${night}`, repo: name, base: true });

/** The real agents, in the shape workflow.mjs expects. */
export function realOps(targets) {
  const gh = createGitHub();
  const git = createGit();
  const targetOf = (job) => {
    const target = targets.find((t) => t.name === job.repo);
    if (!target) throw new Error(`unknown target ${job.repo}`);
    return target;
  };
  return {
    syncFork: (target) => syncFork(target, { gh }),
    scout: (target) => scout(target, { gh }),
    async prep(job) {
      const target = targetOf(job);
      if (isBase(job)) return { status: 'ready', ...(await checkBase(target, { gh, git })) };
      return prepUpgrade(job, baseRefFor(target, await readBaseState(target.name)), { gh, git, target });
    },
    waitForCi: (job, sha, { runIds, onRunIds }) => waitForCi(targetOf(job).fork, sha, { gh, runIds, onRunIds }),
    async rerun(job, runIds) {
      try {
        await rerunFailedJobs(targetOf(job).fork, runIds, { gh });
        return { ok: true };
      } catch (err) {
        if (err instanceof GitHubError && err.status >= 400 && err.status < 500) return { ok: false, reason: err.message.replace(/^.*failed: /, '') };
        throw err;
      }
    },
    fix: (job) => runAttempt(targetOf(job), isBase(job) ? 'base' : String(job.upstreamPr), { gh, git }),
    gate: (job, ci) => gate(job, ci, { target: targetOf(job), gh, git, statePath: jobStatePath(job), memory: true }),
    // Never throws: anything that goes wrong is 'skipped'.
    review: (job, state) => review(job, { target: targetOf(job), git, state, statePath: jobStatePath(job) }),
  };
}

/**
 * Run the night. Resolves the exit code (0, or 2 on a Fixer config error).
 * options: targets, ops, logger, now, sleep, shiftEndAt, watchMs, heartbeatMs,
 * maxFixes, maxAttempts, retry, reporter.
 */
export async function runNight(options = {}) {
  const previousPin = setShiftDate(null);
  // runShift puts its morning report here once the shift is set up, so an
  // unexpected error still gets one.
  const hooks = {};
  try {
    return await runShift(options, hooks);
  } catch (err) {
    await hooks.morning?.(`unexpected error: ${err?.message ?? err}`);
    throw err;
  } finally {
    setShiftDate(previousPin);
  }
}

async function runShift(options, hooks = {}) {
  const logger = options.logger ?? log;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const targets = options.targets;
  const ops = options.ops ?? realOps(targets);
  const config = options.maxFixes === undefined || options.shiftEnd === undefined ? settings() : {};
  const maxFixes = options.maxFixes ?? config.maxFixes;
  const watchMs = options.watchMs ?? WATCH_MS;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;

  // The night's own record: which night it is, when it ends, scouting, Tirion budget.
  // The shift date is fixed here, before the first log line, and never changes.
  const saved = await loadCheckpoint();
  let meta = await readJson(nightPath(), null);
  const freshNight = !meta || now() >= meta.shiftEndAt;
  const shiftDate = (typeof saved?.shiftDate === 'string' && saved.shiftDate) || (freshNight ? localDate(new Date(now())) : meta.night);
  const saveMeta = async (fields) => {
    meta = { ...meta, ...fields };
    await writeJsonAtomic(nightPath(), meta);
  };
  if (freshNight) {
    const shiftEndAt = options.shiftEndAt ?? shiftEndAfter(now(), options.shiftEnd ?? config.shiftEnd);
    meta = { night: shiftDate, shiftEndAt, scouted: false, fixesUsed: 0 };
    await writeJsonAtomic(nightPath(), meta);
  } else if (meta.night !== shiftDate) {
    await saveMeta({ night: shiftDate });
  }
  setShiftDate(shiftDate);
  logger('night', `shift started, ends ${new Date(meta.shiftEndAt).toTimeString().slice(0, 5)}, ${targets.length} repos, Tirion ${meta.fixesUsed}/${maxFixes}`);

  // The checkpoint record of the running workflow: written on every
  // workflow.checkpointed and whenever new CI run ids appear.
  let current = null;
  const budget = {
    allowed: () => meta.fixesUsed < maxFixes,
    use: () => saveMeta({ fixesUsed: meta.fixesUsed + 1 }),
  };
  const { workflow, registry } = createUpgradeWorkflow({
    ops,
    logger,
    budget,
    maxAttempts: options.maxAttempts ?? (Number.parseInt(process.env.MAX_ATTEMPTS || '', 10) || DEFAULT_MAX_ATTEMPTS),
    retry: options.retry,
    savedRunIds: (job, sha) => (current?.jobId === job.id ? current.runIds?.[sha] : undefined),
    onRunIds: async (job, sha, ids) => {
      if (current?.jobId !== job.id) return;
      current = { ...current, runIds: { ...current.runIds, [sha]: ids } };
      if (current.checkpoint) await saveCheckpoint(current);
    },
  });
  const runner = createRunner(registry, async (event) => {
    if (event.kind === 'workflow.checkpointed' && current) {
      current = { ...current, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint };
      await saveCheckpoint(current);
    }
  });

  // Why the night stopped early ({at, reason}), for the morning report.
  let stopped = null;
  let reported = false;
  /**
   * The morning report, also when the night stops early (`why`). A Reporter
   * failure is logged and changes nothing else.
   */
  async function morning(why = null) {
    if (reported) return;
    reported = true;
    if (why && !stopped) stopped = { at: now(), reason: why };
    try {
      const ledger = await readLedger();
      await (options.reporter ?? report)({
        night: meta.night,
        date: localDate(new Date(now())),
        folder: shiftDate,
        ledger,
        logger,
        endedAt: stopped?.at ?? now(),
        ...(stopped ? { stopped } : {}),
      });
    } catch (err) {
      logger('night', `morning report failed: ${err?.message ?? err}`);
    }
    if (stopped) logger('night', `shift stopped at ${new Date(stopped.at).toTimeString().slice(0, 5)}: ${stopped.reason}`);
    else logger('night', 'shift ended');
  }
  hooks.morning = morning;
  const stopEarly = async () => {
    await morning();
    return EXIT_CONFIG_ERROR;
  };

  const done = new Map((await readLedger()).map((entry) => [entry.id, entry]));
  // Jobs deferred since the last watch: not run again before the next one.
  const waitForWatch = new Set();

  /**
   * Ledger + clear the checkpoint. Returns 'stop' on a config error, 'deferred'
   * when Tirion stayed unavailable or a step errored (up to MAX_ERROR_DEFERRALS times).
   */
  async function finish(job, run) {
    const outcome = outcomeOf(run);
    current = null;
    if (outcome.status === 'config-error') {
      // Not an outcome of the job: nothing goes to the ledger, the next start redoes it.
      await clearCheckpoint();
      stopped = { at: now(), reason: `config error on ${job.id}: ${outcome.reason}` };
      logger('night', `CONFIG ERROR on ${job.id}, stopping the night (exit ${EXIT_CONFIG_ERROR}): ${outcome.reason}`);
      return 'stop';
    }
    const statePath = jobStatePath(job);
    const state = await readJson(statePath, {});
    if (outcome.status === 'error' && state.tirionUnavailable) {
      // Tirion's retries ran out (exit 75, plan limit): not an outcome either; the next watch tries again.
      const { tirionUnavailable, ...rest } = state;
      await writeJsonAtomic(statePath, rest);
      await clearCheckpoint();
      waitForWatch.add(job.id);
      logger('night', `${job.id} deferred: Tirion unavailable (${tirionUnavailable.reason || 'retries ran out'}), trying again at the next watch`);
      return 'deferred';
    }
    const errorDeferrals = state.errorDeferrals ?? 0;
    if (outcome.status === 'error' && errorDeferrals < MAX_ERROR_DEFERRALS) {
      // A crashed step, network down, GitHub unreachable: not a verdict on the job.
      const n = errorDeferrals + 1;
      await writeJsonAtomic(statePath, { ...state, errorDeferrals: n, lastError: { reason: outcome.reason, at: new Date(now()).toISOString() } });
      await clearCheckpoint();
      waitForWatch.add(job.id);
      logger('night', `${job.id} deferred: ${shortSummary(outcome.reason, REASON_MAX_CHARS)}, trying again at the next watch (${n} of ${MAX_ERROR_DEFERRALS})`);
      return 'deferred';
    }
    const reason = outcome.status === 'gave-up' ? shortSummary(outcome.reason, REASON_MAX_CHARS) : outcome.reason;
    // A verdict: the deferral count starts again (a base state file outlives the night).
    const { errorDeferrals: _count, ...kept } = state;
    const next = outcome.status === 'gave-up' ? { ...kept, outcome: { status: outcome.status, reason: outcome.reason, at: new Date(now()).toISOString() } } : kept;
    if (outcome.status === 'gave-up' || 'errorDeferrals' in state) await writeJsonAtomic(statePath, next);
    const entry = { id: job.id, status: outcome.status, reason, night: meta.night, ...(outcome.prUrl ? { prUrl: outcome.prUrl } : {}) };
    await appendLedger(entry);
    done.set(job.id, entry);
    await clearCheckpoint();
    logger('night', `${job.id} ${outcome.status}${reason ? `: ${reason}` : ''}`);
    return outcome.status;
  }

  async function runJob(job) {
    current = { jobId: job.id, job, input: { job }, runIds: {}, checkpoint: null, shiftDate };
    try {
      return await finish(job, await runner.run(workflow, { input: { job } }));
    } catch (err) {
      return finish(job, { status: 'failed', statusReason: err.message });
    }
  }

  // 1. A workflow a kill interrupted comes first.
  if (saved?.checkpoint && saved.job) {
    const { step, total, node } = progressOf(saved.checkpoint);
    logger('night', `picked up again from step ${step} of ${total} (${saved.jobId}): ${node}`);
    current = { ...saved, shiftDate };
    let run;
    let olderGraph = null;
    try {
      run = await runner.resume(workflow, { input: saved.input }, { checkpoint: saved.checkpoint });
    } catch (err) {
      if (OLDER_GRAPH.test(err.message)) olderGraph = err.message;
      run = { status: 'failed', statusReason: err.message };
    }
    if (!olderGraph && run.status !== 'succeeded' && OLDER_GRAPH.test(String(run.statusReason ?? ''))) olderGraph = run.statusReason;
    if (olderGraph) {
      // A checkpoint from an older workflow (e.g. before the review step): start the job again.
      logger('night', `the checkpoint of ${saved.jobId} is from an older workflow (${olderGraph.slice(0, 160)}), starting the job again`);
      current = null;
      await clearCheckpoint();
      if ((await runJob(saved.job)) === 'stop') return stopEarly();
    } else if ((await finish(saved.job, run)) === 'stop') return stopEarly();
  } else if (saved) {
    await clearCheckpoint();
  }

  // 2. Base first, per target. A base whose CI is green is healthy, needs-human or not.
  const healthy = new Set();
  // Targets whose base check was deferred (Tirion unavailable): checked again at the next watch.
  const deferredBases = new Set();
  async function checkBaseOf(target) {
    try {
      await ops.syncFork(target);
    } catch (err) {
      logger('night', `${target.name}: could not sync the fork (${err.message}), going on`);
    }
    const job = baseJobFor(target.name, meta.night);
    if (!done.has(job.id)) {
      // Deferred since the last watch (e.g. a resumed base check that errored): wait for the next one.
      const status = waitForWatch.has(job.id) ? 'deferred' : await runJob(job);
      if (status === 'stop') return 'stop';
      if (status === 'deferred') {
        deferredBases.add(target.name);
        logger('night', `${target.name}: base check deferred, its upgrades wait for the next watch`);
        return 'deferred';
      }
    }
    const state = await readJson(jobStatePath(job), {});
    const fixed = (state.attempts ?? []).some((a) => a.status === 'pushed');
    const green = state.ci?.conclusion === 'success';
    await writeJsonAtomic(jobStatePath(job), { ...state, healthy: green, needsFix: fixed, baseRef: baseRefFor(target, { needsFix: fixed }) });
    if (green) {
      healthy.add(target.name);
      const on = fixed ? `upgrades build on ${BASE_BRANCH}` : `upgrades build on ${target.defaultBranch}`;
      logger('night', `${target.name}: base CI is green${state.needsHuman ? ` (needs a human: ${state.needsHuman})` : ''}, ${on}`);
    } else {
      logger('night', `${target.name}: base CI is not green (${done.get(job.id)?.status ?? state.class}), skipping its upgrades tonight`);
    }
    return 'ok';
  }
  for (const target of targets) if ((await checkBaseOf(target)) === 'stop') return stopEarly();

  // 3. Scout and run the queue.
  async function scoutAll() {
    for (const target of targets.filter((t) => healthy.has(t.name))) {
      try {
        await ops.scout(target);
      } catch (err) {
        logger('night', `${target.name}: scout failed (${err.message}), going on`);
      }
    }
  }
  async function runQueue() {
    const queue = await readJson(queuePath(), []);
    for (const job of Array.isArray(queue) ? queue : []) {
      if (done.has(job.id) || waitForWatch.has(job.id) || !healthy.has(job.repo)) continue;
      if ((await runJob(job)) === 'stop') return 'stop';
    }
    return 'ok';
  }
  if (!meta.scouted) {
    await scoutAll();
    await saveMeta({ scouted: true });
  }
  if ((await runQueue()) === 'stop') return stopEarly();

  // 4. Keep watch until the shift ends (demo mode stops once the queue is empty).
  async function recheckWaiting() {
    const queue = await readJson(queuePath(), []);
    for (const entry of [...done.values()].filter((e) => e.status === 'waiting')) {
      const job = (Array.isArray(queue) ? queue : []).find((j) => j.id === entry.id) ?? baseFromId(entry.id);
      if (!job) continue;
      const state = await readJson(jobStatePath(job), {});
      try {
        const g = await ops.gate(job, state.ci);
        await writeJsonAtomic(jobStatePath(job), { ...state, gate: { ...g, at: new Date(now()).toISOString() } });
        if (g.status !== 'waiting') {
          // The ledger keeps the latest entry per id: this one replaces "waiting".
          const next = { id: job.id, status: g.status, reason: (g.reasons ?? []).join('; '), recheck: true };
          await appendLedger(next);
          done.set(job.id, next);
          logger('night', `${job.id} re-checked: ${g.status}`);
        }
      } catch (err) {
        logger('night', `${job.id}: gate re-check failed (${err.message})`);
      }
    }
  }
  if (!options.stopWhenIdle) {
    let nextWatch = now() + watchMs;
    let nextBeat = now() + heartbeatMs;
    while (now() < meta.shiftEndAt) {
      await sleep(Math.max(0, Math.min(nextWatch, nextBeat, meta.shiftEndAt) - now()));
      if (now() >= nextBeat) {
        const entries = [...done.values()];
        const waiting = entries.filter((e) => e.status === 'waiting').length;
        logger('night', `heartbeat: ${entries.length} jobs done, ${waiting} waiting on a gate, Tirion ${meta.fixesUsed}/${maxFixes}`);
        nextBeat += heartbeatMs;
      }
      if (now() >= nextWatch && now() < meta.shiftEndAt) {
        waitForWatch.clear();
        for (const target of targets.filter((t) => deferredBases.has(t.name))) {
          deferredBases.delete(target.name);
          if ((await checkBaseOf(target)) === 'stop') return stopEarly();
        }
        await scoutAll();
        // Deferred jobs have no ledger entry, so the queue runs them again here.
        if ((await runQueue()) === 'stop') return stopEarly();
        await recheckWaiting();
        nextWatch += watchMs;
      }
    }
  }

  // 5. Morning.
  await morning();
  return 0;
}

function baseFromId(id) {
  const match = /^(.+)#base@(.+)$/.exec(id);
  return match ? baseJobFor(match[1], match[2]) : null;
}

/** SIGINT/SIGTERM: say so and leave every state file as it is. */
export function handleSignals(logger = log) {
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    process.on(signal, () => {
      logger('night', `process stopped (${signal})`);
      process.exit(code);
    });
  }
}

async function main() {
  loadEnv();
  if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is missing');
  const targets = JSON.parse(await (await import('node:fs/promises')).readFile(path.resolve('targets.json'), 'utf8'));
  handleSignals();
  process.exitCode = await runNight({ targets });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.exitCode = 1;
    try {
      log('night', `night failed: ${err?.message ?? err}`);
    } catch (logErr) {
      console.error(`night failed: ${err?.message ?? err} (could not write the night log: ${logErr.message})`);
    }
  });
}
