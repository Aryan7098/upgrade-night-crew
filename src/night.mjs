// The night loop ("npm run night"), after Omega cookbook 39 (crash-safe workflow):
//
//   1. "shift started"; if state/checkpoint.json exists, resume that workflow first
//      ("picked up again from step N of M (<job id>)")
//   2. per target: sync the fork, run the base check workflow (a base job), and
//      record whether upgrades build on night-shift/base
//      (a base whose health-check commit starts no CI is "unknown": its upgrades
//      build on the default branch; if the repo's first upgrade also starts no
//      CI, the rest of that repo is skipped for the shift)
//   3. scout every target (once a night), then one workflow per queued job that
//      is not in state/ledger.jsonl yet, round-robin across repos
//   4. until SHIFT_END: every 30 min re-scout; a heartbeat every 10 min. Gates
//      still "waiting" (the workflow's gate polls SonarQube for 4 min at most)
//      are re-checked between jobs and at each watch, at most every 5 min; a
//      failed SonarQube gate goes back to the Fixer
//   5. at SHIFT_END one last re-check, the Reporter, exit 0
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
import { gate, reopenPending, sonarAnalysis, triggerSonarAnalysis } from './agents/gatekeeper.mjs';
import { baseRefFor, BASE_BRANCH, checkBase, prepUpgrade, readBaseState, syncFork } from './agents/prep.mjs';
import { report } from './agents/reporter.mjs';
import { review } from './agents/reviewer.mjs';
import { scout } from './agents/scout.mjs';
import { loadEnv, settings } from './env.mjs';
import { createGit } from './git.mjs';
import { createGitHub, GitHubError } from './github.mjs';
import { localDate, log, runsDir, setShiftDate } from './log.mjs';
import { fileTraceSink, traceSpan, withSink } from './trace.mjs';
import { createSonar } from './sonar.mjs';
import { guardCrewWrites, guardGitPush } from './targets.mjs';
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
import { costOf, createRunner, createUpgradeWorkflow, DEFAULT_MAX_ATTEMPTS, isBase, jobStatePath, outcomeOf, progressOf } from './workflow.mjs';

const MINUTE_MS = 60_000;
const REASON_MAX_CHARS = 200;
// How often a job whose step errored is deferred before it is ledgered as 'error'.
export const MAX_ERROR_DEFERRALS = 3;
// Omega refuses to resume a checkpoint written under a different workflow graph.
const OLDER_GRAPH = /graph|fingerprint/i;
const WATCH_MS = 30 * MINUTE_MS;
// Waiting gates are re-checked at most this often (between jobs, at each watch).
export const RECHECK_MS = 5 * MINUTE_MS;
/**
 * The gate inside the workflow polls SonarQube every 30 s for at most 4 min, then says "waiting".
 * With no analysis of the head after 90 s it closes and reopens the fork PR once per head sha
 * (SonarQube Cloud leaves some analyses queued until the PR gets an event) and polls 3 min more.
 */
export const WORKFLOW_SONAR = Object.freeze({ pollMin: 0.5, timeoutMin: 4, nudgeAfterMin: 1.5, afterNudgeMin: 3 });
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
const isBaseId = (id) => /#base@/.test(String(id));
const labelOf = (job) => `${job.repo}#${isBase(job) ? 'base' : job.upstreamPr}`;
const repoOfId = (id) => String(id).slice(0, String(id).indexOf('#'));

/**
 * The queue round-robin across repos: the first job of each repo, then the
 * second of each, and so on. Repos go in `repoOrder` (targets.json), so the
 * order does not depend on which repo the Scout wrote last and is the same
 * after a restart; within a repo the queue's order is kept.
 */
export function roundRobin(queue, repoOrder = []) {
  const groups = new Map(repoOrder.map((name) => [name, []]));
  for (const job of queue) {
    if (!groups.has(job.repo)) groups.set(job.repo, []);
    groups.get(job.repo).push(job);
  }
  const lists = [...groups.values()];
  const ordered = [];
  for (let i = 0; lists.some((list) => i < list.length); i++) {
    for (const list of lists) if (i < list.length) ordered.push(list[i]);
  }
  return ordered;
}

/**
 * The real agents, in the shape workflow.mjs expects. deps (tests): gh, git,
 * sonar, tirion ({command, args} for the Fixer and the Reviewer). GitHub and git
 * are guarded: only night-shift/ branches are pushed and only the crew's own
 * night-shift PRs are written to, for forks and own repos alike (targets.mjs).
 */
export function realOps(targets, deps = {}) {
  const gh = guardCrewWrites(deps.gh ?? createGitHub(), targets);
  const git = guardGitPush(deps.git ?? createGit());
  const sonar = deps.sonar ?? createSonar();
  const tirion = deps.tirion ? { tirion: deps.tirion } : {};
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
    waitForCi: (job, sha, { runIds, minAttempts, onRunIds }) => waitForCi(targetOf(job).fork, sha, { gh, runIds, minAttempts, onRunIds }),
    async rerun(job, runIds, { before, onBefore } = {}) {
      try {
        const { minAttempts } = await rerunFailedJobs(targetOf(job).fork, runIds, { gh, before, onBefore });
        return { ok: true, minAttempts };
      } catch (err) {
        if (err instanceof GitHubError && err.status >= 400 && err.status < 500) return { ok: false, reason: err.message.replace(/^.*failed: /, '') };
        throw err;
      }
    },
    fix: (job) => runAttempt(targetOf(job), isBase(job) ? 'base' : String(job.upstreamPr), { gh, git, ...tirion }),
    // In the workflow: 30 s polls for 4 min. A re-check asks SonarQube once and never sleeps.
    gate: (job, ci, { recheck = false } = {}) =>
      gate(job, ci, {
        target: targetOf(job),
        gh,
        git,
        sonar,
        statePath: jobStatePath(job),
        memory: true,
        sonarPollMin: WORKFLOW_SONAR.pollMin,
        sonarTimeoutMin: recheck ? 0 : WORKFLOW_SONAR.timeoutMin,
        ...(recheck ? {} : { sonarNudgeAfterMin: WORKFLOW_SONAR.nudgeAfterMin, sonarAfterNudgeMin: WORKFLOW_SONAR.afterNudgeMin }),
      }),
    // Reopen a PR a kill or a failed reopen left closed after a SonarQube trigger. Never throws.
    reopenPending: (job) => reopenPending({ gh, logger: log }, { target: targetOf(job), statePath: jobStatePath(job), label: labelOf(job) }),
    // A re-check: close and reopen the PR once for a head that has not had it. No sleeping, no polling.
    async triggerSonar(job, state) {
      if (!state.pr) return false;
      const head = state.gate?.headSha ?? state.headSha;
      return triggerSonarAnalysis({ gh, logger: log }, { target: targetOf(job), pr: state.pr, head, statePath: jobStatePath(job), label: labelOf(job), when: 'at a re-check' });
    },
    // The cheap check before a re-check runs the gate: has SonarQube analysed the head commit?
    async sonarReady(job, state) {
      if (!state.pr) return { analysed: true, reason: 'no PR number in state: the gate decides' };
      return sonarAnalysis({ sonar, projectKey: targetOf(job).sonarProjectKey, pullRequest: state.pr, headSha: state.gate?.headSha ?? state.headSha });
    },
    // Never throws: anything that goes wrong is 'skipped'.
    review: (job, state) => review(job, { target: targetOf(job), git, gh, state, statePath: jobStatePath(job), ...tirion }),
  };
}

/**
 * Run the night. Resolves the exit code (0, or 2 on a Fixer config error).
 * options: targets, ops, logger, now, sleep, shiftEndAt, watchMs, heartbeatMs,
 * maxFixes, maxAttempts, retry, reporter, and from crew.mjs: shiftId (a new
 * id starts a new shift, the saved one resumes it), shouldStop() (truthy,
 * or a reason string: finish the current job, write the report, end),
 * endTime() (crew's current end time, see syncEnd), control (gets syncEnd) and
 * startedAt (when the user started the shift; default now).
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
  // A shift started from Discord (crew.mjs) passes its own shiftId: it is the same
  // shift (resumed after a kill) exactly when night.json carries that id.
  const freshNight = options.shiftId ? !meta || meta.shiftId !== options.shiftId : !meta || now() >= meta.shiftEndAt;
  const stopAsked = () => {
    const why = options.shouldStop?.();
    return why ? (typeof why === 'string' ? why : 'stop requested') : null;
  };
  const shiftDate = (typeof saved?.shiftDate === 'string' && saved.shiftDate) || (freshNight ? localDate(new Date(now())) : meta.night);
  // Writes go one after another and each writes the latest meta, so crew
  // changing the end time beside a budget update can never lose either.
  let metaWrites = Promise.resolve();
  const saveMeta = (fields) => {
    meta = { ...meta, ...fields };
    const write = metaWrites.then(() => writeJsonAtomic(nightPath(), meta));
    metaWrites = write.catch(() => {});
    return write;
  };
  if (freshNight) {
    const shiftEndAt = options.shiftEndAt ?? shiftEndAfter(now(), options.shiftEnd ?? config.shiftEnd);
    // The shift's two choices: which repos and when it ends (HH:MM).
    const until = new Date(shiftEndAt).toTimeString().slice(0, 5);
    // startedAt: the report covers only what happened from here on (a resume keeps it).
    // crew passes the moment the user started the shift (its `start` came before this).
    meta = { night: shiftDate, startedAt: options.startedAt ?? now(), shiftEndAt, scouted: false, fixesUsed: 0, repos: targets.map((t) => t.name), until, ...(options.shiftId ? { shiftId: options.shiftId } : {}) };
    await writeJsonAtomic(nightPath(), meta);
  } else if (meta.night !== shiftDate) {
    await saveMeta({ night: shiftDate });
  }
  /**
   * crew's `until`: the end time lives in crew.json (options.endTime() returns
   * {shiftEndAt, until, endChanges}); this copies it into meta and night.json.
   * crew calls it through options.control right after a change, and the loop
   * pulls it too, so a resume after a kill takes crew.json's time.
   */
  const syncEnd = async () => {
    const want = options.endTime?.();
    if (!want || !Number.isFinite(want.shiftEndAt)) return;
    // Already in meta: a write of it may still be on its way to night.json; wait for it.
    if (want.shiftEndAt === meta.shiftEndAt) return metaWrites;
    const endChanges = want.endChanges ?? [];
    await saveMeta({ shiftEndAt: want.shiftEndAt, until: want.until ?? new Date(want.shiftEndAt).toTimeString().slice(0, 5), endChanges, endChanged: endChanges.length > 0 });
  };
  if (options.control) options.control.syncEnd = syncEnd;
  await syncEnd();
  // A changed end time that has passed: no new job starts, the running one finishes.
  // (Without a change, `npm run night` keeps running its first queue as before.)
  const pastChangedEnd = () => meta.endChanged === true && now() >= meta.shiftEndAt;
  setShiftDate(shiftDate);
  logger('night', `shift started, ends ${new Date(meta.shiftEndAt).toTimeString().slice(0, 5)}, ${targets.length} repos, Tirion ${meta.fixesUsed}/${maxFixes}`);

  // The checkpoint record of the running workflow: written on every
  // workflow.checkpointed and whenever new CI run ids appear.
  let current = null;
  const budget = {
    allowed: () => meta.fixesUsed < maxFixes,
    use: () => saveMeta({ fixesUsed: meta.fixesUsed + 1 }),
  };
  const maxAttempts = options.maxAttempts ?? (Number.parseInt(process.env.MAX_ATTEMPTS || '', 10) || DEFAULT_MAX_ATTEMPTS);
  const { workflow, registry } = createUpgradeWorkflow({
    ops,
    logger,
    budget,
    maxAttempts,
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

  // The shift's trace: one span per job, its steps inside (trace.mjs). Appended, never overwritten.
  const traceSink = options.traceSink ?? (options.trace === false ? null : fileTraceSink(path.join(runsDir(), shiftDate, 'trace.jsonl'), { logger }));
  const traceJob = (job, run, extra = {}) =>
    withSink(traceSink, () =>
      traceSpan('job', run, async (r) => {
        const state = await readJson(jobStatePath(job), {});
        // A state file can outlive the shift: only this shift's sessions count.
        const since = (s) => !Number.isFinite(meta.startedAt) || !(Date.parse(s?.at) < meta.startedAt);
        const mine = { attempts: (state.attempts ?? []).filter(since), reviews: (state.reviews ?? []).filter(since) };
        return { jobId: job.id, status: r ? outcomeOf(r).status : null, sha: state.headSha ?? null, costUsd: Math.round(costOf(mine) * 100) / 100, ...extra };
      }),
    );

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
        // Only this shift: its own repos and what happened since it started.
        ...(Array.isArray(meta.repos) ? { repoNames: meta.repos } : {}),
        ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
        endedAt: stopped?.at ?? now(),
        ...(stopped ? { stopped } : {}),
        // results.json and Omega's score: the limit within_limits checks against.
        attemptLimit: maxAttempts,
      });
    } catch (err) {
      logger('night', `morning report failed: ${err?.message ?? err}`);
    }
    if (stopped) logger('night', `shift stopped at ${new Date(stopped.at).toTimeString().slice(0, 5)}: ${stopped.reason}`);
    else logger('night', 'shift ended');
    try {
      await saveMeta({ endedAt: stopped?.at ?? now(), ...(stopped ? { stopped } : {}) });
    } catch (err) {
      logger('night', `could not mark the shift ended in night.json: ${err?.message ?? err}`);
    }
  }
  hooks.morning = morning;
  /** A stop asked for (crew's "stop"): the current job has finished; one last re-check, then the report. */
  const stopOnRequest = async (why) => {
    await recheckWaiting({ force: true, refix: false });
    await morning(why);
    return 0;
  };
  const stopEarly = async () => {
    await morning();
    return EXIT_CONFIG_ERROR;
  };

  const done = new Map((await readLedger()).map((entry) => [entry.id, entry]));
  // Jobs deferred since the last watch: not run again before the next one.
  const waitForWatch = new Set();
  // When waiting gates were last re-checked (recheckWaiting).
  let lastRecheck = Number.NEGATIVE_INFINITY;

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
    // A verdict: the deferral count starts again (a base state file outlives the night),
    // and a pending re-fix after a failed SonarQube re-check is done.
    const { errorDeferrals: _count, refixPending: _refix, ...kept } = state;
    const next = outcome.status === 'gave-up' ? { ...kept, outcome: { status: outcome.status, reason: outcome.reason, at: new Date(now()).toISOString() } } : kept;
    if (outcome.status === 'gave-up' || 'errorDeferrals' in state || 'refixPending' in state) await writeJsonAtomic(statePath, next);
    const entry = { id: job.id, status: outcome.status, reason, night: meta.night, ...(outcome.prUrl ? { prUrl: outcome.prUrl } : {}) };
    await appendLedger(entry);
    done.set(job.id, entry);
    await clearCheckpoint();
    logger('night', `${job.id} ${outcome.status}${reason ? `: ${reason}` : ''}`);
    return outcome.status;
  }

  // refix: straight to the Fixer (a waiting job whose SonarQube gate failed on a re-check).
  async function runJob(job, { refix = false } = {}) {
    const input = { job: refix ? { ...job, refix: true } : job };
    current = { jobId: job.id, job, input, runIds: {}, checkpoint: null, shiftDate };
    try {
      return await finish(job, await traceJob(job, () => runner.run(workflow, { input })));
    } catch (err) {
      return finish(job, { status: 'failed', statusReason: err.message });
    }
  }

  // 0. A kill between closing and reopening a fork PR (SonarQube trigger) leaves it closed:
  // reopen it before anything else, for the interrupted job and every waiting one.
  if (ops.reopenPending) {
    const queue = await readJson(queuePath(), []);
    const waitingJobs = [...done.values()]
      .filter((e) => e.status === 'waiting')
      .map((e) => (Array.isArray(queue) ? queue : []).find((j) => j.id === e.id) ?? baseFromId(e.id))
      .filter(Boolean);
    for (const job of [...(saved?.job ? [saved.job] : []), ...waitingJobs]) {
      try {
        await ops.reopenPending(job);
      } catch (err) {
        logger('night', `${job.id}: could not reopen its PR (${err.message}), trying again at the next re-check`);
      }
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
      run = await traceJob(saved.job, () => runner.resume(workflow, { input: saved.input }, { checkpoint: saved.checkpoint }), { resumed: true });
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
  // Bases whose empty health-check commit started no CI (e.g. paths-ignore): unknown,
  // so upgrades build on the default branch and their own CI decides.
  const unknownBases = new Set();
  const skippedRepos = new Set();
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
    const noCi = !green && (done.get(job.id)?.status ?? state.class) === 'no-ci';
    await writeJsonAtomic(jobStatePath(job), { ...state, healthy: green, baseUnknown: noCi, needsFix: fixed, baseRef: baseRefFor(target, { needsFix: fixed }) });
    if (noCi) {
      healthy.add(target.name);
      unknownBases.add(target.name);
      logger('night', `${target.name}: base CI unknown (the health-check commit started no CI), upgrades build on ${target.defaultBranch}; their own CI decides`);
    } else if (green) {
      healthy.add(target.name);
      const on = fixed ? `upgrades build on ${BASE_BRANCH}` : `upgrades build on ${target.defaultBranch}`;
      logger('night', `${target.name}: base CI is green${state.needsHuman ? ` (needs a human: ${state.needsHuman})` : ''}, ${on}`);
    } else {
      logger('night', `${target.name}: base CI is not green (${done.get(job.id)?.status ?? state.class}), skipping its upgrades tonight`);
    }
    return 'ok';
  }
  for (const target of targets) {
    if (stopAsked()) return stopOnRequest(stopAsked());
    await syncEnd();
    if (pastChangedEnd()) break;
    if ((await checkBaseOf(target)) === 'stop') return stopEarly();
  }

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
  // A repo with an unknown base whose first upgrade tonight also started no CI: its CI never runs here.
  function noCiRepo(repo) {
    if (!unknownBases.has(repo)) return null;
    const first = [...done.values()].find((e) => e.night === meta.night && !isBaseId(e.id) && repoOfId(e.id) === repo);
    return first?.status === 'no-ci' ? first : null;
  }
  async function runQueue() {
    const queue = await readJson(queuePath(), []);
    for (const job of roundRobin(Array.isArray(queue) ? queue : [], targets.map((t) => t.name))) {
      if (done.has(job.id) || waitForWatch.has(job.id) || !healthy.has(job.repo) || skippedRepos.has(job.repo)) continue;
      if (stopAsked()) return 'requested';
      await syncEnd();
      if (pastChangedEnd()) return 'ended';
      const first = noCiRepo(job.repo);
      if (first) {
        skippedRepos.add(job.repo);
        logger('night', `${job.repo}: the base and its first upgrade (${first.id}) both started no CI, skipping the rest of ${job.repo} this shift`);
        continue;
      }
      if ((await runJob(job)) === 'stop') return 'stop';
      // Between jobs: waiting gates, at most once every RECHECK_MS.
      if ((await recheckWaiting()) === 'stop') return 'stop';
    }
    return 'ok';
  }
  if (stopAsked()) return stopOnRequest(stopAsked());
  if (!meta.scouted && !pastChangedEnd()) {
    await scoutAll();
    await saveMeta({ scouted: true });
  }
  const queued = await runQueue();
  if (queued === 'stop') return stopEarly();
  if (queued === 'requested' || stopAsked()) return stopOnRequest(stopAsked());

  // 4. Keep watch until the shift ends (demo mode stops once the queue is empty).

  /**
   * Re-check every job waiting on a gate, at most once every RECHECK_MS unless
   * `force`. Cheap first: the full gate only runs once SonarQube has analysed
   * the head commit, and it asks once (no polling, no sleeping). One log line
   * per pass. A failed SonarQube gate sends the job back through the workflow
   * to the Fixer (`refix`), within the usual attempts and MAX_FIXES; with
   * refix:false (the last pass before the report) it is only ledgered.
   * Kill-safe: state.refixPending is written before the re-run, so a restart
   * re-runs it without asking SonarQube again; a running re-fix has its checkpoint.
   */
  async function recheckWaiting({ force = false, refix = true } = {}) {
    if (!force && now() - lastRecheck < RECHECK_MS) return 'ok';
    const waiting = [...done.values()].filter((e) => e.status === 'waiting' && !waitForWatch.has(e.id));
    if (waiting.length === 0) return 'ok';
    lastRecheck = now();
    const queue = await readJson(queuePath(), []);
    const notes = [];
    const toFix = [];
    let notYet = 0;
    const at = () => new Date(now()).toISOString();
    // The ledger keeps the latest entry per id: this one replaces "waiting".
    const verdict = async (job, g) => {
      const next = { id: job.id, status: g.status, reason: (g.reasons ?? []).join('; '), night: meta.night, recheck: true, ...(g.prUrl ? { prUrl: g.prUrl } : {}) };
      await appendLedger(next);
      done.set(job.id, next);
      notes.push(`${job.id} ${g.status}`);
    };
    for (const entry of waiting) {
      const job = (Array.isArray(queue) ? queue : []).find((j) => j.id === entry.id) ?? baseFromId(entry.id);
      if (!job) continue;
      const file = jobStatePath(job);
      try {
        // A PR left closed after a SonarQube trigger is reopened before anything else.
        if (ops.reopenPending && !(await ops.reopenPending(job))) {
          notes.push(`${job.id} PR still closed, reopen retried next time`);
          continue;
        }
        const state = await readJson(file, {});
        const head = state.gate?.headSha ?? state.headSha;
        if (state.refixPending && state.refixPending === head) {
          // Decided before a restart: no second SonarQube question.
          if (refix) {
            toFix.push(job);
            notes.push(`${job.id} gate-failed, back to the Fixer`);
          } else await verdict(job, state.gate ?? { status: 'gate-failed', reasons: [] });
          continue;
        }
        const analysis = ops.sonarReady ? await ops.sonarReady(job, state) : { analysed: true };
        if (!analysis?.analysed) {
          // Once per head sha: close and reopen the PR to release a queued analysis (no waiting here).
          if (ops.triggerSonar && state.sonarTrigger?.sha !== head && (await ops.triggerSonar(job, state))) notes.push(`${job.id} PR closed and reopened to trigger SonarQube`);
          notYet += 1;
          continue;
        }
        const g = await ops.gate(job, state.ci, { recheck: true });
        const latest = await readJson(file, {});
        if (g.status === 'waiting') {
          await writeJsonAtomic(file, { ...latest, gate: { ...g, at: at() } });
          notYet += 1;
        } else if (g.status === 'gate-failed' && refix) {
          // The next Fixer prompt reads the issues from ci.sonarIssues.
          const { reviewReasons: _old, ...ci } = latest.ci ?? {};
          await writeJsonAtomic(file, { ...latest, ci: { ...ci, sonarIssues: g.issues ?? [] }, gate: { ...g, at: at() }, refixPending: g.headSha ?? head });
          toFix.push(job);
          notes.push(`${job.id} gate-failed, back to the Fixer`);
        } else {
          await writeJsonAtomic(file, { ...latest, gate: { ...g, at: at() } });
          await verdict(job, g);
        }
      } catch (err) {
        notes.push(`${job.id} re-check failed (${err.message})`);
      }
    }
    if (notYet > 0) notes.push(`${notYet} not analysed yet`);
    logger('night', `re-checked ${waiting.length} waiting gate${waiting.length === 1 ? '' : 's'}: ${notes.join('; ')}`);
    for (const job of toFix) {
      // A stop asked for: no new Fixer run; the last pass ledgers it from refixPending.
      if (stopAsked() || pastChangedEnd()) break;
      if ((await runJob(job, { refix: true })) === 'stop') return 'stop';
    }
    return 'ok';
  }
  if (!options.stopWhenIdle) {
    let nextWatch = now() + watchMs;
    let nextBeat = now() + heartbeatMs;
    // The end time can move (crew's `until`): it is synced before every check of the condition.
    await syncEnd();
    while (now() < meta.shiftEndAt) {
      if (stopAsked()) return stopOnRequest(stopAsked());
      // crew wakes this sleep after an end time change; the next pass uses the new end.
      await sleep(Math.max(0, Math.min(nextWatch, nextBeat, meta.shiftEndAt) - now()));
      if (stopAsked()) return stopOnRequest(stopAsked());
      await syncEnd();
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
        const watched = await runQueue();
        if (watched === 'stop') return stopEarly();
        if (watched === 'requested') return stopOnRequest(stopAsked());
        if (watched === 'ended') continue;
        if ((await recheckWaiting()) === 'stop') return stopEarly();
        nextWatch += watchMs;
      }
      await syncEnd();
    }
  }

  // 5. Morning: one last look at the waiting gates (no new Fixer runs after SHIFT_END), then the report.
  await recheckWaiting({ force: true, refix: false });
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
