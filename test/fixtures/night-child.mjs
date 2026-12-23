// Child process for the kill-and-resume tests (Omega cookbook 39): the real
// night loop and workflow with stubbed GitHub, CI, Fixer and Reviewer
// operations. Every operation is appended synchronously to $CHILD_RECORD, so the
// lines survive a SIGKILL. The upgrade takes every step of PIPELINE: its first CI
// is red, the Fixer pushes, the re-check is green, the Reviewer approves and the
// gate passes. Inside the step named by $KILL_STEP (default wait_ci; '' for
// none) it prints WAITING and blocks until the parent kills it. The CI waits
// block only without saved run ids, so a restart never blocks there.

import { appendFileSync, writeSync } from 'node:fs';

import { upgradeStatePath } from '../../src/agents/prep.mjs';
import { log } from '../../src/log.mjs';
import { runNight } from '../../src/night.mjs';
import { queuePath, readJson, writeJsonAtomic } from '../../src/state.mjs';

// Not exported: importing this file would start a night.
const TARGET = { name: 'demo', upstream: 'up/demo', fork: 'me/demo', defaultBranch: 'master', sonarProjectKey: 'me_demo' };
const JOB = {
  id: 'demo#1@ccccccc',
  repo: 'demo',
  upstreamPr: 1,
  title: 'Bump chai from 4.5.0 to 6.3.0',
  packages: [{ name: 'chai', from: '4.5.0', to: '6.3.0' }],
  headSha: 'c'.repeat(40),
  body: '',
  createdAt: '2026-09-27T00:00:00Z',
};
const FIRST_SHA = 'd'.repeat(40);
const FIXED_SHA = 'e'.repeat(40);
const KILL_STEP = process.env.KILL_STEP ?? 'wait_ci';

const record = (line) => appendFileSync(process.env.CHILD_RECORD, `${line}\n`);
const green = (runIds) => ({ conclusion: 'success', failedJobs: [], logExcerpt: '', runIds });
const red = (runIds) => ({
  conclusion: 'failure',
  failedJobs: [{ name: 'test', jobId: 9, url: 'u', runId: runIds[0] }],
  logExcerpt: "TypeError: chai.use is not a function\n##[error]Process completed with exit code 1.",
  runIds,
});

/** In step `step` of the upgrade: say WAITING and never come back (until SIGKILL). */
function blockIn(step) {
  if (KILL_STEP !== step) return false;
  record('blocking');
  writeSync(1, 'WAITING\n');
  return true;
}
const forever = () => new Promise(() => {});

const ops = {
  syncFork: async () => record('sync'),
  scout: async () => {
    record('scout');
    await writeJsonAtomic(queuePath(), [JOB]);
  },
  async prep(job) {
    const branch = job.base ? 'night-shift/base' : `night-shift/pr-${job.upstreamPr}`;
    record(`prep ${job.id}`);
    if (!job.base && blockIn('prep')) return forever();
    record(`push ${branch}`);
    const headSha = job.base ? 'b'.repeat(40) : FIRST_SHA;
    return { status: 'ready', branch, baseRef: job.base ? undefined : 'master', headSha, pr: { number: job.base ? 1 : 2, url: 'u' } };
  },
  async waitForCi(job, sha, { runIds, onRunIds }) {
    record(`wait ${job.id} ${sha.slice(0, 3)} [${runIds.join(',')}]`);
    if (job.base) return green(runIds);
    const first = sha === FIRST_SHA;
    if (runIds.length > 0) return first ? red(runIds) : green(runIds);
    const ids = first ? [777] : [778];
    await onRunIds(ids);
    if (blockIn(first ? 'wait_ci' : 'recheck_ci')) return forever();
    return first ? red(ids) : green(ids);
  },
  rerun: async () => ({ ok: true }),
  async fix(job) {
    record(`fix ${job.id}`);
    if (blockIn('fix')) return forever();
    // runAttempt records the attempt in state; the stub does the same.
    const file = upgradeStatePath(job.repo, job.upstreamPr);
    const state = await readJson(file, {});
    const fixAttempts = (state.fixAttempts ?? 0) + 1;
    await writeJsonAtomic(file, { ...state, fixAttempts, attempts: [...(state.attempts ?? []), { attempt: fixAttempts, status: 'pushed', sha: FIXED_SHA }] });
    return { status: 'pushed', sha: FIXED_SHA };
  },
  async review(job) {
    record(`review ${job.id}`);
    if (blockIn('review')) return forever();
    return { status: 'approved', reasons: [], summary: 'the fix is fine' };
  },
  async gate(job, ci) {
    record(`gate ${job.id} ${ci.conclusion}`);
    if (!job.base && blockIn('gate')) return forever();
    return { status: 'passed', reasons: [], issues: [], prUrl: 'https://github.com/me/demo/pull/2' };
  },
};

// triage has no operation of its own: block in its log line (a synchronous wait).
const logger = (agent, message, data) => {
  log(agent, message, data);
  if (agent === 'triage' && message.startsWith(`${JOB.repo}#${JOB.upstreamPr}@`) && blockIn('triage')) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
};

const code = await runNight({
  targets: [TARGET],
  ops,
  logger,
  maxFixes: 25,
  shiftEnd: { hour: 6, minute: 30 },
  shiftEndAt: Date.now() + Number(process.env.SHIFT_MS ?? 3000),
  watchMs: 60_000,
  heartbeatMs: 60_000,
  retry: { maxAttempts: 1 },
  reporter: async () => record('report'),
});
record(`exit ${code}`);
process.exitCode = code;
