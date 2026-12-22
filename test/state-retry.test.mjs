// A short Windows file lock (EPERM, EACCES, EBUSY) must not end a shift: state
// writes, reads and ledger appends retry for about 60 s; log writes never throw.
// Fake lock errors and a fake setTimeout keep these tests instant.
import assert from 'node:assert/strict';
import { promises as fsp, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { log } from '../src/log.mjs';
import { appendLedger, LOCK_RETRY_MS, readJson, readLedger, writeJsonAtomic } from '../src/state.mjs';
import { useTempDirs } from './helpers/crew.mjs';

const tmp = useTempDirs('night-crew-lock-');

const lockError = (code = 'EPERM') => Object.assign(new Error(`${code}: operation not permitted`), { code });

/** Every pause runs at once; returns the list of pauses asked for. */
function fakeSleep(t) {
  const slept = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    slept.push(ms);
    return setImmediate(fn);
  });
  return slept;
}
const total = (slept) => slept.reduce((n, ms) => n + ms, 0);

describe('state files retry a lock for about 60 s', () => {
  it('a rename that fails for 10 s and then works: the write goes through', async (t) => {
    const slept = fakeSleep(t);
    const file = path.join(tmp.dir, 'state', 'night.json');
    const rename = fsp.rename.bind(fsp);
    t.mock.method(fsp, 'rename', async (from, to) => {
      if (total(slept) < 10_000) throw lockError('EPERM');
      return rename(from, to);
    });
    await writeJsonAtomic(file, { night: '2026-12-22' });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { night: '2026-12-22' });
    assert.ok(total(slept) >= 10_000 && total(slept) < 12_000, String(total(slept)));
    assert.ok(slept.every((ms) => ms <= 1000), 'each pause at most 1 s');
    assert.ok(slept[0] < slept[3], 'the pause grows');
  });

  it('a permanent lock throws after the limit; the old file is intact and no temp file is left', async (t) => {
    const slept = fakeSleep(t);
    const file = path.join(tmp.dir, 'state', 'night.json');
    await writeJsonAtomic(file, { old: true });
    t.mock.method(fsp, 'rename', async () => {
      throw lockError('EBUSY');
    });
    await assert.rejects(writeJsonAtomic(file, { new: true }), { code: 'EBUSY' });
    assert.equal(total(slept), LOCK_RETRY_MS);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { old: true });
    assert.deepEqual(await fsp.readdir(path.dirname(file)), ['night.json']);
  });

  it('ENOENT still returns the fallback at once; any other error fails at once', async (t) => {
    const slept = fakeSleep(t);
    assert.equal(await readJson(path.join(tmp.dir, 'missing.json'), 'fallback'), 'fallback');
    await fsp.mkdir(path.join(tmp.dir, 'a-folder'));
    await assert.rejects(readJson(path.join(tmp.dir, 'a-folder')), (err) => err.code !== 'EPERM');
    assert.deepEqual(slept, []);
  });

  it('a locked read recovers', async (t) => {
    const slept = fakeSleep(t);
    const file = path.join(tmp.dir, 'night.json');
    writeFileSync(file, JSON.stringify({ shiftId: 'crew-1' }));
    const readFile = fsp.readFile.bind(fsp);
    let calls = 0;
    t.mock.method(fsp, 'readFile', async (...args) => {
      calls += 1;
      if (calls <= 3) throw lockError('EACCES');
      return readFile(...args);
    });
    assert.deepEqual(await readJson(file), { shiftId: 'crew-1' });
    assert.equal(slept.length, 3);
  });

  it('a locked ledger append adds exactly one entry; a locked ledger read recovers', async (t) => {
    const slept = fakeSleep(t);
    await appendLedger({ id: 'leasot#1@aaa', status: 'passed' });
    const open = fsp.open.bind(fsp);
    let opens = 0;
    t.mock.method(fsp, 'open', async (...args) => {
      opens += 1;
      // The append handle fails twice, then the reader for the last byte fails twice.
      if (opens <= 2 || opens === 4 || opens === 5) throw lockError('EPERM');
      return open(...args);
    });
    await appendLedger({ id: 'leasot#2@bbb', status: 'passed' });
    t.mock.restoreAll();
    const slept2 = fakeSleep(t);
    const readFile = fsp.readFile.bind(fsp);
    let reads = 0;
    t.mock.method(fsp, 'readFile', async (...args) => {
      reads += 1;
      if (reads === 1) throw lockError('EBUSY');
      return readFile(...args);
    });
    assert.deepEqual((await readLedger()).map((e) => e.id), ['leasot#1@aaa', 'leasot#2@bbb']);
    assert.equal(slept.length, 4);
    assert.equal(slept2.length, 1);
  });
});

describe('night log', () => {
  it('a failed write never throws: the shift goes on', (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    // runs/ is a file, so its date folder cannot be made.
    writeFileSync(process.env.NIGHT_SHIFT_RUNS_DIR, 'not a folder');
    assert.doesNotThrow(() => log('night', 'heartbeat'));
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /could not write the night log .*heartbeat/);
  });
});
