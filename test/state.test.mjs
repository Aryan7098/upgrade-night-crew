import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  appendLedger,
  checkpointPath,
  clearCheckpoint,
  ledgerIds,
  ledgerPath,
  loadCheckpoint,
  readJson,
  readLedger,
  saveCheckpoint,
  writeJsonAtomic,
} from '../src/state.mjs';

const writerScript = fileURLToPath(new URL('./fixtures/writer.mjs', import.meta.url));

let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'night-shift-state-'));
  process.env.NIGHT_SHIFT_STATE_DIR = dir;
});

afterEach(async () => {
  delete process.env.NIGHT_SHIFT_STATE_DIR;
  await fs.rm(dir, { recursive: true, force: true });
});

// Start the writer, wait until it has finished `writes` writes, then kill it
// while it is busy with the next one.
function killWriterMidWrite(writes) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [writerScript], {
      env: { ...process.env, NIGHT_SHIFT_STATE_DIR: dir },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let seen = 0;
    let buffered = '';
    child.stdout.on('data', (chunk) => {
      buffered += chunk;
      const lines = buffered.split('\n');
      buffered = lines.pop();
      seen += lines.filter((line) => line.startsWith('wrote ')).length;
      if (seen >= writes && !child.killed) child.kill('SIGKILL');
    });
    child.on('error', reject);
    child.on('exit', () => resolve(seen));
  });
}

describe('atomic JSON write', () => {
  it('round-trips a value and leaves no temp file', async () => {
    const file = path.join(dir, 'nested', 'queue.json');
    await writeJsonAtomic(file, { a: 1, list: [1, 2] });
    assert.deepEqual(await readJson(file), { a: 1, list: [1, 2] });
    assert.deepEqual(await fs.readdir(path.dirname(file)), ['queue.json']);
  });

  it('returns the fallback for a missing file', async () => {
    assert.equal(await readJson(path.join(dir, 'nope.json'), 'none'), 'none');
  });

  it('a kill mid-write leaves the previous checkpoint intact', async () => {
    const written = await killWriterMidWrite(3);
    assert.ok(written >= 3, `writer finished ${written} writes before the kill`);

    const checkpoint = await loadCheckpoint();
    assert.ok(checkpoint, 'checkpoint file must still exist');
    assert.ok(checkpoint.version >= written, 'no older version than the last finished write');
    assert.equal(checkpoint.payload.length, checkpoint.size, 'payload is complete');

    // The kill may leave a stray temp file behind; it must not be the checkpoint.
    const names = await fs.readdir(dir);
    assert.ok(names.includes('checkpoint.json'));
    for (const name of names.filter((n) => n !== 'checkpoint.json')) {
      assert.match(name, /\.tmp$/);
    }
  });

  it('a torn temp file from a crash does not affect the real file', async () => {
    await saveCheckpoint({ step: 2 });
    await fs.writeFile(`${checkpointPath()}.999.dead.tmp`, '{"step": 3, "trunc');
    assert.deepEqual(await loadCheckpoint(), { step: 2 });
  });
});

describe('checkpoint', () => {
  it('save, load and clear', async () => {
    assert.equal(await loadCheckpoint(), null);
    await saveCheckpoint({ runId: 'r1', superstep: 2, snippetId: 'abc' });
    assert.deepEqual(await loadCheckpoint(), { runId: 'r1', superstep: 2, snippetId: 'abc' });
    await saveCheckpoint({ runId: 'r1', superstep: 3, snippetId: 'abc' });
    assert.equal((await loadCheckpoint()).superstep, 3);
    await clearCheckpoint();
    assert.equal(await loadCheckpoint(), null);
    await clearCheckpoint(); // clearing twice is fine
  });
});

describe('ledger', () => {
  it('round-trips appended entries in order', async () => {
    assert.deepEqual(await readLedger(), []);
    await appendLedger({ id: 'a1', status: 'ok' });
    await appendLedger({ id: 'b2', status: 'fixed', pr: 7 });
    const entries = await readLedger();
    assert.deepEqual(
      entries.map(({ id, status }) => ({ id, status })),
      [
        { id: 'a1', status: 'ok' },
        { id: 'b2', status: 'fixed' },
      ],
    );
    assert.equal(entries[1].pr, 7);
    assert.ok(entries.every((e) => typeof e.at === 'string'));
    assert.deepEqual([...(await ledgerIds())], ['a1', 'b2']);
  });

  it('skips a line torn by a kill and keeps appending cleanly', async () => {
    await appendLedger({ id: 'a1', status: 'ok' });
    await fs.appendFile(ledgerPath(), '{"id":"torn","sta');
    await appendLedger({ id: 'c3', status: 'ok' });
    assert.deepEqual([...(await ledgerIds())], ['a1', 'c3']);
  });

  it('rejects an entry without an id', async () => {
    await assert.rejects(appendLedger({ status: 'ok' }), TypeError);
  });
});
