import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FixerConfigError } from '../src/agents/fixer.mjs';
import { baseStatePath } from '../src/agents/prep.mjs';
import { report } from '../src/agents/reporter.mjs';
import { localDate, log, shiftDate } from '../src/log.mjs';
import { nightPath, runNight, shiftEndAfter } from '../src/night.mjs';
import { checkpointPath, ledgerPath, queuePath, readJson, readLedger, writeJsonAtomic } from '../src/state.mjs';
import { createUpgradeWorkflow, progressOf } from '../src/workflow.mjs';

const childScript = fileURLToPath(new URL('./fixtures/night-child.mjs', import.meta.url));

let dir;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-night-'));
  process.env.NIGHT_SHIFT_STATE_DIR = path.join(dir, 'state');
  process.env.NIGHT_SHIFT_RUNS_DIR = path.join(dir, 'runs');
});
afterEach(async () => {
  delete process.env.NIGHT_SHIFT_STATE_DIR;
  delete process.env.NIGHT_SHIFT_RUNS_DIR;
  await fs.rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Pull the plug (cookbook 39): SIGKILL while wait_ci polls, then restart.

function startChild(recordFile, { killOnWaiting }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childScript], {
      env: { ...process.env, CHILD_RECORD: recordFile, NIGHT_SHIFT_QUIET: '1', SHIFT_MS: '3000' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout.on('data', (chunk) => {
      if (killOnWaiting && String(chunk).includes('WAITING')) child.kill('SIGKILL');
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
}

describe('night: pull the plug', () => {
  it('a SIGKILL while wait_ci polls is resumed: no second prep or push, the same CI run, one ledger entry', async () => {
    const recordFile = path.join(dir, 'record.txt');
    const first = await startChild(recordFile, { killOnWaiting: true });
    assert.notEqual(first.code, 0, `killed: ${first.stderr}`);
    const before = (await fs.readFile(recordFile, 'utf8')).trim().split('\n');
    assert.ok(before.includes('prep demo#1@ccccccc') && before.includes('push night-shift/pr-1'), before.join(' | '));
    assert.equal(before.at(-1), 'blocking');
    const saved = await readJson(checkpointPath());
    assert.equal(saved.jobId, 'demo#1@ccccccc');
    assert.deepEqual(saved.runIds, { ['d'.repeat(40)]: [777] }, 'the CI run id is in the checkpoint');
    assert.deepEqual(saved.checkpoint.nextNodeIds, ['wait_ci']);

    const second = await startChild(recordFile, { killOnWaiting: false });
    assert.equal(second.code, 0, second.stderr);
    const after = (await fs.readFile(recordFile, 'utf8')).trim().split('\n').slice(before.length);
    assert.ok(!after.some((l) => l.startsWith('prep demo#1')), `prep ran again: ${after.join(' | ')}`);
    assert.ok(!after.includes('push night-shift/pr-1'), 'no second push');
    assert.ok(after.includes('wait demo#1@ccccccc [777]'), 're-polls the saved run');
    assert.ok(after.includes('gate demo#1@ccccccc success'));
    assert.deepEqual(after.slice(-2), ['report', 'exit 0']);

    const ledger = await readLedger();
    const ids = ledger.map((e) => e.id);
    assert.deepEqual(ids.toSorted(), [`demo#base@${localDate()}`, 'demo#1@ccccccc'].toSorted());
    assert.equal(new Set(ids).size, ids.length, 'no duplicate ledger entry');
    assert.equal(ledger.find((e) => e.id === 'demo#1@ccccccc').status, 'passed');
    assert.ok(!existsSync(checkpointPath()), 'checkpoint cleared');

    const nightLog = await fs.readFile(path.join(dir, 'runs', localDate(), 'night.log'), 'utf8');
    assert.match(nightLog, /picked up again from step 2 of 6 \(demo#1@ccccccc\): wait_ci/);
    assert.match(nightLog, /shift started/);
  });
});

// ---------------------------------------------------------------------------
// In process: the routes through the workflow.

const TARGET = { name: 'demo', upstream: 'up/demo', fork: 'me/demo', defaultBranch: 'master', sonarProjectKey: 'me_demo' };
const JOB = { id: 'demo#1@ccccccc', repo: 'demo', upstreamPr: 1, title: 'Bump chai', packages: [{ name: 'chai', to: '6.3.0' }], headSha: 'c'.repeat(40) };
const red = (logExcerpt) => ({ conclusion: 'failure', failedJobs: [{ name: 'build', jobId: 9, url: 'u', runId: 55 }], logExcerpt, runIds: [55] });
const green = (runIds = [56]) => ({ conclusion: 'success', failedJobs: [], logExcerpt: '', runIds });

function stubOps(script) {
  const calls = [];
  const ops = {
    syncFork: async () => calls.push('sync'),
    scout: async () => {
      calls.push('scout');
      await writeJsonAtomic(queuePath(), script.queue ?? [JOB]);
    },
    prep: async (job) => {
      calls.push(`prep ${job.id}`);
      return { status: 'ready', branch: 'b', headSha: (job.base ? 'b' : 'd').repeat(40), pr: { number: 1, url: 'u' } };
    },
    waitForCi: async (job, sha, { runIds }) => {
      calls.push(`wait ${job.base ? 'base' : 'upgrade'} ${sha.slice(0, 3)} [${runIds}]`);
      return script.ci(job, sha, runIds);
    },
    rerun: async (job, runIds) => {
      calls.push(`rerun [${runIds}]`);
      return { ok: true };
    },
    fix: async (job) => {
      calls.push(`fix ${job.base ? 'base' : 'upgrade'}`);
      return script.fix(job);
    },
    gate: async (job) => {
      calls.push(`gate ${job.base ? 'base' : 'upgrade'}`);
      return script.gate?.(job) ?? { status: 'passed', reasons: [], issues: [], prUrl: 'u' };
    },
  };
  return { ops, calls };
}

async function night(ops, extra = {}) {
  const logs = [];
  const code = await runNight({
    targets: [TARGET],
    ops,
    maxFixes: 25,
    shiftEnd: { hour: 6, minute: 30 },
    shiftEndAt: Date.now(),
    retry: { maxAttempts: 1 },
    reporter: async () => logs.push('report'),
    logger: (agent, message) => logs.push(`${agent} ${message}`),
    ...extra,
  });
  return { code, logs };
}

describe('night: routes', () => {
  it('a base fixed by Tirion that is needs-human but green is healthy; upgrades build on it', async () => {
    const fixedSha = 'f'.repeat(40);
    const { ops, calls } = stubOps({
      ci: (job, sha) => (job.base && sha !== fixedSha ? red('TypeError: boom\n##[error]Process completed with exit code 1.') : green()),
      fix: async (job) => {
        // runAttempt records the attempt in state; the stub does the same.
        const file = baseStatePath('demo');
        const state = await readJson(file, {});
        await writeJsonAtomic(file, { ...state, fixAttempts: 1, attempts: [{ attempt: 1, status: 'pushed', sha: fixedSha, costUsd: 0.3 }] });
        return { status: 'pushed', sha: fixedSha };
      },
      gate: (job) => (job.base ? { status: 'needs-human', reasons: ['drops Node 12'], issues: [] } : undefined),
    });
    const { code, logs } = await night(ops);
    assert.equal(code, 0);
    assert.deepEqual(calls, [
      'sync',
      `prep demo#base@${localDate()}`,
      'wait base bbb []',
      'fix base',
      'wait base fff []',
      'gate base',
      'scout',
      'prep demo#1@ccccccc',
      'wait upgrade ddd []',
      'gate upgrade',
    ]);
    const base = await readJson(baseStatePath('demo'));
    assert.equal(base.healthy, true);
    assert.equal(base.baseRef, 'night-shift/base');
    assert.deepEqual(base.history.map((h) => h.class), ['code-break', 'passing']);
    const ledger = await readLedger();
    assert.deepEqual(ledger.map((e) => [e.id, e.status]), [
      [`demo#base@${localDate()}`, 'needs-human'],
      ['demo#1@ccccccc', 'passed'],
    ]);
    assert.ok(logs.some((l) => /base CI is green \(needs a human: |upgrades build on night-shift\/base/.test(l)), logs.join('\n'));
  });

  it('flaky-infra re-runs once, then wait_ci re-polls the re-run', async () => {
    let waits = 0;
    const { ops, calls } = stubOps({
      ci: (job, sha, runIds) => {
        if (job.base) return green();
        waits += 1;
        return waits === 1 ? red('##[error]Cache service responded with 400') : green(runIds);
      },
      fix: () => ({ status: 'gave-up' }),
    });
    const { code } = await night(ops);
    assert.equal(code, 0);
    assert.deepEqual(calls.slice(-5), ['prep demo#1@ccccccc', 'wait upgrade ddd []', 'rerun [55]', 'wait upgrade ddd [55]', 'gate upgrade']);
  });

  it('a failed gate goes back to the Fixer, up to MAX_ATTEMPTS, then gives up', async () => {
    let n = 0;
    const { ops, calls } = stubOps({
      ci: () => green(),
      fix: async (job) => {
        n += 1;
        const file = path.join(process.env.NIGHT_SHIFT_STATE_DIR, 'upgrade-demo-1.json');
        await writeJsonAtomic(file, { ...(await readJson(file, {})), fixAttempts: n });
        return { status: 'pushed', sha: `${n}`.repeat(40) };
      },
      gate: (job) => (job.base ? undefined : { status: 'gate-failed', reasons: ['new_coverage is 50'], issues: [{ message: 'x' }] }),
    });
    const { code } = await night(ops, { maxAttempts: 2 });
    assert.equal(code, 0);
    assert.deepEqual(calls.filter((c) => c.startsWith('fix') || c.startsWith('gate upgrade')), ['gate upgrade', 'fix upgrade', 'gate upgrade', 'fix upgrade', 'gate upgrade']);
    const entry = (await readLedger()).find((e) => e.id === JOB.id);
    assert.equal(entry.status, 'gave-up');
    assert.match(entry.reason, /after 2 Tirion attempts: new_coverage is 50/);
    const state = await readJson(path.join(process.env.NIGHT_SHIFT_STATE_DIR, 'upgrade-demo-1.json'));
    assert.deepEqual(state.ci.sonarIssues, [{ message: 'x' }], 'the next attempt would get the Sonar issues');
  });

  it('MAX_FIXES stops calling Tirion', async () => {
    const { ops, calls } = stubOps({ ci: (job) => (job.base ? green() : red('TypeError: x')), fix: () => ({ status: 'gave-up' }) });
    await night(ops, { maxFixes: 0 });
    assert.ok(!calls.some((c) => c.startsWith('fix')));
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'budget');
  });

  it('a Fixer config-error stops the whole night with exit code 2, nothing ledgered', async () => {
    const { ops, calls } = stubOps({
      ci: () => red('TypeError: x'),
      fix: () => {
        throw new FixerConfigError('error: cli: --output-schema is not supported');
      },
    });
    const { code, logs } = await night(ops);
    assert.equal(code, 2);
    assert.ok(!calls.includes('scout'), 'nothing after the config error');
    assert.deepEqual(await readLedger(), []);
    assert.ok(!existsSync(checkpointPath()));
    assert.ok(logs.some((l) => /^night CONFIG ERROR on demo#base@.+ stopping the night \(exit 2\): error: cli:/.test(l)), logs.join('\n'));
  });

  it('keeps watch until SHIFT_END: heartbeat, re-scout, then the Reporter', async () => {
    let t = Date.parse('2026-12-21T23:00:00');
    const { ops, calls } = stubOps({ ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    const { code, logs } = await night(ops, {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      shiftEndAt: t + 61 * 60_000,
    });
    assert.equal(code, 0);
    assert.equal(logs.filter((l) => l.startsWith('night heartbeat')).length, 6);
    assert.equal(calls.filter((c) => c === 'scout').length, 3, 'start + every 30 min');
    assert.equal(calls.filter((c) => c.startsWith('prep demo#1')).length, 1, 'a job is run once');
    assert.deepEqual(logs.slice(-2), ['report', 'night shift ended']);
  });
});

// ---------------------------------------------------------------------------
// The shift date: one runs/<date>/ folder per shift, across midnight and restarts.

describe('night: shift date', () => {
  const MINUTE = 60_000;
  const at = (s) => Date.parse(s); // local time
  const tick = async (ms) => {
    mock.timers.tick(ms);
  };
  const morningReport = (args) => report({ ...args, generate: null, repoNames: ['demo'], learned: { fixes: [], lessons: [] } });
  let quiet;
  beforeEach(() => {
    quiet = process.env.NIGHT_SHIFT_QUIET;
    process.env.NIGHT_SHIFT_QUIET = '1';
  });
  afterEach(() => {
    mock.timers.reset();
    if (quiet === undefined) delete process.env.NIGHT_SHIFT_QUIET;
    else process.env.NIGHT_SHIFT_QUIET = quiet;
  });

  it('a shift started at 23:50 that logs at 00:10 writes to the start date folder', async () => {
    mock.timers.enable({ apis: ['Date'], now: at('2026-12-21T23:50:00') });
    const { ops } = stubOps({ ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    const code = await runNight({
      targets: [TARGET],
      ops,
      logger: log,
      sleep: tick,
      maxFixes: 25,
      shiftEnd: { hour: 6, minute: 30 },
      shiftEndAt: at('2026-12-22T00:20:00'),
      heartbeatMs: 20 * MINUTE,
      watchMs: 24 * 60 * MINUTE,
      retry: { maxAttempts: 1 },
      reporter: morningReport,
    });
    assert.equal(code, 0);
    assert.equal(shiftDate(), null, 'the pin is released when the night ends');

    const nightLog = await fs.readFile(path.join(dir, 'runs', '2026-12-21', 'night.log'), 'utf8');
    assert.match(nightLog, /^23:50  night +shift started/m);
    assert.match(nightLog, /^00:10  night +heartbeat:/m);
    assert.match(nightLog, /^00:20  night +shift ended$/m);
    assert.ok(existsSync(path.join(dir, 'runs', '2026-12-21', 'morning-report.md')), 'the Reporter writes to the shift folder');
    assert.ok(!existsSync(path.join(dir, 'runs', '2026-12-22')), 'nothing splits off at midnight');
    const ledger = await readLedger();
    assert.ok(ledger.length > 0);
    assert.ok(ledger.every((e) => e.night === '2026-12-21'), JSON.stringify(ledger));
    assert.ok(ledger.some((e) => e.id === 'demo#base@2026-12-21'));
  });

  it('a restart after midnight resumes into the shift date saved in the checkpoint', async () => {
    // Before midnight: the upgrade is waiting on CI; keep a copy of the checkpoint at that moment.
    mock.timers.enable({ apis: ['Date'], now: at('2026-12-21T23:50:00') });
    let snapshot = null;
    const { ops } = stubOps({ ci: () => green([777]), fix: () => ({ status: 'gave-up' }) });
    ops.waitForCi = async (job, sha, { runIds, onRunIds }) => {
      if (!job.base && runIds.length === 0) {
        await onRunIds([777]);
        snapshot = await readJson(checkpointPath());
      }
      return green([777]);
    };
    const quietLog = () => {};
    await runNight({ targets: [TARGET], ops, logger: log, sleep: tick, maxFixes: 25, shiftEndAt: at('2026-12-21T23:55:00'), retry: { maxAttempts: 1 }, reporter: quietLog });
    assert.equal(snapshot?.shiftDate, '2026-12-21', 'the checkpoint carries the shift date');
    assert.deepEqual(snapshot.checkpoint.nextNodeIds, ['wait_ci']);

    // As if killed there: the checkpoint is back, the job is not ledgered, night.json is gone.
    await writeJsonAtomic(checkpointPath(), snapshot);
    await fs.rm(ledgerPath(), { force: true });
    await fs.rm(nightPath(), { force: true });

    // Restart at 00:10 the next day.
    mock.timers.setTime(at('2026-12-22T00:10:00'));
    const code = await runNight({
      targets: [TARGET],
      ops,
      logger: log,
      sleep: tick,
      maxFixes: 25,
      shiftEndAt: at('2026-12-22T00:20:00'),
      heartbeatMs: 5 * MINUTE,
      watchMs: 24 * 60 * MINUTE,
      retry: { maxAttempts: 1 },
      reporter: morningReport,
    });
    assert.equal(code, 0);
    const nightLog = await fs.readFile(path.join(dir, 'runs', '2026-12-21', 'night.log'), 'utf8');
    assert.match(nightLog, /^00:10  night +picked up again from step 2 of 6 \(demo#1@ccccccc\): wait_ci$/m);
    assert.match(nightLog, /^00:15  night +heartbeat:/m);
    assert.ok(existsSync(path.join(dir, 'runs', '2026-12-21', 'morning-report.md')));
    assert.ok(!existsSync(path.join(dir, 'runs', '2026-12-22')), 'the restart keeps the shift folder');
    assert.equal((await readJson(nightPath())).night, '2026-12-21');
    const entry = (await readLedger()).find((e) => e.id === JOB.id);
    assert.equal(entry.status, 'passed');
    assert.equal(entry.night, '2026-12-21');
  });
});

describe('night pieces', () => {
  it('shiftEndAfter: today when still ahead, else tomorrow', () => {
    const at = (s) => Date.parse(s);
    assert.equal(shiftEndAfter(at('2026-12-21T22:30:00'), { hour: 6, minute: 30 }), at('2026-12-22T06:30:00'));
    assert.equal(shiftEndAfter(at('2026-12-22T03:00:00'), { hour: 6, minute: 30 }), at('2026-12-22T06:30:00'));
  });

  it('the workflow validates, and progressOf names the step a resume goes to', () => {
    const { workflow } = createUpgradeWorkflow({ ops: {} });
    assert.deepEqual(workflow.nodes.map((n) => n.id), ['input', 'prep', 'wait_ci', 'triage', 'rerun', 'fix', 'recheck_ci', 'gate', 'out']);
    assert.ok(workflow.edges.some((e) => e.loop && e.source === 'gate' && e.target === 'fix'));
    assert.deepEqual(progressOf({ nextNodeIds: ['wait_ci'] }), { step: 2, total: 6, node: 'wait_ci' });
    assert.deepEqual(progressOf({ nextNodeIds: ['rerun'] }), { step: 2, total: 6, node: 'rerun' });
    assert.deepEqual(progressOf({ nextNodeIds: ['gate'] }), { step: 6, total: 6, node: 'gate' });
  });
});
