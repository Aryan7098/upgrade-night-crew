import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEMO_TARGET, ciEnv, stepDelayMs } from '../src/demo.mjs';
import { createGit } from '../src/git.mjs';
import { localDate } from '../src/log.mjs';
import { checkpointPath, readJson } from '../src/state.mjs';

const demoScript = fileURLToPath(new URL('../src/demo.mjs', import.meta.url));
const fakeTirion = fileURLToPath(new URL('./fixtures/fake-tirion.mjs', import.meta.url));
const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const git = createGit({ token: '' });

let dir;
let stateDir;
let runsDir;
let childEnv;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-demo-'));
  stateDir = path.join(dir, 'state-demo');
  runsDir = path.join(dir, 'runs');
  process.env.NIGHT_SHIFT_STATE_DIR = stateDir;
  childEnv = {
    ...process.env,
    NIGHT_SHIFT_STATE_DIR: stateDir,
    NIGHT_SHIFT_RUNS_DIR: runsDir,
    DEMO_STEP_DELAY_MS: '400',
    TIRION_BIN: process.execPath,
    TIRION_ARGS: JSON.stringify([fakeTirion, 'demo-fix']),
  };
  delete childEnv.NIGHT_SHIFT_QUIET;
});
afterEach(async () => {
  delete process.env.NIGHT_SHIFT_STATE_DIR;
  await fs.rm(dir, { recursive: true, force: true });
});

function spawnDemo({ killDuringCi }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [demoScript], { cwd: projectRoot, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let sawUpgradePrep = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    const onStdout = (chunk) => {
      const text = String(chunk);
      stdout += text;
      if (!killDuringCi) return;
      for (const line of text.split(/\r?\n/)) {
        if (line.includes('pushed night-shift/pr-1')) sawUpgradePrep = true;
        else if (sawUpgradePrep && line.includes('watching runs')) child.kill('SIGKILL');
      }
    };
    child.stdout.on('data', onStdout);
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

describe('demo: pull the plug', () => {
  it('a kill while waiting on demo CI resumes at wait_ci, repeats no finished work, and finishes with a morning report', async () => {
    const first = await spawnDemo({ killDuringCi: true });
    assert.notEqual(first.code, 0, `the child was killed: ${first.stderr}`);

    // The checkpoint points at the upgrade's CI wait, and the upgrade branch exists once.
    const saved = await readJson(checkpointPath());
    assert.match(saved.jobId, /^demo#1@[0-9a-f]{7}$/);
    assert.equal(saved.job.base, undefined);
    assert.deepEqual(saved.checkpoint.nextNodeIds, ['wait_ci']);

    const before = await fs.readFile(path.join(runsDir, localDate(), 'night.log'), 'utf8');
    assert.equal(before.split('\n').filter((l) => l.includes('pushed night-shift/pr-1')).length, 1);
    assert.ok(!before.includes('handing the upgrade to Tirion'), 'killed before Tirion ran');

    // Restart: the real night loop resumes from the checkpoint and finishes.
    const second = await spawnDemo({ killDuringCi: false });
    assert.equal(second.code, 0, `${second.stderr}\n${second.stdout}`);
    assert.match(second.stdout, /picked up again from step 2 of 7 \(demo#1@[0-9a-f]{7}\): wait_ci/);

    const log = await fs.readFile(path.join(runsDir, localDate(), 'night.log'), 'utf8');
    assert.equal(log.split('\n').filter((l) => l.includes('pushed night-shift/pr-1')).length, 1, 'prep did not run again');
    assert.equal(log.split('\n').filter((l) => l.includes('handing the upgrade to Tirion')).length, 1, 'Tirion ran once');
    assert.match(log, /ci\s+demo@[0-9a-f]{7}: 1 failed of 1 jobs \(node --test\)/);
    assert.match(log, /triage\s+demo#1@[0-9a-f]{7} code-break: SyntaxError: The requested module 'greet-lib' does not provide an export named 'greet'/);
    assert.match(log, /reviewer\s+demo#1: reviewing [0-9a-f]{7}/);
    assert.match(log, /reviewer\s+demo#1: approved: Uses sayHello/);
    assert.ok(log.indexOf('reviewer   demo#1: approved') < log.indexOf('gate       demo#1: SonarQube'), 'the Reviewer runs before the gate');
    assert.match(log, /gate\s+demo#1: SonarQube: skipped in demo mode/);
    assert.match(log, /gate\s+demo#1: passed, PR #2 is ready for review \(demo: local branch night-shift\/pr-1\)/);

    // Ledger: one base job and one upgrade job, no duplicates.
    const ledger = (await fs.readFile(path.join(stateDir, 'ledger.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      ledger.map((e) => e.status),
      ['healthy', 'passed'],
    );
    assert.match(ledger[0].id, /^demo#base@\d{4}-\d{2}-\d{2}$/);
    assert.match(ledger[1].id, /^demo#1@[0-9a-f]{7}$/);
    await assert.rejects(fs.access(checkpointPath()), 'checkpoint cleared');

    // The fix is one commit on the local night-shift/pr-1 branch.
    const repoDir = path.join(stateDir, 'demo', 'repo');
    const subject = (await git(['log', '-1', '--format=%s', 'origin/night-shift/pr-1'], { cwd: repoDir })).stdout.trim();
    assert.equal(subject, 'fix: make greet-lib 2.0.0 work (night-shift attempt 1)');
    const changed = (await git(['show', '--name-only', '--format=', 'origin/night-shift/pr-1'], { cwd: repoDir })).stdout.trim().split('\n');
    assert.deepEqual(changed, ['src/welcome.js']);
    const welcome = (await git(['show', 'origin/night-shift/pr-1:src/welcome.js'], { cwd: repoDir })).stdout;
    assert.match(welcome, /sayHello/);

    // The morning report lists the ready demo job and the memory hint.
    const report = await fs.readFile(path.join(runsDir, localDate(), 'morning-report.md'), 'utf8');
    assert.match(report, /demo: 1 red PR/);
    assert.match(report, /^1\. \*\*demo #1\*\* greet-lib 1\.0\.0 → 2\.0\.0: fixed by Tirion in 1 attempt/m);
    assert.match(report, /1 code break handed to Tirion: 1 fixed and proven on local tests \(SonarQube skipped in demo mode\)/);
    assert.match(report, /SonarQube skipped in demo mode; the Gatekeeper rejected 0 changes by diff policy/);
    assert.match(report, /Reviewer \(a second Tirion session\): 1 approved/);
    // Never a SonarQube pass in a demo report, in markdown or HTML.
    const html = await fs.readFile(path.join(runsDir, localDate(), 'morning-report.html'), 'utf8');
    for (const text of [report, html]) {
      assert.ok(!/SonarQube (quality )?gate|SonarQube sent|CI \+ SonarQube/.test(text), text);
      for (const line of text.split('\n').filter((l) => /sonar/i.test(l))) assert.match(line, /skipped in demo mode/, line);
    }
    assert.match(report, /Fix hint: greet-lib 1\.0\.0 → 2\.0\.0 in demo/);
    assert.ok((await fs.stat(path.join(runsDir, localDate(), 'morning-report.html'))).size > 0);
    // The demo writes a trace too: the killed run's spans, then the resumed job.
    const trace = (await fs.readFile(path.join(runsDir, localDate(), 'trace.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(trace.some((s) => s.name === 'step:prep' && /^demo#1@/.test(s.jobId)));
    assert.ok(trace.some((s) => s.name === 'job' && s.resumed === true && s.status === 'passed'), JSON.stringify(trace));

    // Running again after completion reports and does nothing twice.
    const third = await spawnDemo({ killDuringCi: false });
    assert.equal(third.code, 0, third.stderr);
    const logAfter = await fs.readFile(path.join(runsDir, localDate(), 'night.log'), 'utf8');
    assert.equal(logAfter.split('\n').filter((l) => l.includes('handing the upgrade to Tirion')).length, 1);
  });
});

describe('demo pieces', () => {
  it('stepDelayMs defaults to 3000, allows 0, ignores garbage', () => {
    assert.equal(stepDelayMs({}), 3000);
    assert.equal(stepDelayMs({ DEMO_STEP_DELAY_MS: '0' }), 0);
    assert.equal(stepDelayMs({ DEMO_STEP_DELAY_MS: '250' }), 250);
    assert.equal(stepDelayMs({ DEMO_STEP_DELAY_MS: 'soon' }), 3000);
    assert.equal(stepDelayMs({ DEMO_STEP_DELAY_MS: '-5' }), 3000);
  });

  it('demo CI strips the node --test context so a nested node --test really runs', () => {
    const clean = ciEnv({ PATH: 'x', NODE_TEST_CONTEXT: 'child-v8', NODE_TEST_WORKER_ID: '1' });
    assert.deepEqual(clean, { PATH: 'x' });
  });

  it('the demo target is local-only', () => {
    assert.equal(DEMO_TARGET.name, 'demo');
    assert.equal(DEMO_TARGET.sonarProjectKey, 'demo');
  });
});
