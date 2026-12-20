// Minimal .env loader. It never prints values: callers get key names and a
// set/missing summary only. Values already in process.env win over .env.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

export const SECRET_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'SONAR_TOKEN'];

/**
 * Load KEY=VALUE pairs from `file` into process.env without overriding
 * variables that are already set. A missing file is not an error.
 * @returns {string[]} the names of the keys that were loaded
 */
export function loadEnv(file = '.env') {
  let text;
  try {
    text = readFileSync(path.resolve(file), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const loaded = [];
  for (const [key, value] of Object.entries(parseEnv(text))) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      loaded.push(key);
    }
  }
  return loaded;
}

/** "set" or "missing" per key: safe to print or log. */
export function describeEnv(keys = [...SECRET_KEYS, 'SONAR_ORG', 'SHIFT_END', 'MAX_FIXES']) {
  return Object.fromEntries(keys.map((key) => [key, process.env[key] ? 'set' : 'missing']));
}

/** Parsed settings with defaults: SHIFT_END ("HH:MM") and MAX_FIXES (integer). */
export function settings(env = process.env) {
  const shiftEnd = env.SHIFT_END || '06:30';
  const match = /^(\d{1,2}):(\d{2})$/.exec(shiftEnd);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
    throw new Error(`SHIFT_END must be HH:MM, got "${shiftEnd}"`);
  }
  const maxFixes = Number.parseInt(env.MAX_FIXES || '25', 10);
  if (!Number.isInteger(maxFixes) || maxFixes < 0) {
    throw new Error('MAX_FIXES must be a non-negative integer');
  }
  return {
    shiftEnd: { hour: Number(match[1]), minute: Number(match[2]) },
    maxFixes,
    sonarOrg: env.SONAR_ORG || '',
  };
}
