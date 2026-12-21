// Child process for the kill-and-resume test (Omega cookbook 39): the real
// night loop and workflow with stubbed GitHub, CI and Fixer operations. Every
// operation is appended synchronously to $CHILD_RECORD, so the lines survive a
// SIGKILL. On its first wait for the upgrade's CI (no saved run ids) it reports
// run id 777, prints WAITING and blocks until the parent kills it.

import { appendFileSync } from 'node:fs';

import { runNight } from '../../src/night.mjs';
import { queuePath, writeJsonAtomic } from '../../src/state.mjs';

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

const record = (line) => appendFileSync(process.env.CHILD_RECORD, `${line}\n`);
const green = (runIds) => ({ conclusion: 'success', failedJobs: [], logExcerpt: '', runIds });

const ops = {
  syncFork: async () => record('sync'),
  scout: async () => {
    record('scout');
    await writeJsonAtomic(queuePath(), [JOB]);
  },
  async prep(job) {
    const branch = job.base ? 'night-shift/base' : `night-shift/pr-${job.upstreamPr}`;
    record(`prep ${job.id}`);
    record(`push ${branch}`);
    const headSha = (job.base ? 'b' : 'd').repeat(40);
    return { status: 'ready', branch, baseRef: job.base ? undefined : 'master', headSha, pr: { number: job.base ? 1 : 2, url: 'u' } };
  },
  async waitForCi(job, sha, { runIds, onRunIds }) {
    record(`wait ${job.id} [${runIds.join(',')}]`);
    if (job.base || runIds.length > 0) return green(runIds);
    await onRunIds([777]);
    record('blocking');
    process.stdout.write('WAITING\n');
    return new Promise(() => {}); // until SIGKILL
  },
  rerun: async () => ({ ok: true }),
  fix: async (job) => {
    record(`fix ${job.id}`);
    return { status: 'gave-up', reason: 'not expected' };
  },
  gate: async (job, ci) => {
    record(`gate ${job.id} ${ci.conclusion}`);
    return { status: 'passed', reasons: [], issues: [], prUrl: 'https://github.com/me/demo/pull/2' };
  },
};

const code = await runNight({
  targets: [TARGET],
  ops,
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
