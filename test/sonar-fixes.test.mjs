// The SonarQube findings on PR 1: launch() never rejects, run() has an end,
// prepareDemoShift deletes only inside state-demo/, and check runs programs
// without `shell: true`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isReportOpening } from '../src/agents/reporter.mjs';
import { defaultExec, whichWindows } from '../src/check.mjs';
import { crewPath, waitOrAbort } from '../src/crew.mjs';
import { insideDemoState, prepareDemoShift, runDemoShift } from '../src/demo.mjs';
import { readJson, writeJsonAtomic } from '../src/state.mjs';
import { fakeDiscord, newCrew, started, useTempDirs } from './helpers/crew.mjs';

const TARGETS = [{ name: 'leasot', fork: 'me/leasot', defaultBranch: 'main' }];
const projectRoot = fileURLToPath(new URL('..', import.meta.url));

const tmp = useTempDirs('night-crew-sonar-');

describe('launch never rejects', () => {
  it('a failed state save when the shift ends is logged; no unhandled rejection; crew keeps listening', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const server = fakeDiscord();
      const { crew, logs, runs } = newCrew(server, { targets: TARGETS, quiet: true });
      await started(crew);
      server.say('start');
      await crew.tick();
      const finish = runs[0].finish;
      // crew.json can no longer be written: a folder sits where the file was.
      await fs.rm(crewPath());
      await fs.mkdir(path.join(crewPath(), 'blocked'), { recursive: true });
      finish(0);
      await crew.shiftDone(); // resolves, never rejects
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(unhandled, []);
      assert.ok(logs.some((l) => /saving crew\.json failed .*crew keeps listening/.test(l)), logs.join('\n'));
      assert.equal(crew.state.shift.status, 'ended', 'the state in memory still says ended');

      // Saving works again: crew is still listening and answers.
      await fs.rm(crewPath(), { recursive: true, force: true });
      server.say('help');
      await crew.tick();
      assert.ok(server.posted.some((p) => p.startsWith('Night crew commands:')), server.posted.join('\n'));
      assert.ok(server.posted.some((p) => isReportOpening(p)), 'the report still goes out');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a shift that throws at once is logged and crew goes on', async () => {
    const server = fakeDiscord();
    const { crew, logs } = newCrew(server, {
      targets: TARGETS,
      quiet: true,
      runShift: () => {
        throw new Error('boom');
      },
    });
    await crew.setup();
    await crew.tick();
    server.say('start');
    await crew.tick();
    await crew.shiftDone();
    assert.ok(logs.some((l) => l.includes('the shift failed: boom')));
    assert.equal((await readJson(crewPath())).shift.status, 'ended');
  });
});

describe('run() has an end', () => {
  it('stops when the signal aborts, also in the middle of the wait between polls', async () => {
    const server = fakeDiscord();
    const { crew } = newCrew(server, { targets: TARGETS, logger: () => {}, runShift: async () => {} });
    await crew.setup();
    const controller = new AbortController();
    const started = Date.now();
    const running = crew.run({ pollMs: 60_000, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await running;
    assert.ok(Date.now() - started < 5_000, 'the 60 s wait was cut short');
  });

  it('an already aborted signal makes no poll at all', async () => {
    let polls = 0;
    const { crew } = newCrew(null, {
      targets: TARGETS,
      fetch: async () => {
        polls += 1;
        throw new Error('no network');
      },
      logger: () => {},
    });
    const controller = new AbortController();
    controller.abort();
    await crew.run({ pollMs: 10, signal: controller.signal });
    assert.equal(polls, 0);
  });

  it('waitOrAbort resolves after the time, or at once on abort', async () => {
    const t = Date.now();
    await waitOrAbort(20);
    assert.ok(Date.now() - t >= 15);
    const c = new AbortController();
    const w = waitOrAbort(60_000, c.signal);
    c.abort();
    await w;
  });
});

describe('prepareDemoShift deletes only inside state-demo/', () => {
  it('only folders strictly inside state-demo/ are allowed', () => {
    assert.equal(insideDemoState(path.join(projectRoot, 'state-demo', 'crew'), path.join(projectRoot, 'state-demo')), true);
    for (const bad of ['state', 'state-demo', 'state-demo-other', path.join('state-demo', '..', 'state'), os.tmpdir(), path.join(tmp.dir, 'state-demo', 'crew')]) {
      assert.equal(insideDemoState(path.resolve(projectRoot, bad), path.join(projectRoot, 'state-demo')), false, bad);
    }
    // The real state/ folder of this project is refused (checked without calling the reset).
    assert.equal(insideDemoState(path.resolve('state')), false);
  });

  it('refuses a state/ folder and deletes nothing, whatever NIGHT_SHIFT_STATE_DIR says', async () => {
    const state = path.join(tmp.dir, 'state');
    await writeJsonAtomic(path.join(state, 'night.json'), { shiftId: 'old' });
    await writeJsonAtomic(path.join(state, 'ledger-copy.json'), { keep: true });
    await fs.mkdir(path.join(state, 'demo'), { recursive: true });
    process.env.NIGHT_SHIFT_STATE_DIR = state;
    await assert.rejects(prepareDemoShift('new'), /refusing to reset the demo in .*state/);
    await assert.rejects(runDemoShift({ shiftId: 'new' }), /refusing to reset the demo/);
    for (const name of ['night.json', 'ledger-copy.json', 'demo']) assert.ok(existsSync(path.join(state, name)), `${name} was deleted`);
  });

  it('a temp folder is reset only when passed explicitly', async () => {
    const state = path.join(tmp.dir, 'state');
    await writeJsonAtomic(path.join(state, 'night.json'), { shiftId: 'old' });
    await writeJsonAtomic(path.join(state, 'crew.json'), { lastMessageId: '9' });
    assert.equal(await prepareDemoShift('new', { dir: state }), true);
    assert.equal(existsSync(path.join(state, 'night.json')), false);
    assert.ok(existsSync(path.join(state, 'crew.json')));
  });
});

describe('check runs programs without a shell', () => {
  it('runs node, and a missing program is code -1', async () => {
    const res = await defaultExec(process.execPath, ['--version']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /^v\d+\./);
    assert.equal((await defaultExec('night-crew-no-such-program', ['--version'])).code, -1);
  });

  it('prints no DEP0190 (or any) warning', () => {
    const script = `import { defaultExec } from ${JSON.stringify(new URL('../src/check.mjs', import.meta.url).href)};\nconst r = await defaultExec('git', ['--version']);\nconsole.log(r.code);`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-'], { input: script, encoding: 'utf8' });
    assert.equal(child.stdout.trim(), '0', child.stderr);
    assert.ok(!/DEP0190|DeprecationWarning/.test(child.stderr), child.stderr);
  });

  it('on Windows a .cmd shim (like an npm-installed tirion) is found on PATH and runs', { skip: process.platform !== 'win32' }, async () => {
    const bin = path.join(tmp.dir, 'bin dir');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, 'fake-tool.cmd'), '@echo off\r\necho fake-tool %1 %2\r\n');
    const env = { ...process.env, PATH: `${bin};${process.env.PATH}` };
    assert.equal(whichWindows('fake-tool', env)?.toLowerCase(), path.join(bin, 'fake-tool.cmd').toLowerCase());
    const res = await defaultExec('fake-tool', ['auth', 'status'], { env });
    assert.equal(res.code, 0);
    assert.equal(res.stdout.trim(), 'fake-tool auth status');
    assert.equal((await defaultExec('fake-tool', ['a&b'], { env })).code, -1, 'only plain words reach cmd.exe');
  });
});
