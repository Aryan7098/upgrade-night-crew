// Crash-safe state for the night loop.
//
// Every JSON file is written to a temp file, fsynced, and renamed over the
// target, so a kill at any moment leaves either the old file or the new one,
// never a half-written file (the cookbook 39 pattern).
// The ledger is append-only JSONL; a torn last line from a kill is ignored.

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 8;

/** Directory that holds queue, ledger and checkpoint. Overridable for tests. */
export function stateDir() {
  return path.resolve(process.env.NIGHT_SHIFT_STATE_DIR || 'state');
}

export const ledgerPath = () => path.join(stateDir(), 'ledger.jsonl');
export const checkpointPath = () => path.join(stateDir(), 'checkpoint.json');
export const queuePath = () => path.join(stateDir(), 'queue.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// On Windows a rename can fail briefly while another process (a reader, an
// antivirus scan) has the target open. Retry a few times before giving up.
async function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      if (!RENAME_RETRY_CODES.has(err.code) || attempt >= RENAME_ATTEMPTS) throw err;
      await sleep(attempt * 25);
    }
  }
}

/** Write `value` as JSON to `file` atomically (temp file + fsync + rename). */
export async function writeJsonAtomic(file, value) {
  const target = path.resolve(file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const handle = await fs.open(tmp, 'w');
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await renameWithRetry(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

/** Read a JSON file. Returns `fallback` when the file does not exist. */
export async function readJson(file, fallback = null) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  return JSON.parse(text);
}

/** Append one entry ({id, status, ...}) to state/ledger.jsonl. */
export async function appendLedger(entry) {
  if (!entry || typeof entry.id !== 'string' || entry.id === '') {
    throw new TypeError('ledger entry needs a non-empty string id');
  }
  const file = ledgerPath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const line = JSON.stringify({ ...entry, at: entry.at ?? new Date().toISOString() });
  const handle = await fs.open(file, 'a');
  try {
    // If a previous process was killed mid-append, the file may not end with a
    // newline; start on a fresh line so the torn line cannot swallow this one.
    const { size } = await handle.stat();
    let prefix = '';
    if (size > 0) {
      const last = Buffer.alloc(1);
      const reader = await fs.open(file, 'r');
      try {
        await reader.read(last, 0, 1, size - 1);
      } finally {
        await reader.close();
      }
      if (last.toString('utf8') !== '\n') prefix = '\n';
    }
    await handle.write(`${prefix}${line}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Read every complete ledger entry. Torn or invalid lines are skipped. */
export async function readLedger() {
  let text;
  try {
    text = await fs.readFile(ledgerPath(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const entries = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.id === 'string') entries.push(entry);
    } catch {
      // A line torn by a kill mid-append; the snippet will simply run again.
    }
  }
  return entries;
}

/** Ids of every snippet already finished, for skipping on restart. */
export async function ledgerIds() {
  return new Set((await readLedger()).map((entry) => entry.id));
}

/** Save the latest workflow checkpoint to state/checkpoint.json atomically. */
export async function saveCheckpoint(checkpoint) {
  await writeJsonAtomic(checkpointPath(), checkpoint);
}

/** Load state/checkpoint.json, or null when there is none. */
export async function loadCheckpoint() {
  return readJson(checkpointPath(), null);
}

/** Delete state/checkpoint.json (no error when it is already gone). */
export async function clearCheckpoint() {
  await fs.rm(checkpointPath(), { force: true });
}
