// Night log: one JSON line per event in runs/<YYYY-MM-DD>/night.log.jsonl and
// a readable line "HH:MM  agent      message" in runs/<YYYY-MM-DD>/night.log.
// Dates and times use the local time zone. Writes are synchronous so the
// last line before a kill is on disk.
//
// While a shift runs, night.mjs pins the folder to the shift date
// (setShiftDate), so a shift that crosses midnight keeps one folder.

import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { redact } from './env.mjs';

const AGENT_WIDTH = 10;

const pad2 = (n) => String(n).padStart(2, '0');

/** Local date as YYYY-MM-DD. */
export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local time as HH:MM. */
export function localTime(d = new Date()) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** ISO 8601 timestamp with the local UTC offset, e.g. 2026-12-20T22:30:05.123+05:30. */
export function localIso(d = new Date()) {
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return (
    `${localDate(d)}T${localTime(d)}:${pad2(d.getSeconds())}.${ms}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  );
}

/** Root folder for run logs. Overridable for tests. */
export function runsDir() {
  return path.resolve(process.env.NIGHT_SHIFT_RUNS_DIR || 'runs');
}

let pinnedShiftDate = null;

/**
 * Pin the runs/<date>/ folder to a shift date (YYYY-MM-DD), or unpin with null.
 * Returns the previous pin, so a caller can restore it.
 */
export function setShiftDate(date) {
  const previous = pinnedShiftDate;
  pinnedShiftDate = date ?? null;
  return previous;
}

/** The pinned shift date, or null. */
export function shiftDate() {
  return pinnedShiftDate;
}

/** runs/<shift date>/ while a shift is pinned, else runs/<local date of d>/. */
export function runDayDir(d = new Date()) {
  return path.join(runsDir(), pinnedShiftDate ?? localDate(d));
}

/** Format the readable line: "HH:MM  agent      message". */
export function formatLine(agent, message, d = new Date()) {
  return `${localTime(d)}  ${String(agent).padEnd(AGENT_WIDTH)} ${message}`;
}

/**
 * Log one event.
 * @param {string} agent   who is speaking (scout, runner, fixer, night, ...)
 * @param {string} message one readable sentence
 * @param {object} [data]  extra structured fields for the JSONL line
 * @returns {{ jsonPath: string, textPath: string }}
 */
export function log(agent, message, data = undefined) {
  const now = new Date();
  const dir = runDayDir(now);

  // No secret value (GITHUB_TOKEN, DISCORD_BOT_TOKEN, ...) ever reaches a log file or the console.
  const record = { ts: localIso(now), agent: redact(agent), message: redact(message) };
  if (data !== undefined) record.data = JSON.parse(redact(JSON.stringify(data)));

  const jsonPath = path.join(dir, 'night.log.jsonl');
  const textPath = path.join(dir, 'night.log');
  const line = formatLine(record.agent, record.message, now);
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(jsonPath, `${JSON.stringify(record)}\n`, 'utf8');
    appendFileSync(textPath, `${line}\n`, 'utf8');
  } catch (err) {
    // A locked or unwritable log file must never stop a shift: say so and go on.
    console.error(redact(`could not write the night log (${err?.code ?? err?.message ?? err}): ${line}`));
  }
  if (process.env.NIGHT_SHIFT_QUIET !== '1') console.log(line);
  return { jsonPath, textPath };
}
