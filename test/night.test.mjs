import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildTask, FixerConfigError, interpretRun } from '../src/agents/fixer.mjs';
import { baseStatePath, upgradeStatePath } from '../src/agents/prep.mjs';
import { report } from '../src/agents/reporter.mjs';
import { localDate, log, shiftDate } from '../src/log.mjs';
import { nightPath, roundRobin, runNight, shiftEndAfter } from '../src/night.mjs';
import { checkpointPath, ledgerPath, queuePath, readJson, readLedger, writeJsonAtomic } from '../src/state.mjs';
import { createSteps, createUpgradeWorkflow, PIPELINE, progressOf } from '../src/workflow.mjs';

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

function startChild(recordFile, { killOnWaiting, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childScript], {
      env: { ...process.env, CHILD_RECORD: recordFile, NIGHT_SHIFT_QUIET: '1', SHIFT_MS: '3000', ...env },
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
    assert.ok(after.includes('wait demo#1@ccccccc ddd [777]'), 're-polls the saved run');
    assert.ok(after.includes('gate demo#1@ccccccc success'));
    assert.deepEqual(after.slice(-2), ['report', 'exit 0']);

    const ledger = await readLedger();
    const ids = ledger.map((e) => e.id);
    assert.deepEqual(ids.toSorted(), [`demo#base@${localDate()}`, 'demo#1@ccccccc'].toSorted());
    assert.equal(new Set(ids).size, ids.length, 'no duplicate ledger entry');
    assert.equal(ledger.find((e) => e.id === 'demo#1@ccccccc').status, 'passed');
    assert.ok(!existsSync(checkpointPath()), 'checkpoint cleared');

    const nightLog = await fs.readFile(path.join(dir, 'runs', localDate(), 'night.log'), 'utf8');
    assert.match(nightLog, /picked up again from step 2 of 7 \(demo#1@ccccccc\): wait_ci/);
    assert.match(nightLog, /shift started/);
  });

  // The upgrade's step for a record line of the child, or for a triage line of the night log.
  const stepOfRecord = (line) => {
    if (line.startsWith('prep demo#1')) return 'prep';
    if (line.startsWith('wait demo#1@ccccccc ddd')) return 'wait_ci';
    if (line.startsWith('fix demo#1')) return 'fix';
    if (line.startsWith('wait demo#1@ccccccc eee')) return 'recheck_ci';
    if (line.startsWith('review demo#1')) return 'review';
    if (line.startsWith('gate demo#1')) return 'gate';
    return null;
  };

  // Kill inside one step, restart, and return what the restart did.
  async function killInStep(step) {
    const caseDir = path.join(dir, step);
    const env = { NIGHT_SHIFT_STATE_DIR: path.join(caseDir, 'state'), NIGHT_SHIFT_RUNS_DIR: path.join(caseDir, 'runs') };
    const recordFile = path.join(caseDir, 'record.txt');
    await fs.mkdir(caseDir, { recursive: true });
    const first = await startChild(recordFile, { killOnWaiting: true, env: { ...env, KILL_STEP: step } });
    assert.notEqual(first.code, 0, `${step}: not killed: ${first.stderr}`);
    const before = (await fs.readFile(recordFile, 'utf8')).trim().split('\n');
    assert.equal(before.at(-1), 'blocking', `${step}: ${before.join(' | ')}`);
    const logFile = path.join(caseDir, 'runs', localDate(), 'night.log');
    const logBefore = (await fs.readFile(logFile, 'utf8')).length;

    const second = await startChild(recordFile, { killOnWaiting: false, env: { ...env, KILL_STEP: '' } });
    assert.equal(second.code, 0, `${step}: ${second.stderr}`);
    const after = (await fs.readFile(recordFile, 'utf8')).trim().split('\n').slice(before.length);
    const logAfter = (await fs.readFile(logFile, 'utf8')).slice(logBefore);
    const ledger = (await fs.readFile(path.join(caseDir, 'state', 'ledger.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    // Steps in the order they ran after the restart: triage has no operation, its log line counts.
    const ran = [];
    const triageLine = logAfter.split('\n').findIndex((l) => /triage +demo#1@ddddddd code-break/.test(l));
    for (const line of after) {
      const s = stepOfRecord(line);
      if (s === 'fix' && triageLine !== -1) ran.push('triage');
      if (s) ran.push(s);
    }
    return { after, logAfter, ledger, ran };
  }

  it('a SIGKILL inside any of the 7 steps is resumed from that step, the later steps run once, one ledger entry', async () => {
    const results = await Promise.all(PIPELINE.map((step) => killInStep(step)));
    PIPELINE.forEach((step, i) => {
      const { after, logAfter, ledger, ran } = results[i];
      assert.match(logAfter, new RegExp(`picked up again from step ${i + 1} of 7 \\(demo#1@ccccccc\\): ${step}\\n`), `${step}: ${logAfter}`);
      assert.deepEqual([...new Set(ran)], PIPELINE.slice(i), `${step}: ran ${ran.join(', ')} | ${after.join(' | ')}`);
      assert.deepEqual(ran, PIPELINE.slice(i), `${step}: a step ran twice: ${ran.join(', ')}`);
      const entries = ledger.filter((e) => e.id === 'demo#1@ccccccc');
      assert.equal(entries.length, 1, `${step}: ${JSON.stringify(entries)}`);
      assert.equal(entries[0].status, 'passed', `${step}: ${JSON.stringify(entries[0])}`);
    });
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
    // A re-check of a waiting gate is recorded as "recheck", the workflow's gate as "gate".
    gate: async (job, ci, opts = {}) => {
      calls.push(`${opts.recheck ? 'recheck' : 'gate'} ${job.base ? 'base' : 'upgrade'}`);
      return script.gate?.(job, opts) ?? { status: 'passed', reasons: [], issues: [], prUrl: 'u' };
    },
  };
  if (script.sonarReady) {
    ops.sonarReady = async (job, state) => {
      calls.push(`sonar ${job.base ? 'base' : 'upgrade'}`);
      return script.sonarReady(job, state);
    };
  }
  if (script.review) {
    ops.review = async (job, state) => {
      calls.push(`review ${job.base ? 'base' : 'upgrade'} ${String(state.headSha).slice(0, 3)}`);
      return script.review(job, state);
    };
  }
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

  // GitHub found no runner and cancelled the jobs (client_js#base, 22 Dec): no job really failed.
  const cancelled = () => ({ ...red(''), allCancelled: true });
  const NO_RUNNER = 'GitHub cancelled the CI jobs (no runner)';

  it('only cancelled jobs are re-run once; cancelled again ends as ci-cancelled: no Tirion, no gate, the report says why', async () => {
    const { ops, calls } = stubOps({ ci: (job) => (job.base ? green() : cancelled()), fix: () => ({ status: 'gave-up' }) });
    const reporter = async (args) => report({ ...args, generate: null, repoNames: ['demo'], learned: { fixes: [], lessons: [] } });
    const { code } = await night(ops, { reporter });
    assert.equal(code, 0);
    assert.deepEqual(calls.slice(-4), ['prep demo#1@ccccccc', 'wait upgrade ddd []', 'rerun [55]', 'wait upgrade ddd [55]']);
    assert.ok(!calls.includes('fix upgrade') && !calls.includes('gate upgrade'), calls.join(' | '));
    const entry = (await readLedger()).find((e) => e.id === JOB.id);
    assert.equal(entry.status, 'ci-cancelled');
    assert.equal(entry.reason, NO_RUNNER);
    const text = await fs.readFile(path.join(dir, 'runs', localDate(), 'morning-report.md'), 'utf8');
    assert.ok(text.includes(`demo #1: CI cancelled — ${NO_RUNNER}`), text);
    assert.ok(text.includes('| demo | 1 | ended with cancelled CI jobs, no test failed |'), text);
    assert.ok(text.includes('Nothing is ready for review this time.'), text);
  });

  it('a re-run killed after saving its attempts is not posted twice, and the next CI wait counts only the new attempt', async () => {
    const sha = 'd'.repeat(40);
    await writeJsonAtomic(upgradeStatePath('demo', 1), { name: 'demo', upstreamPr: 1, headSha: sha, ci: { ...red('##[error]Cache service responded with 400'), headSha: sha } });
    const befores = [];
    const waits = [];
    const ops = {
      rerun: async (job, ids, opts) => {
        befores.push(opts.before);
        await opts.onBefore({ 55: 1 });
        if (befores.length === 1) throw new Error('killed right after the POST');
        return { ok: true, minAttempts: { 55: 2 } };
      },
      waitForCi: async (job, s, opts) => {
        waits.push(opts);
        return green([55]);
      },
    };
    const steps = createSteps({ ops, logger: () => {} });
    await assert.rejects(steps.rerun({ job: JOB }), /killed/);
    const pending = (await readJson(upgradeStatePath('demo', 1))).reruns[sha];
    assert.deepEqual([pending.pending, pending.attemptsBefore, pending.runIds], [true, { 55: 1 }, [55]]);

    assert.deepEqual(await steps.rerun({ job: JOB }), { job: JOB, route: 'wait' });
    assert.deepEqual(befores, [undefined, { 55: 1 }], 'the restart hands back the saved attempts');
    const done = (await readJson(upgradeStatePath('demo', 1))).reruns[sha];
    assert.deepEqual([done.pending, done.ok, done.minAttempts], [undefined, true, { 55: 2 }]);
    await steps.wait_ci({ job: JOB });
    assert.deepEqual([waits[0].runIds, waits[0].minAttempts], [[55], { 55: 2 }]);
  });

  it('cancelled jobs that pass on the re-run go on as passing, without Tirion', async () => {
    let waits = 0;
    const { ops, calls } = stubOps({
      ci: (job, sha, runIds) => {
        if (job.base) return green();
        waits += 1;
        return waits === 1 ? cancelled() : green(runIds);
      },
      fix: () => ({ status: 'gave-up' }),
    });
    await night(ops);
    assert.deepEqual(calls.slice(-4), ['wait upgrade ddd []', 'rerun [55]', 'wait upgrade ddd [55]', 'gate upgrade']);
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'passed');
  });

  it('a real failure next to cancelled jobs is a code break for Tirion, as before', async () => {
    const { ops, calls } = stubOps({
      ci: (job) => (job.base ? green() : { ...red('TypeError: chai.use is not a function\n##[error]Process completed with exit code 1.'), allCancelled: false }),
      fix: () => ({ status: 'gave-up', reason: 'no change' }),
    });
    await night(ops);
    assert.ok(calls.includes('fix upgrade'), calls.join(' | '));
    assert.ok(!calls.some((c) => c.startsWith('rerun')), calls.join(' | '));
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'gave-up');
  });

  it('cancelled twice on the re-check after a fix ends as ci-cancelled, with no second Tirion attempt', async () => {
    const fixed = 'f'.repeat(40);
    const { ops, calls } = stubOps({
      ci: (job, sha) => (job.base ? green() : sha === fixed ? cancelled() : red('TypeError: boom\n##[error]Process completed with exit code 1.')),
      fix: () => ({ status: 'pushed', sha: fixed }),
    });
    await night(ops);
    assert.deepEqual(calls.slice(-4), ['fix upgrade', 'wait upgrade fff []', 'rerun [55]', 'wait upgrade fff [55]']);
    assert.equal(calls.filter((c) => c === 'fix upgrade').length, 1);
    assert.ok(!calls.includes('gate upgrade'));
    const entry = (await readLedger()).find((e) => e.id === JOB.id);
    assert.deepEqual([entry.status, entry.reason], ['ci-cancelled', NO_RUNNER]);
  });

  it('a base whose jobs are only cancelled, twice, is ci-cancelled: no Tirion, its upgrades wait', async () => {
    const { ops, calls } = stubOps({ ci: (job) => (job.base ? cancelled() : green()), fix: () => ({ status: 'gave-up' }) });
    const { logs } = await night(ops);
    assert.ok(!calls.includes('fix base'), calls.join(' | '));
    assert.equal(calls.filter((c) => c.startsWith('rerun')).length, 1);
    assert.ok(!calls.includes('scout'), 'no upgrades on an unknown base');
    const entry = (await readLedger()).find((e) => e.id === `demo#base@${localDate()}`);
    assert.deepEqual([entry.status, entry.reason], ['ci-cancelled', NO_RUNNER]);
    assert.ok(logs.some((l) => l.includes('base CI is not green (ci-cancelled)')), logs.join('\n'));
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

  it('a Fixer config-error stops the whole night with exit code 2, nothing ledgered, and still writes the morning report', async () => {
    const { ops, calls } = stubOps({
      ci: () => red('TypeError: x'),
      fix: () => {
        throw new FixerConfigError('error: cli: --output-schema is not supported');
      },
    });
    const reports = [];
    const reporter = async (args) => {
      reports.push(args);
      return report({ ...args, generate: null, repoNames: ['demo'], learned: { fixes: [], lessons: [] } });
    };
    const { code, logs } = await night(ops, { reporter });
    assert.equal(code, 2);
    assert.ok(!calls.includes('scout'), 'nothing after the config error');
    assert.deepEqual(await readLedger(), []);
    assert.ok(!existsSync(checkpointPath()));
    assert.ok(logs.some((l) => /^night CONFIG ERROR on demo#base@.+ stopping the night \(exit 2\): error: cli:/.test(l)), logs.join('\n'));

    assert.equal(reports.length, 1, 'the Reporter ran');
    assert.match(reports[0].stopped.reason, /^config error on demo#base@.+: error: cli: --output-schema is not supported$/);
    assert.equal(typeof reports[0].stopped.at, 'number');
    const text = await fs.readFile(path.join(dir, 'runs', localDate(), 'morning-report.md'), 'utf8');
    assert.match(text, /^- 🛑 The shift stopped early at \d\d:\d\d: config error on demo#base@.+: error: cli: --output-schema is not supported$/m);
    assert.match(logs.at(-1), /^night shift stopped at \d\d:\d\d: config error on demo#base@/);
  });

  it('a Reporter failure is logged and does not change the exit code', async () => {
    const { ops } = stubOps({
      ci: () => red('TypeError: x'),
      fix: () => {
        throw new FixerConfigError('error: cli: --output-schema is not supported');
      },
    });
    const reporter = async () => {
      throw new Error('disk full');
    };
    const { code, logs } = await night(ops, { reporter });
    assert.equal(code, 2);
    assert.ok(logs.includes('night morning report failed: disk full'), logs.join('\n'));

    const fine = stubOps({ ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    const ok = await night(fine.ops, { reporter });
    assert.equal(ok.code, 0, 'a normal night still exits 0');
    assert.ok(ok.logs.includes('night morning report failed: disk full'));
  });

  it('an unexpected error still writes the morning report saying when and why, then fails', async () => {
    let t = Date.parse('2026-12-22T01:00:00');
    const { ops } = stubOps({ ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    const reports = [];
    await assert.rejects(
      night(ops, {
        now: () => t,
        sleep: async () => {
          throw new Error('clock broke');
        },
        shiftEndAt: t + 60 * 60_000,
        reporter: async (args) => reports.push(args),
      }),
      /clock broke/,
    );
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0].stopped, { at: t, reason: 'unexpected error: clock broke' });
  });

  // ---- refused permissions: never stop the night
  const GREP_REFUSAL = 'permission: grep, denied under fail-on-ask: reads outside this workspace';
  const JOB2 = { ...JOB, id: 'demo#2@eeeeeee', upstreamPr: 2, title: 'Bump mocha', packages: [{ name: 'mocha', to: '12.0.3' }] };
  // What runAttempt records for a counted attempt.
  async function counted(job, result) {
    const file = upgradeStatePath(job.repo, job.upstreamPr);
    const state = await readJson(file, {});
    const fixAttempts = (state.fixAttempts ?? 0) + 1;
    await writeJsonAtomic(file, { ...state, fixAttempts, attempts: [...(state.attempts ?? []), { attempt: fixAttempts, status: result.status, summary: result.reason ?? '' }] });
    return result;
  }
  // Tirion's barrelsby#727 run, through the Fixer's own reading of it.
  const grepRefused = () => {
    const out = interpretRun({ exitCode: 1, stdout: JSON.stringify({ final_text: 'Let me check the npm cache.' }), stderr: `${GREP_REFUSAL}\n` });
    return { status: out.status, reason: out.reason, costUsd: out.costUsd };
  };
  const fixedSha = (job) => (job.upstreamPr === 2 ? '2' : '1').repeat(40);

  it('the barrelsby#727 grep refusal does not stop the night: refused on every attempt is gave-up, and the next job runs', async () => {
    const { ops, calls } = stubOps({
      queue: [JOB, JOB2],
      ci: (job, sha) => (job.base || sha === fixedSha(job) ? green() : red('TypeError: x')),
      fix: (job) => counted(job, job.upstreamPr === 1 ? grepRefused() : { status: 'pushed', sha: fixedSha(job) }),
    });
    const { code, logs } = await night(ops, { maxAttempts: 3 });
    assert.equal(code, 0);
    assert.ok(!logs.some((l) => l.includes('CONFIG ERROR')), logs.join('\n'));
    assert.deepEqual(calls.slice(calls.indexOf('prep demo#1@ccccccc')), [
      'prep demo#1@ccccccc',
      'wait upgrade ddd []',
      'fix upgrade',
      'fix upgrade',
      'fix upgrade',
      'prep demo#2@eeeeeee',
      'wait upgrade ddd []',
      'fix upgrade',
      'wait upgrade 222 []',
      'gate upgrade',
    ]);
    const ledger = await readLedger();
    const first = ledger.find((e) => e.id === JOB.id);
    assert.equal(first.status, 'gave-up');
    assert.equal(first.reason, `Tirion was refused a permission on attempt 3 of 3: ${GREP_REFUSAL}`);
    assert.equal(ledger.find((e) => e.id === JOB2.id).status, 'passed', 'the next job ran');
    assert.ok(logs.includes('fixer demo#1: attempt 1 refused, trying again (1 of 3 attempts used)'), logs.join('\n'));
    assert.equal((await readJson(path.join(process.env.NIGHT_SHIFT_STATE_DIR, 'night.json'))).fixesUsed, 4, 'every refused attempt used the budget');
  });

  it('refused twice, then fixed: the job ends as pushed and passes the gate', async () => {
    let n = 0;
    const { ops, calls } = stubOps({
      ci: (job, sha) => (job.base || sha === fixedSha(job) ? green() : red('TypeError: x')),
      fix: (job) => counted(job, ++n <= 2 ? grepRefused() : { status: 'pushed', sha: fixedSha(job) }),
    });
    const { code } = await night(ops, { maxAttempts: 3 });
    assert.equal(code, 0);
    assert.deepEqual(calls.slice(-6), ['wait upgrade ddd []', 'fix upgrade', 'fix upgrade', 'fix upgrade', 'wait upgrade 111 []', 'gate upgrade']);
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'passed');
    const state = await readJson(upgradeStatePath('demo', 1));
    assert.deepEqual(state.attempts.map((a) => a.status), ['refused', 'refused', 'pushed']);
    assert.equal(state.headSha, fixedSha(JOB));
  });

  it('refused while the budget runs out ends as gave-up, not budget', async () => {
    const { ops, calls } = stubOps({ ci: (job) => (job.base ? green() : red('TypeError: x')), fix: (job) => counted(job, grepRefused()) });
    await night(ops, { maxAttempts: 3, maxFixes: 2 });
    assert.equal(calls.filter((c) => c === 'fix upgrade').length, 2);
    const entry = (await readLedger()).find((e) => e.id === JOB.id);
    assert.equal(entry.status, 'gave-up');
    assert.match(entry.reason, /^Tirion was refused a permission on attempt 2 of 3: permission: grep/);
  });

  it('gave-up reasons are cut to the first sentence in night.log and the ledger; the state keeps the full text', async () => {
    const full = `Could not find a fix that keeps chai 6. ${'It tried a dynamic import and a wrapper module. '.repeat(10)}`.trim();
    const { ops } = stubOps({ ci: (job) => (job.base ? green() : red('TypeError: x')), fix: (job) => counted(job, { status: 'gave-up', reason: full }) });
    const { logs } = await night(ops);
    const entry = (await readLedger()).find((e) => e.id === JOB.id);
    assert.equal(entry.reason, 'Could not find a fix that keeps chai 6.');
    assert.ok(logs.includes('night demo#1@ccccccc gave-up: Could not find a fix that keeps chai 6.'), logs.join('\n'));
    assert.equal((await readJson(upgradeStatePath('demo', 1))).outcome.reason, full);

    // No sentence end within 200 characters: cut at a word boundary.
    await fs.rm(path.join(dir, 'state'), { recursive: true, force: true });
    const words = 'word '.repeat(80).trim();
    const long = stubOps({ ci: (job) => (job.base ? green() : red('TypeError: x')), fix: (job) => counted(job, { status: 'gave-up', reason: words }) });
    await night(long.ops);
    const cut = (await readLedger()).find((e) => e.id === JOB.id).reason;
    assert.ok(cut.length <= 200 && cut.endsWith('…'), cut);
    assert.equal((await readJson(upgradeStatePath('demo', 1))).outcome.reason, words);
  });

  it('Tirion unavailable (exit 75) is deferred: no ledger entry, tried again at the next watch', async () => {
    let t = Date.parse('2026-12-22T01:00:00');
    let fixes = 0;
    const { ops, calls } = stubOps({
      ci: (job, sha) => (job.base || sha === fixedSha(job) ? green() : red('TypeError: x')),
      fix: async (job) => {
        fixes += 1;
        if (fixes === 1) return { status: 'retry-later', reason: 'tirion exited 75 (provider unavailable)' };
        return counted(job, { status: 'pushed', sha: fixedSha(job) });
      },
    });
    const ledgerAtWatch = [];
    const { code, logs } = await night(ops, {
      now: () => t,
      sleep: async (ms) => {
        if (t + ms >= Date.parse('2026-12-22T01:30:00') && ledgerAtWatch.length === 0) ledgerAtWatch.push(await readLedger());
        t += ms;
      },
      shiftEndAt: t + 45 * 60_000,
    });
    assert.equal(code, 0);
    assert.ok(logs.includes('night demo#1@ccccccc deferred: Tirion unavailable (tirion exited 75 (provider unavailable)), trying again at the next watch'), logs.join('\n'));
    assert.ok(!ledgerAtWatch[0].some((e) => e.id === JOB.id), 'not in the ledger before the next watch');
    assert.equal(calls.filter((c) => c === 'prep demo#1@ccccccc').length, 2, 'run again at the next watch');
    const entries = (await readLedger()).filter((e) => e.id === JOB.id);
    assert.deepEqual(entries.map((e) => e.status), ['passed']);
    assert.ok(!('tirionUnavailable' in (await readJson(upgradeStatePath('demo', 1)))));
  });

  it('a deferred base check is run again at the next watch, then its upgrades', async () => {
    let t = Date.parse('2026-12-22T01:00:00');
    let fixes = 0;
    const { ops, calls } = stubOps({
      ci: (job, sha) => (!job.base || sha === 'f'.repeat(40) ? green() : red('TypeError: x')),
      fix: async () => {
        fixes += 1;
        if (fixes === 1) return { status: 'retry-later', reason: 'tirion exited 75 (provider unavailable)' };
        const file = baseStatePath('demo');
        await writeJsonAtomic(file, { ...(await readJson(file, {})), fixAttempts: 1, attempts: [{ attempt: 1, status: 'pushed' }] });
        return { status: 'pushed', sha: 'f'.repeat(40) };
      },
    });
    const { code, logs } = await night(ops, {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      shiftEndAt: t + 45 * 60_000,
    });
    assert.equal(code, 0);
    assert.ok(logs.some((l) => l === 'night demo: base check deferred, its upgrades wait for the next watch'), logs.join('\n'));
    assert.ok(!calls.slice(0, calls.indexOf('fix base', calls.indexOf('fix base') + 1)).includes('scout'), 'no scouting while the base is deferred');
    assert.equal(calls.filter((c) => c.startsWith('prep demo#base')).length, 2);
    assert.equal((await readLedger()).find((e) => e.id === JOB.id)?.status, 'passed');
  });

  // A night with watches every 30 min from 01:00.
  const watched = (ops, minutes = 45, extra = {}) => {
    let t = Date.parse('2026-12-22T01:00:00');
    return night(ops, {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      shiftEndAt: t + minutes * 60_000,
      ...extra,
    });
  };

  it('30 retry-later results (Tirion unavailable) leave fixesUsed at 0', async () => {
    let fixes = 0;
    const { ops } = stubOps({
      ci: (job) => (job.base ? green() : red('TypeError: x')),
      fix: async () => {
        fixes += 1;
        return { status: 'retry-later', reason: 'tirion exited 75 (provider unavailable)' };
      },
    });
    // Omega allows at most 10 tries per step: 10 at the start, 10 at each of the watches at +30 and +60 min.
    const { code, logs } = await watched(ops, 75, { retry: { maxAttempts: 10, backoffMs: 0, backoffFactor: 1, maxIntervalMs: 0 } });
    assert.equal(code, 0);
    assert.equal(fixes, 30, '30 retry-later results');
    assert.equal((await readJson(nightPath())).fixesUsed, 0);
    assert.equal(logs.filter((l) => l.startsWith('night demo#1@ccccccc deferred: Tirion unavailable')).length, 3, logs.join('\n'));
    assert.ok(!(await readLedger()).some((e) => e.id === JOB.id), 'Tirion-unavailable deferrals have no limit');
    assert.ok(!('errorDeferrals' in (await readJson(upgradeStatePath('demo', 1)))), 'and do not add to the error count');
  });

  it('a job whose CI wait throws "fetch failed" is deferred, then passes at the next watch', async () => {
    let upgradeWaits = 0;
    const { ops, calls } = stubOps({ ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    const wait = ops.waitForCi;
    ops.waitForCi = async (job, sha, o) => {
      if (!job.base && ++upgradeWaits === 1) {
        calls.push('wait upgrade throws');
        throw new TypeError('fetch failed');
      }
      return wait(job, sha, o);
    };
    const { code, logs } = await watched(ops);
    assert.equal(code, 0);
    const deferred = logs.find((l) => l.startsWith('night demo#1@ccccccc deferred: '));
    assert.match(deferred, /^night demo#1@ccccccc deferred: workflow failed: .*fetch failed.*, trying again at the next watch \(1 of 3\)$/);
    assert.deepEqual((await readLedger()).filter((e) => e.id === JOB.id).map((e) => e.status), ['passed']);
    assert.equal(calls.filter((c) => c === 'prep demo#1@ccccccc').length, 2);
    assert.ok(!('errorDeferrals' in (await readJson(upgradeStatePath('demo', 1)))), 'the count is cleared once there is a verdict');
  });

  it('a base check that throws once is retried at the next watch, and its upgrades then run', async () => {
    let baseWaits = 0;
    const { ops, calls } = stubOps({ ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    const wait = ops.waitForCi;
    ops.waitForCi = async (job, sha, o) => {
      if (job.base && ++baseWaits === 1) throw new Error('GitHub unreachable');
      return wait(job, sha, o);
    };
    const { code, logs } = await watched(ops);
    assert.equal(code, 0);
    assert.ok(logs.some((l) => /^night demo#base@.+ deferred: .*GitHub unreachable.*\(1 of 3\)$/.test(l)), logs.join('\n'));
    assert.ok(logs.includes('night demo: base check deferred, its upgrades wait for the next watch'));
    const firstScout = calls.indexOf('scout');
    assert.equal(calls.filter((c) => c.startsWith('prep demo#base')).length, 2);
    assert.ok(firstScout > calls.lastIndexOf(`prep demo#base@${localDate(new Date(Date.parse('2026-12-22T01:00:00')))}`), 'no scouting before the base retry');
    const ledger = await readLedger();
    assert.equal(ledger.find((e) => e.id.startsWith('demo#base@')).status, 'healthy');
    assert.equal(ledger.find((e) => e.id === JOB.id)?.status, 'passed');
  });

  it('a job that always errors is written as error after 3 deferrals; the night ends with exit 0 and a report', async () => {
    const { ops, calls } = stubOps({ ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    const wait = ops.waitForCi;
    ops.waitForCi = async (job, sha, o) => {
      if (!job.base) throw new TypeError('fetch failed');
      return wait(job, sha, o);
    };
    const { code, logs } = await watched(ops, 100);
    assert.equal(code, 0);
    for (const n of [1, 2, 3]) assert.ok(logs.some((l) => l.startsWith('night demo#1@ccccccc deferred: ') && l.endsWith(`(${n} of 3)`)), `${n}: ${logs.join('\n')}`);
    assert.equal(calls.filter((c) => c === 'prep demo#1@ccccccc').length, 4);
    const entries = (await readLedger()).filter((e) => e.id === JOB.id);
    assert.deepEqual(entries.map((e) => e.status), ['error']);
    assert.match(entries[0].reason, /fetch failed/);
    assert.ok(logs.includes('report'));
    assert.equal(logs.at(-1), 'night shift ended');
  });

  it('a resumed job that errors is deferred to the next watch, not rerun at once', async () => {
    // As if killed while waiting on the upgrade's CI.
    const first = stubOps({ ci: () => green([777]), fix: () => ({ status: 'gave-up' }) });
    let snapshot = null;
    first.ops.waitForCi = async (job, sha, { runIds, onRunIds }) => {
      if (!job.base && runIds.length === 0) {
        await onRunIds([777]);
        snapshot = await readJson(checkpointPath());
      }
      return green([777]);
    };
    await night(first.ops);
    await writeJsonAtomic(checkpointPath(), snapshot);
    await fs.rm(ledgerPath(), { force: true });
    await fs.rm(nightPath(), { force: true });

    let resumedWaits = 0;
    const { ops, calls } = stubOps({ ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    const wait = ops.waitForCi;
    ops.waitForCi = async (job, sha, o) => {
      if (!job.base && ++resumedWaits === 1) throw new TypeError('fetch failed');
      return wait(job, sha, o);
    };
    const { code, logs } = await watched(ops);
    assert.equal(code, 0);
    assert.ok(logs.some((l) => l.startsWith('night demo#1@ccccccc deferred: ') && l.endsWith('(1 of 3)')), logs.join('\n'));
    assert.equal(calls.filter((c) => c === 'prep demo#1@ccccccc').length, 1, 'only once, at the next watch');
    assert.equal((await readLedger()).find((e) => e.id === JOB.id)?.status, 'passed');
  });

  // ---- the Reviewer: a second, read-only Tirion session between CI and the gate
  const REASON = 'src/index.js: the catch swallows the ESM error, so the failure is hidden';
  const approved = { status: 'approved', reasons: [], summary: 'Loads chai with a dynamic import.', costUsd: 0.1 };
  const rejected = { status: 'rejected', reasons: [REASON], summary: 'Hides the failure.', costUsd: 0.1 };
  // The upgrade is red until the Fixer pushes; the n-th push is n repeated.
  function reviewedNight(reviewOf, extra = {}) {
    let pushes = 0;
    const prompts = [];
    const stub = stubOps({
      ci: (job, sha) => (job.base || sha !== 'd'.repeat(40) ? green() : red('TypeError: x')),
      fix: async (job) => {
        const state = await readJson(upgradeStatePath('demo', 1), {});
        prompts.push(buildTask({ job, ci: state.ci, attempt: (state.fixAttempts ?? 0) + 1, originalCi: state.originalCi ?? state.ci }));
        pushes += 1;
        return counted(job, { status: 'pushed', sha: `${pushes}`.repeat(40) });
      },
      review: (job, state) => reviewOf(state, stub.calls.filter((c) => c.startsWith('review')).length),
      ...extra,
    });
    return { ...stub, prompts };
  }

  it('review: approved goes on to the gate; saved in state, logged, no MAX_FIXES budget used, cost added', async () => {
    const { ops, calls } = reviewedNight(() => approved);
    const { code, logs } = await night(ops);
    assert.equal(code, 0);
    assert.deepEqual(calls.slice(-4), ['fix upgrade', 'wait upgrade 111 []', 'review upgrade 111', 'gate upgrade']);
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'passed');
    const state = await readJson(upgradeStatePath('demo', 1));
    assert.deepEqual({ ...state.review, at: 'x' }, { sha: '1'.repeat(40), status: 'approved', reasons: [], summary: 'Loads chai with a dynamic import.', costUsd: 0.1, at: 'x' });
    assert.equal(state.totalCostUsd, 0.1);
    assert.equal((await readJson(nightPath())).fixesUsed, 1, 'only the Fixer used the budget');
    assert.ok(logs.includes('reviewer demo#1: reviewing 1111111'), logs.join('\n'));
    assert.ok(logs.includes('reviewer demo#1: approved: Loads chai with a dynamic import.'));
  });

  it('review: rejected, a new fix, then approved ends as passed; the second Fixer prompt has the reasons; the report says so', async () => {
    const { ops, calls, prompts } = reviewedNight((state, n) => (n === 1 ? rejected : approved));
    const reporter = async (args) => report({ ...args, generate: null, repoNames: ['demo'], learned: { fixes: [], lessons: [] } });
    const { code, logs } = await night(ops, { reporter });
    assert.equal(code, 0);
    assert.deepEqual(calls.slice(-7), ['fix upgrade', 'wait upgrade 111 []', 'review upgrade 111', 'fix upgrade', 'wait upgrade 222 []', 'review upgrade 222', 'gate upgrade']);
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'passed');
    assert.ok(prompts[1].includes(`A reviewer rejected the previous attempt:\n- ${REASON}`), prompts[1]);
    assert.ok(!prompts[0].includes('A reviewer rejected'));
    assert.ok(logs.includes(`reviewer demo#1: rejected: ${REASON}`), logs.join('\n'));
    const state = await readJson(upgradeStatePath('demo', 1));
    assert.deepEqual(state.reviews.map((r) => r.status), ['rejected', 'approved']);
    assert.equal(state.totalCostUsd, 0.2);
    const text = await fs.readFile(path.join(dir, 'runs', localDate(), 'morning-report.md'), 'utf8');
    assert.match(text, /Reviewer \(a second Tirion session\): 1 approved, 1 rejected, 0 skipped\./);
    assert.match(text, /demo #1: rejected, then fixed and approved/);
  });

  it('review: rejected on the last attempt ends as needs-human, and the gate never marks it ready', async () => {
    const { ops, calls } = reviewedNight(() => rejected);
    const { code } = await night(ops, { maxAttempts: 2 });
    assert.equal(code, 0);
    assert.ok(!calls.includes('gate upgrade'), calls.join(' | '));
    assert.equal(calls.filter((c) => c === 'fix upgrade').length, 2);
    const entry = (await readLedger()).find((e) => e.id === JOB.id);
    assert.equal(entry.status, 'needs-human');
    assert.equal(entry.reason, `a reviewer rejected the fix: ${REASON}`);
  });

  it('review: rejected with no MAX_FIXES budget left ends as needs-human', async () => {
    const { ops, calls } = reviewedNight(() => rejected);
    await night(ops, { maxFixes: 1 });
    assert.equal(calls.filter((c) => c === 'fix upgrade').length, 1);
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'needs-human');
  });

  it('review: skipped (refused, timeout, exit 75, bad json), a thrown error or a malformed result still reach the gate', async () => {
    const cases = [
      [() => ({ status: 'skipped', reasons: ['Tirion was refused a permission: permission: grep, denied under fail-on-ask'], costUsd: 0.05 }), /^reviewer demo#1: skipped \(Tirion was refused a permission: permission: grep/],
      [() => ({ status: 'skipped', reasons: ['Tirion ran out of time'] }), /skipped \(Tirion ran out of time\), going on to the gate$/],
      [() => ({ status: 'skipped', reasons: ['Tirion unavailable: tirion exited 75 (provider unavailable)'] }), /skipped \(Tirion unavailable: tirion exited 75/],
      [() => ({ status: 'skipped', reasons: ['no valid verdict json block in the reply'] }), /skipped \(no valid verdict json block/],
      [() => { throw new Error('boom'); }, /skipped \(the Reviewer failed: boom\), going on to the gate$/],
      [() => ({ status: 'rejected', reasons: [] }), /skipped \(a reject without reasons\)/],
      [() => undefined, /skipped \(no reason given\)/],
    ];
    for (const [reviewOf, line] of cases) {
      await fs.rm(path.join(dir, 'state'), { recursive: true, force: true });
      await fs.rm(path.join(dir, 'runs'), { recursive: true, force: true });
      const { ops, calls } = reviewedNight(reviewOf);
      const { code, logs } = await night(ops);
      assert.equal(code, 0);
      assert.deepEqual(calls.slice(-2), ['review upgrade 111', 'gate upgrade'], String(line));
      assert.ok(logs.some((l) => line.test(l)), `${line}\n${logs.join('\n')}`);
      assert.equal((await readJson(upgradeStatePath('demo', 1))).review.status, 'skipped');
    }
  });

  it('review: a base and an upgrade that passed without a pushed fix never call the Reviewer', async () => {
    const { ops, calls } = stubOps({ ci: () => green(), fix: () => assert.fail('no fix'), review: () => assert.fail('the Reviewer must not run') });
    const { code } = await night(ops);
    assert.equal(code, 0);
    assert.ok(calls.includes('gate upgrade'), calls.join(' | '));
    assert.ok(!calls.some((c) => c.startsWith('review')), calls.join(' | '));
    assert.equal((await readLedger()).find((e) => e.id.includes('#base@')).status, 'healthy');
  });

  // ---- base repairs are reviewed too: the base is red until the Fixer pushes; the n-th push is e, f, ...
  const BASE_ID = () => `demo#base@${localDate()}`;
  function baseReviewedNight(reviewOf) {
    let pushes = 0;
    const stub = stubOps({
      ci: (job, sha) => (job.base && sha === 'b'.repeat(40) ? red('TypeError: boom\n##[error]Process completed with exit code 1.') : green()),
      fix: async (job) => {
        assert.ok(job.base, 'only the base is red');
        pushes += 1;
        const sha = 'ef'[pushes - 1].repeat(40);
        const file = baseStatePath('demo');
        const state = await readJson(file, {});
        const n = (state.fixAttempts ?? 0) + 1;
        await writeJsonAtomic(file, { ...state, fixAttempts: n, attempts: [...(state.attempts ?? []), { attempt: n, status: 'pushed', sha, costUsd: 0.2 }] });
        return { status: 'pushed', sha };
      },
      review: (job, state) => reviewOf(job, state, stub.calls.filter((c) => c.startsWith('review')).length),
    });
    return stub;
  }

  it('review: an approved base repair goes on to the gate; the review is saved in the base state', async () => {
    const { ops, calls } = baseReviewedNight(() => approved);
    const { code, logs } = await night(ops);
    assert.equal(code, 0);
    const at = calls.indexOf('fix base');
    assert.deepEqual(calls.slice(at, at + 4), ['fix base', 'wait base eee []', 'review base eee', 'gate base']);
    assert.ok(calls.includes('gate upgrade'), 'its upgrades run');
    const state = await readJson(baseStatePath('demo'));
    assert.deepEqual([state.review.status, state.review.sha], ['approved', 'e'.repeat(40)]);
    assert.ok(logs.includes('reviewer demo#base: reviewing eeeeeee'), logs.join('\n'));
    assert.ok(logs.includes('reviewer demo#base: approved: Loads chai with a dynamic import.'));
    assert.equal((await readLedger()).find((e) => e.id === BASE_ID()).status, 'passed');
  });

  it('review: a rejected base repair goes back to the Fixer, and on the last attempt ends as needs-human', async () => {
    const again = baseReviewedNight((job, state, n) => (n === 1 ? rejected : approved));
    await night(again.ops);
    const at = again.calls.indexOf('fix base');
    assert.deepEqual(again.calls.slice(at, at + 7), ['fix base', 'wait base eee []', 'review base eee', 'fix base', 'wait base fff []', 'review base fff', 'gate base']);
    assert.deepEqual((await readJson(baseStatePath('demo'))).reviews.map((r) => r.status), ['rejected', 'approved']);

    await fs.rm(path.join(dir, 'state'), { recursive: true, force: true });
    await fs.rm(path.join(dir, 'runs'), { recursive: true, force: true });
    const last = baseReviewedNight(() => rejected);
    await night(last.ops, { maxAttempts: 1 });
    assert.ok(!last.calls.includes('gate base'), 'the gate never marks it ready');
    const entry = (await readLedger()).find((e) => e.id === BASE_ID());
    assert.deepEqual([entry.status, entry.reason], ['needs-human', `a reviewer rejected the fix: ${REASON}`]);
  });

  it('review: a skipped base review still reaches the gate', async () => {
    const { ops, calls } = baseReviewedNight(() => ({ status: 'skipped', reasons: ['Tirion ran out of time'] }));
    const { logs } = await night(ops);
    const at = calls.indexOf('review base eee');
    assert.deepEqual(calls.slice(at, at + 2), ['review base eee', 'gate base']);
    assert.ok(logs.some((l) => /^reviewer demo#base: skipped \(Tirion ran out of time\), going on to the gate$/.test(l)), logs.join('\n'));
  });

  it('review: a kill during a base review resumes at the review, reviews it once, and ledgers the base once', async () => {
    let snapshot = null;
    let stateBefore = null;
    const { ops, calls } = baseReviewedNight(() => approved);
    const review = ops.review;
    ops.review = async (job, state) => {
      snapshot ??= await readJson(checkpointPath());
      stateBefore ??= await readJson(baseStatePath('demo'));
      return review(job, state);
    };
    await night(ops);
    assert.deepEqual(snapshot.checkpoint.nextNodeIds, ['review']);
    assert.equal(snapshot.jobId, BASE_ID());
    // As if killed inside the review: nothing of it was saved, the checkpoint says review.
    assert.equal(stateBefore.review, undefined);
    await writeJsonAtomic(baseStatePath('demo'), stateBefore);
    await writeJsonAtomic(checkpointPath(), snapshot);
    await fs.rm(ledgerPath(), { force: true });
    await fs.rm(nightPath(), { force: true });
    const reviewsBefore = calls.filter((c) => c.startsWith('review')).length;
    const fixesBefore = calls.filter((c) => c === 'fix base').length;

    const { code, logs } = await night(ops);
    assert.equal(code, 0);
    assert.ok(logs.includes(`night picked up again from step 6 of 7 (${BASE_ID()}): review`), logs.join('\n'));
    assert.equal(calls.filter((c) => c.startsWith('review')).length - reviewsBefore, 1, 'the unfinished review runs once');
    assert.equal(calls.filter((c) => c === 'fix base').length, fixesBefore, 'no second Fixer run');
    const entries = (await readLedger()).filter((e) => e.id === BASE_ID());
    assert.deepEqual(entries.map((e) => e.status), ['passed']);
  });

  it('review: a kill right after the review is saved does not review again on resume', async () => {
    let snapshot = null;
    const { ops, calls } = reviewedNight(() => approved);
    const review = ops.review;
    ops.review = async (job, state) => {
      snapshot ??= await readJson(checkpointPath());
      return review(job, state);
    };
    await night(ops);
    assert.deepEqual(snapshot.checkpoint.nextNodeIds, ['review']);
    // As if killed there: the review is saved in state, the checkpoint still says review.
    await writeJsonAtomic(checkpointPath(), snapshot);
    await fs.rm(ledgerPath(), { force: true });
    await fs.rm(nightPath(), { force: true });

    const { code, logs } = await night(ops);
    assert.equal(code, 0);
    assert.ok(logs.includes('night picked up again from step 6 of 7 (demo#1@ccccccc): review'), logs.join('\n'));
    assert.equal(calls.filter((c) => c.startsWith('review')).length, 1, 'reviewed once');
    assert.ok(logs.includes('reviewer demo#1: 1111111 already reviewed (approved), not reviewing again'));
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'passed');
  });

  it('an old checkpoint from a workflow without the review step starts the job again instead of crashing', async () => {
    let snapshot = null;
    const { ops, calls } = stubOps({ ci: () => green([777]), fix: () => ({ status: 'gave-up' }) });
    ops.waitForCi = async (job, sha, { runIds, onRunIds }) => {
      if (!job.base && runIds.length === 0) {
        await onRunIds([777]);
        snapshot ??= await readJson(checkpointPath());
      }
      return green([777]);
    };
    await night(ops);
    await writeJsonAtomic(checkpointPath(), { ...snapshot, checkpoint: { ...snapshot.checkpoint, graphFingerprint: 'an-older-graph' } });
    await fs.rm(ledgerPath(), { force: true });
    await fs.rm(nightPath(), { force: true });

    const { code, logs } = await night(ops);
    assert.equal(code, 0);
    assert.ok(logs.some((l) => l.startsWith('night the checkpoint of demo#1@ccccccc is from an older workflow')), logs.join('\n'));
    assert.equal(calls.filter((c) => c === 'prep demo#1@ccccccc').length, 2, 'the job started again');
    assert.equal((await readLedger()).find((e) => e.id === JOB.id).status, 'passed');
    assert.ok(!existsSync(checkpointPath()));
  });

  // ---- SonarQube waiting gates: short in the workflow, re-checked later
  const lastEntry = async (id) => (await readLedger()).filter((e) => e.id === id).at(-1);

  it('a gate stuck on SonarQube does not delay the next job; a later re-check (cheap check first, no polling) passes it', async () => {
    let ready = false;
    const { ops, calls } = stubOps({
      queue: [JOB, JOB2],
      ci: () => green(),
      fix: () => ({ status: 'gave-up' }),
      gate: (job, opts) => (job.upstreamPr === 1 && !opts.recheck ? { status: 'waiting', reasons: ['SonarQube has not analysed the head of PR 1'], issues: [] } : undefined),
      sonarReady: () => {
        const analysed = ready;
        ready = true;
        return { analysed };
      },
    });
    const { code, logs } = await watched(ops, 45);
    assert.equal(code, 0);
    const firstGate = calls.indexOf('gate upgrade');
    assert.deepEqual(calls.slice(firstGate, firstGate + 3), ['gate upgrade', 'sonar upgrade', 'prep demo#2@eeeeeee'], 'the next job starts right away');
    assert.equal(calls.filter((c) => c === 'sonar upgrade').length, 2, 'after job 1, not after job 2 (5 min throttle), then at the watch');
    assert.equal(calls.filter((c) => c === 'recheck upgrade').length, 1, 'the full gate only once the head is analysed');
    assert.ok(logs.includes('night re-checked 1 waiting gate: 1 not analysed yet'), logs.join('\n'));
    assert.ok(logs.includes('night re-checked 1 waiting gate: demo#1@ccccccc passed'));
    assert.equal((await lastEntry(JOB.id)).status, 'passed');
    assert.equal((await lastEntry(JOB2.id)).status, 'passed');
  });

  const ISSUE = { rule: 'S1128', message: 'Remove this unused import', file: 'src/a.js', line: 1 };
  // The upgrade is red until the Fixer pushes; the workflow's first gate waits, a re-check finds the gate failed.
  function sonarFailNight({ onFix, onWait } = {}) {
    let workflowGates = 0;
    let pushes = 0;
    const prompts = [];
    const stub = stubOps({
      ci: (job, sha) => (job.base || sha !== 'd'.repeat(40) ? green() : red('TypeError: x')),
      fix: async (job) => {
        await onFix?.(pushes);
        const state = await readJson(upgradeStatePath('demo', 1), {});
        prompts.push(buildTask({ job, ci: state.ci, attempt: (state.fixAttempts ?? 0) + 1, originalCi: state.originalCi ?? state.ci }));
        pushes += 1;
        return counted(job, { status: 'pushed', sha: `${pushes}`.repeat(40) });
      },
      gate: (job, opts) => {
        if (job.base) return undefined;
        if (opts.recheck) return { status: 'gate-failed', reasons: ['new_coverage is 50'], issues: [ISSUE] };
        workflowGates += 1;
        return workflowGates === 1 ? { status: 'waiting', reasons: ['not analysed yet'], issues: [] } : undefined;
      },
      sonarReady: () => ({ analysed: true }),
    });
    const wait = stub.ops.waitForCi;
    stub.ops.waitForCi = async (job, sha, o) => {
      await onWait?.(job, sha);
      return wait(job, sha, o);
    };
    return { ...stub, prompts };
  }

  it('a waiting gate that a re-check finds failed goes back to the Fixer with the SonarQube issues', async () => {
    const { ops, calls, prompts } = sonarFailNight();
    const { code, logs } = await watched(ops, 45);
    assert.equal(code, 0);
    const at = calls.indexOf('recheck upgrade');
    // The re-check right after the job (no watch needed) sends it back to the Fixer.
    assert.deepEqual(calls.slice(at - 1, at + 4), ['sonar upgrade', 'recheck upgrade', 'fix upgrade', 'wait upgrade 222 []', 'gate upgrade']);
    assert.ok(prompts[1].includes('SonarQube rejected it:\n- src/a.js:1 Remove this unused import (S1128)'), prompts[1]);
    assert.ok(logs.includes('night re-checked 1 waiting gate: demo#1@ccccccc gate-failed, back to the Fixer'), logs.join('\n'));
    assert.equal((await lastEntry(JOB.id)).status, 'passed');
    assert.equal((await readJson(nightPath())).fixesUsed, 2, 'the re-fix used MAX_FIXES like any attempt');
    assert.ok(!('refixPending' in (await readJson(upgradeStatePath('demo', 1)))));
  });

  it('a waiting job that passed CI without a fix and fails a re-check reaches the Fixer on attempt 1 with the SonarQube issues, not "CI fails"', async () => {
    let workflowGates = 0;
    const prompts = [];
    const { ops, calls } = stubOps({
      ci: () => green(),
      fix: async (job) => {
        const state = await readJson(upgradeStatePath('demo', 1), {});
        const attempt = (state.fixAttempts ?? 0) + 1;
        prompts.push({ attempt, task: buildTask({ job, ci: state.ci, attempt, originalCi: state.originalCi ?? state.ci }) });
        return counted(job, { status: 'pushed', sha: '1'.repeat(40) });
      },
      gate: (job, opts) => {
        if (job.base) return undefined;
        if (opts.recheck) return { status: 'gate-failed', reasons: ['1 unresolved SonarQube issue'], issues: [ISSUE] };
        workflowGates += 1;
        return workflowGates === 1 ? { status: 'waiting', reasons: ['not analysed yet'], issues: [] } : undefined;
      },
      sonarReady: () => ({ analysed: true }),
    });
    const { code } = await watched(ops, 45);
    assert.equal(code, 0);
    assert.equal(calls.filter((c) => c === 'fix upgrade').length, 1);
    assert.equal(prompts[0].attempt, 1);
    assert.match(prompts[0].task, /^This repo's CI passes after upgrading chai, but SonarQube rejected the upgrade\./);
    assert.ok(prompts[0].task.includes('What SonarQube found:\n- src/a.js:1 Remove this unused import (S1128)'), prompts[0].task);
    assert.doesNotMatch(prompts[0].task, /CI fails|failing CI log/);
    assert.equal((await lastEntry(JOB.id)).status, 'passed');
  });

  it('a failed re-check out of attempts gives up instead of calling the Fixer', async () => {
    const { ops, calls } = sonarFailNight();
    await watched(ops, 45, { maxAttempts: 1 });
    assert.equal(calls.filter((c) => c === 'fix upgrade').length, 1);
    const entry = await lastEntry(JOB.id);
    assert.equal(entry.status, 'gave-up');
    assert.match(entry.reason, /after 1 Tirion attempt: the SonarQube quality gate failed/);
  });

  // Put back what a kill left: the checkpoint (or none), the ledger, the job state; night.json is gone.
  async function asIfKilled(snap) {
    if (snap.checkpoint) await writeJsonAtomic(checkpointPath(), snap.checkpoint);
    else await fs.rm(checkpointPath(), { force: true });
    await fs.writeFile(ledgerPath(), snap.ledger);
    await writeJsonAtomic(upgradeStatePath('demo', 1), snap.state);
    await fs.rm(nightPath(), { force: true });
  }
  const snapshot = async (withCheckpoint) => ({
    checkpoint: withCheckpoint ? await readJson(checkpointPath()) : null,
    ledger: await fs.readFile(ledgerPath(), 'utf8'),
    state: await readJson(upgradeStatePath('demo', 1)),
  });
  const passingOps = () =>
    stubOps({
      ci: () => green(),
      fix: (job) => counted(job, { status: 'pushed', sha: '3'.repeat(40) }),
      gate: (job, opts) => (opts.recheck ? assert.fail('SonarQube is not asked again') : undefined),
      sonarReady: () => assert.fail('SonarQube is not asked again'),
    });

  it('kill during the re-fix after the Fixer pushed: the resume neither re-checks nor runs the Fixer again', async () => {
    let snap = null;
    const first = sonarFailNight({ onWait: async (job, sha) => (sha === '2'.repeat(40) && !snap ? (snap = await snapshot(true)) : null) });
    await watched(first.ops, 45);
    assert.deepEqual(snap.checkpoint.checkpoint.nextNodeIds, ['recheck_ci']);
    await asIfKilled(snap);

    const { ops, calls } = passingOps();
    const { code, logs } = await watched(ops, 45);
    assert.equal(code, 0);
    assert.ok(logs.includes('night picked up again from step 5 of 7 (demo#1@ccccccc): recheck_ci'), logs.join('\n'));
    assert.ok(!calls.includes('fix upgrade') && !calls.some((c) => c.startsWith('sonar') || c.startsWith('recheck')), calls.join(' | '));
    assert.equal((await lastEntry(JOB.id)).status, 'passed');
    assert.ok(!('refixPending' in (await readJson(upgradeStatePath('demo', 1)))));
  });

  it('kill right after a re-check decided on a re-fix: the restart re-fixes without asking SonarQube again', async () => {
    let snap = null;
    const first = sonarFailNight({ onFix: async (pushes) => (pushes === 1 && !snap ? (snap = await snapshot(false)) : null) });
    await watched(first.ops, 45);
    assert.ok(snap.state.refixPending);
    await asIfKilled(snap);

    const { ops, calls } = passingOps();
    const { code, logs } = await watched(ops, 45);
    assert.equal(code, 0);
    assert.equal(calls.filter((c) => c === 'fix upgrade').length, 1, calls.join(' | '));
    assert.ok(logs.includes('night re-checked 1 waiting gate: demo#1@ccccccc gate-failed, back to the Fixer'), logs.join('\n'));
    assert.equal((await lastEntry(JOB.id)).status, 'passed');
  });

  it('the last re-check before the report ledgers a result but starts no Fixer', async () => {
    const { ops, calls } = sonarFailNight();
    // Not analysed at the re-check after the job; analysed by the last one.
    let asked = 0;
    ops.sonarReady = async () => ({ analysed: ++asked > 1 });
    const { logs } = await night(ops);
    assert.equal(calls.filter((c) => c === 'fix upgrade').length, 1);
    assert.equal((await lastEntry(JOB.id)).status, 'gate-failed');
    assert.ok(logs.indexOf('report') > logs.findIndex((l) => l.startsWith('night re-checked')), logs.join('\n'));
  });

  // ---- bases whose health-check commit starts no CI
  const noCi = () => ({ conclusion: 'no-ci', failedJobs: [], logExcerpt: '', runIds: [] });

  it('a no-ci base is unknown: its upgrades build on the default branch and their own CI decides', async () => {
    const { ops, calls } = stubOps({ ci: (job) => (job.base ? noCi() : green()), fix: () => ({ status: 'gave-up' }) });
    const { code, logs } = await night(ops);
    assert.equal(code, 0);
    assert.ok(logs.includes('night demo: base CI unknown (the health-check commit started no CI), upgrades build on master; their own CI decides'), logs.join('\n'));
    assert.ok(calls.includes('scout') && calls.includes('gate upgrade'));
    const base = await readJson(baseStatePath('demo'));
    assert.deepEqual([base.baseUnknown, base.baseRef, base.healthy], [true, 'master', false]);
    assert.equal((await lastEntry(JOB.id)).status, 'passed');
  });

  it('a no-ci base whose first upgrade is also no-ci skips the rest of that repo', async () => {
    const { ops, calls } = stubOps({ queue: [JOB, JOB2], ci: () => noCi(), fix: () => ({ status: 'gave-up' }) });
    const { code, logs } = await night(ops);
    assert.equal(code, 0);
    assert.ok(calls.includes('prep demo#1@ccccccc') && !calls.includes('prep demo#2@eeeeeee'), calls.join(' | '));
    assert.equal((await lastEntry(JOB.id)).status, 'no-ci');
    assert.equal(await lastEntry(JOB2.id), undefined);
    assert.ok(logs.includes('night demo: the base and its first upgrade (demo#1@ccccccc) both started no CI, skipping the rest of demo this shift'), logs.join('\n'));
  });

  // ---- round-robin
  const OTHER = { ...TARGET, name: 'other', fork: 'me/other', sonarProjectKey: 'me_other' };
  const job = (repo, n) => ({ ...JOB, id: `${repo}#${n}@aaaaaaa`, repo, upstreamPr: n });

  it('roundRobin: first of each repo, then second of each, repos in targets order, order kept within a repo', () => {
    const queue = [job('other', 1), job('demo', 1), job('demo', 2), job('other', 2), job('demo', 3)];
    assert.deepEqual(roundRobin(queue, ['demo', 'other']).map((j) => j.id), ['demo#1@aaaaaaa', 'other#1@aaaaaaa', 'demo#2@aaaaaaa', 'other#2@aaaaaaa', 'demo#3@aaaaaaa']);
    assert.deepEqual(roundRobin([job('x', 1), job('demo', 1)], ['demo']).map((j) => j.repo), ['demo', 'x'], 'unknown repos go last');
  });

  it('the night runs the queue round-robin, and in the same order after a restart', async () => {
    const queue = [job('other', 1), job('demo', 1), job('demo', 2), job('other', 2), job('demo', 3)];
    const preps = (calls) => calls.filter((c) => c.startsWith('prep') && !c.includes('#base')).map((c) => c.slice(5));
    const first = stubOps({ queue, ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    await night(first.ops, { targets: [TARGET, OTHER] });
    assert.deepEqual(preps(first.calls), ['demo#1@aaaaaaa', 'other#1@aaaaaaa', 'demo#2@aaaaaaa', 'other#2@aaaaaaa', 'demo#3@aaaaaaa']);

    // As if killed after the second job: the ledger keeps the bases and the first two jobs.
    const lines = (await fs.readFile(ledgerPath(), 'utf8')).trim().split('\n');
    await fs.writeFile(ledgerPath(), `${lines.slice(0, 4).join('\n')}\n`);
    await fs.rm(nightPath(), { force: true });
    // The Scout re-writes each repo's jobs, so other's jobs now come last in queue.json.
    const rescouted = [job('demo', 1), job('demo', 2), job('demo', 3), job('other', 1), job('other', 2)];
    const second = stubOps({ queue: rescouted, ci: () => green(), fix: () => ({ status: 'gave-up' }) });
    await night(second.ops, { targets: [TARGET, OTHER] });
    assert.deepEqual(preps(second.calls), ['demo#2@aaaaaaa', 'other#2@aaaaaaa', 'demo#3@aaaaaaa']);
  });

  // ---- releasing a queued SonarQube analysis from a re-check
  function stuckNight() {
    const stub = stubOps({
      queue: [JOB, JOB2],
      ci: () => green(),
      fix: () => ({ status: 'gave-up' }),
      gate: (job, opts) => (job.upstreamPr === 1 && !opts.recheck ? { status: 'waiting', reasons: ['SonarQube has not analysed the head of PR 1'], issues: [] } : undefined),
      sonarReady: () => ({ analysed: false }),
    });
    // Like the real trigger: once per head sha, saved in the job state, no sleeping.
    stub.ops.triggerSonar = async (job, state) => {
      stub.calls.push(`trigger ${job.id}`);
      const file = upgradeStatePath(job.repo, job.upstreamPr);
      await writeJsonAtomic(file, { ...(await readJson(file, {})), sonarTrigger: { sha: state.headSha, pr: 1 } });
      return true;
    };
    stub.ops.reopenPending = async (job) => {
      stub.calls.push(`reopen ${job.id}`);
      return true;
    };
    return stub;
  }

  it('a re-check closes and reopens a still-unanalysed PR once per head sha, and the next job still starts at once', async () => {
    const { ops, calls } = stuckNight();
    const { code, logs } = await watched(ops, 45);
    assert.equal(code, 0);
    const at = calls.indexOf('gate upgrade');
    assert.deepEqual(calls.slice(at, at + 5), ['gate upgrade', 'reopen demo#1@ccccccc', 'sonar upgrade', 'trigger demo#1@ccccccc', 'prep demo#2@eeeeeee']);
    assert.equal(calls.filter((c) => c.startsWith('trigger')).length, 1, 'not again at the watch or the last re-check: same head sha');
    assert.equal(calls.filter((c) => c === 'sonar upgrade').length, 3, 'after job 1, at the watch, before the report');
    assert.ok(logs.includes('night re-checked 1 waiting gate: demo#1@ccccccc PR closed and reopened to trigger SonarQube; 1 not analysed yet'), logs.join('\n'));
    assert.equal((await lastEntry(JOB.id)).status, 'waiting');
    assert.equal(calls.filter((c) => c.startsWith('wait upgrade')).length, 2, 'one CI wait per job: the reopen does not make the night wait for CI again');
  });

  it('the next start reopens PRs a kill left closed before anything else; a PR still closed is skipped by the re-check', async () => {
    const first = stuckNight();
    await night(first.ops);
    assert.equal((await lastEntry(JOB.id)).status, 'waiting');

    const { ops, calls } = stuckNight();
    // The reopen keeps failing (GitHub down): the start tries, and so does every re-check.
    ops.reopenPending = async (job) => {
      calls.push(`reopen ${job.id}`);
      return false;
    };
    await fs.rm(nightPath(), { force: true });
    const { logs } = await night(ops);
    assert.equal(calls[0], 'reopen demo#1@ccccccc', 'before the fork sync and the base check');
    assert.equal(calls.filter((c) => c === 'reopen demo#1@ccccccc').length, 2, 'at the start and at the last re-check');
    assert.ok(logs.includes('night re-checked 1 waiting gate: demo#1@ccccccc PR still closed, reopen retried next time'), logs.join('\n'));
    assert.ok(!calls.some((c) => c.startsWith('sonar') || c.startsWith('trigger')), 'nothing else happens to a closed PR');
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
    assert.match(nightLog, /^00:10  night +picked up again from step 2 of 7 \(demo#1@ccccccc\): wait_ci$/m);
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
    assert.deepEqual(workflow.nodes.map((n) => n.id), ['input', 'prep', 'wait_ci', 'triage', 'rerun', 'fix', 'recheck_ci', 'review', 'gate', 'out']);
    assert.ok(workflow.edges.some((e) => e.loop && e.source === 'gate' && e.target === 'fix'));
    assert.ok(workflow.edges.some((e) => e.loop && e.source === 'review' && e.target === 'fix'));
    assert.ok(!workflow.edges.some((e) => e.target === 'gate' && e.source !== 'review'), 'everything reaches the gate through review');
    assert.deepEqual(progressOf({ nextNodeIds: ['wait_ci'] }), { step: 2, total: 7, node: 'wait_ci' });
    assert.deepEqual(progressOf({ nextNodeIds: ['rerun'] }), { step: 2, total: 7, node: 'rerun' });
    assert.deepEqual(progressOf({ nextNodeIds: ['review'] }), { step: 6, total: 7, node: 'review' });
    assert.deepEqual(progressOf({ nextNodeIds: ['gate'] }), { step: 7, total: 7, node: 'gate' });
  });
});
