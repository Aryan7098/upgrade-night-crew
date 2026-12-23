// Minimal .env loader. It never prints values: callers get key names and a
// set/missing summary only. Values already in process.env win over .env.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

export const SECRET_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'SONAR_TOKEN', 'DISCORD_BOT_TOKEN'];

// Omega's anonymous usage telemetry (OMEGA_TELEMETRY, read by @future-agi/omega-core's
// oss-telemetry; 0/false/off turns it off) is off unless the user sets it, in the
// environment or in .env.
export const TELEMETRY_KEY = 'OMEGA_TELEMETRY';
const telemetryDefaulted = process.env[TELEMETRY_KEY] === undefined;
if (telemetryDefaulted) process.env[TELEMETRY_KEY] = '0';

// Secret values a caller took out of process.env (crew does that with the
// Discord token) but still wants kept out of every log line.
const registeredSecrets = new Set();

/** Keep `value` out of redact()'s output even after it leaves process.env. */
export function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 6) registeredSecrets.add(value);
}

/** `text` with the value of every secret key (and registered secret) replaced by ***. */
export function redact(text, env = process.env) {
  let out = String(text);
  const values = new Set(registeredSecrets);
  for (const key of SECRET_KEYS) if (typeof env[key] === 'string' && env[key].length >= 6) values.add(env[key]);
  for (const value of values) if (out.includes(value)) out = out.split(value).join('***');
  return out;
}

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
    // OMEGA_TELEMETRY in .env wins over the default this module set.
    if (process.env[key] === undefined || (key === TELEMETRY_KEY && telemetryDefaulted && String(value).trim() !== '')) {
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
