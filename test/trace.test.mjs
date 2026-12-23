import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadEnv, TELEMETRY_KEY } from '../src/env.mjs';
import { localDate } from '../src/log.mjs';
import { runNight } from '../src/night.mjs';
import { queuePath, writeJsonAtomic } from '../src/state.mjs';
import { fileTraceSink, traceSpan, withSink } from '../src/trace.mjs';

const SECRET = 'trace-test-secret-value-0123456789';
const USER = '902135675573391400';
const childScript = fileURLToPath(new URL('./fixtures/night-child.mjs', import.meta.url));

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'night-crew-trace-'));
  process.env.NIGHT_SHIFT_STATE_DIR = path.join(dir, 'state');
  process.env.NIGHT_SHIFT_RUNS_DIR = path.join(dir, 'runs');
  process.env.NIGHT_SHIFT_QUIET = '1';
});
afterEach(() => {
  delete process.env.NIGHT_SHIFT_STATE_DIR;
  delete process.env.NIGHT_SHIFT_RUNS_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const TARGET = { name: 'demo', upstream: 'up/demo', fork: 'me/demo', defaultBranch: 'master', sonarProjectKey: 'me_demo' };
const JOB = { id: 'demo#1@ccccccc', repo: 'demo', upstreamPr: 1, title: `Bump chai (${SECRET})`, body: `opened by user ${USER}`, packages: [{ name: 'chai', to: '6.3.0' }], headSha: 'c'.repeat(40) };
const ops = (over = {}) => ({
  syncFork: async () => {},
  scout: async () => writeJsonAtomic(queuePath(), [JOB]),
  prep: async (job) => ({ status: 'ready', branch: 'b', headSha: (job.base ? 'b' : 'd').repeat(40), pr: { number: 1, url: 'u' } }),
  waitForCi: async () => ({ conclusion: 'success', failedJobs: [], logExcerpt: `AssertionError: ${SECRET}`, runIds: [1] }),
  rerun: async () => ({ ok: true }),
  fix: async () => ({ status: 'gave-up', reason: SECRET }),
  gate: async () => ({ status: 'passed', reasons: [`log text ${SECRET}`], issues: [], prUrl: 'u' }),
  ...over,
});
const night = (extra = {}) =>
  runNight({ targets: [TARGET], ops: ops(), maxFixes: 25, shiftEnd: { hour: 6, minute: 30 }, shiftEndAt: Date.now(), retry: { maxAttempts: 1 }, reporter: async () => {}, logger: () => {}, ...extra });
const traceFile = () => path.join(dir, 'runs', localDate(), 'trace.jsonl');
const spans = (file = traceFile()) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('the shift trace (traced + withTraceSink)', () => {
  it('each job is one span and each workflow step a span inside it; only ids and outcomes', async () => {
    assert.equal(await night(), 0);
    const all = spans();
    const jobs = all.filter((s) => s.name === 'job');
    assert.deepEqual(jobs.map((s) => [s.jobId, s.status]), [[`demo#base@${localDate()}`, 'healthy'], ['demo#1@ccccccc', 'passed']]);
    const upgrade = jobs[1];
    const steps = all.filter((s) => s.parentSpanId === upgrade.spanId);
    assert.deepEqual(steps.map((s) => s.name), ['step:prep', 'step:wait_ci', 'step:triage', 'step:review', 'step:gate']);
    assert.ok(steps.every((s) => s.jobId === 'demo#1@ccccccc' && s.traceId === upgrade.traceId && Number.isInteger(s.durationMs)));
    assert.deepEqual(steps.map((s) => s.route), ['wait', 'triage', 'review', 'gate', 'end']);
    assert.equal(steps.at(-1).status, 'passed');
    assert.equal(upgrade.sha, 'd'.repeat(40));
    assert.equal(upgrade.costUsd, 0);
    for (const s of all) {
      assert.deepEqual(Object.keys(s).filter((k) => !['ts', 'traceId', 'spanId', 'parentSpanId', 'name', 'spanStatus', 'durationMs', 'jobId', 'step', 'route', 'status', 'sha', 'costUsd', 'resumed'].includes(k)), []);
    }
  });

  it('no secret, log text, title, prompt, environment value or user id reaches trace.jsonl', async () => {
    process.env.TRACE_TEST_SECRET = SECRET;
    try {
      await night();
    } finally {
      delete process.env.TRACE_TEST_SECRET;
    }
    const text = readFileSync(traceFile(), 'utf8');
    for (const bad of [SECRET, USER, 'AssertionError', 'Bump chai', 'log text', 'input', 'output']) assert.ok(!text.includes(bad), bad);
  });

  it('a trace that cannot be written is logged once and the shift goes on', async () => {
    const blocked = path.join(dir, 'blocked');
    mkdirSync(path.join(blocked, 'trace.jsonl'), { recursive: true }); // a folder where the file should be
    const logs = [];
    const code = await night({ traceSink: fileTraceSink(path.join(blocked, 'trace.jsonl'), { logger: (a, m) => logs.push(`${a} ${m}`) }), logger: (a, m) => logs.push(`${a} ${m}`) });
    assert.equal(code, 0);
    assert.equal(logs.filter((l) => l.includes('could not write the trace')).length, 1, logs.join('\n'));
    assert.ok(logs.some((l) => l.includes('demo#1@ccccccc passed')));
  });

  it('a sink that throws, or a step that throws, never changes the result', async () => {
    const throwing = { record: () => { throw new Error('sink broke'); } };
    assert.equal(await withSink(throwing, () => traceSpan('job', async () => 42, () => ({ jobId: 'x#1' }))), 42);
    const memory = [];
    const sink = { record: (e) => memory.push(e) };
    await assert.rejects(withSink(sink, () => traceSpan('job', async () => { throw new Error(SECRET); }, () => ({ jobId: 'x#1@a' }))), new RegExp(SECRET));
    const file = path.join(dir, 't.jsonl');
    const fsink = fileTraceSink(file);
    for (const e of memory) fsink.record(e);
    await fsink.flush();
    const [span] = spans(file);
    assert.equal(span.status, 'error');
    assert.ok(!readFileSync(file, 'utf8').includes(SECRET), 'no error text');
  });

  it('a restart appends to the trace: the spans before the kill stay, the resumed job is marked', async () => {
    const record = path.join(dir, 'record.txt');
    const run = (killOnWaiting, env = {}) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [childScript], { env: { ...process.env, CHILD_RECORD: record, SHIFT_MS: '3000', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        let timedOut = false;
        child.stdout.on('data', (chunk) => {
          output += chunk;
          if (killOnWaiting && String(chunk).includes('WAITING')) child.kill('SIGKILL');
        });
        child.stderr.on('data', (chunk) => {
          output += chunk;
        });
        // A busy computer can be slow; 120 s is far past a normal run (about 10 s).
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, 120_000);
        child.on('error', reject);
        child.on('exit', (code) => {
          clearTimeout(timer);
          if (timedOut) reject(new Error(`the night child (KILL_STEP=${env.KILL_STEP ?? 'unset'}) did not finish within 120 s and was stopped. Its output:\n${output || '(none)'}`));
          else resolve(code);
        });
      });
    assert.notEqual(await run(true, { KILL_STEP: 'fix' }), 0);
    const before = spans();
    assert.ok(before.some((s) => s.name === 'step:prep' && s.jobId === 'demo#1@ccccccc'), JSON.stringify(before));
    assert.equal(await run(false, { KILL_STEP: '' }), 0);
    const after = spans();
    assert.deepEqual(after.slice(0, before.length), before, 'nothing overwritten');
    const resumed = after.find((s) => s.name === 'job' && s.resumed === true);
    assert.equal(resumed.jobId, 'demo#1@ccccccc');
    assert.equal(resumed.status, 'passed');
    const resumedSteps = after.filter((s) => s.parentSpanId === resumed.spanId).map((s) => s.name);
    assert.deepEqual(resumedSteps, ['step:fix', 'step:recheck_ci', 'step:review', 'step:gate']);
  });

  it(`Omega's telemetry (${TELEMETRY_KEY}) is off unless the user sets it`, () => {
    assert.equal(process.env[TELEMETRY_KEY], '0');
    const file = path.join(dir, '.env');
    // An empty value keeps it off; a set value wins.
    for (const [line, want] of [['OMEGA_TELEMETRY=', '0'], ['OMEGA_TELEMETRY=1', '1']]) {
      process.env[TELEMETRY_KEY] = '0';
      writeFileSync(file, `${line}\n`);
      loadEnv(file);
      assert.equal(process.env[TELEMETRY_KEY], want, line);
    }
    process.env[TELEMETRY_KEY] = '0';
    assert.ok(!existsSync(path.join(dir, 'runs', '2026-12-22', 'trace.jsonl')));
  });
});
