// Triage: why is this CI result red? Plain rules, no LLM.
//
//   passing      the CI succeeded
//   base-broken  the base check failed, and this failure's key error line is the base's
//   flaky-infra  network/runner errors; the caller re-runs the failed jobs once
//   ci-cancelled every red job was cancelled, none failed (e.g. no free runner);
//                the caller re-runs them once, never hands them to the Fixer
//   code-break   anything else: a job for the Fixer
//   no-ci, timeout  passed through from the CI Watcher
//
// triage(ciResult, baseResult) returns {class, keyLine}; keyLine is the most
// telling error line, for the log and the morning report.

import { isLoggerNoise, testKeyLine } from '../testlog.mjs';

const FLAKY = [
  /Cache service responded/i,
  /\bETIMEDOUT\b/,
  /\bECONNRESET\b/,
  /\bEAI_AGAIN\b/,
  /\b50[23] (?:Bad Gateway|Service Unavailable)\b/i,
  /\b(?:status(?: code)?|HTTP\/[\d.]+|code)[ :]+50[23]\b/i,
  /rate limit/i,
];
const CANCELED = /The operation was canceled/i;
const TEST_FAILED = /\b\d+ failing\b|\bTests?:.*\b\d+ failed\b|AssertionError|\bFAIL\b|^not ok \d+/m;
const TELLING = /\b\w*Error\b|\bERR_[A-Z0-9_]+\b|npm (?:ERR!|error)|\bERESOLVE\b|error TS\d+/;
const GENERIC = /Process completed with exit code \d+/;
const ERROR_MARK = '##[error]';
const MAX_KEY_CHARS = 300;
export const CANCELLED_KEY_LINE = 'GitHub cancelled the CI jobs (no runner)';

const afterMark = (line) => line.slice(line.indexOf(ERROR_MARK) + ERROR_MARK.length).trim();
const normalize = (line) => line.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * The most telling error line of an excerpt. With jest/mocha failures: the
 * first failing test, its first error line and the summary. Otherwise the first
 * specific "##[error]" line, else the first line naming an error (app logger
 * lines like "✖  error ..." skipped), else a generic "##[error]" line, else the
 * last line.
 */
export function keyLine(excerpt) {
  const raw = String(excerpt ?? '').split('\n');
  const tests = testKeyLine(raw, MAX_KEY_CHARS);
  if (tests) return tests;
  const lines = raw
    .filter((line) => !isLoggerNoise(line))
    .map((line) => line.trim())
    .filter(Boolean);
  const marked = lines.filter((line) => line.includes(ERROR_MARK)).map(afterMark);
  const pick =
    marked.find((line) => !GENERIC.test(line)) ??
    lines.find((line) => TELLING.test(line) && !GENERIC.test(line)) ??
    marked[0] ??
    lines.at(-1) ??
    '';
  return pick.slice(0, MAX_KEY_CHARS);
}

function sameFailureAsBase(key, base) {
  if (base?.conclusion !== 'failure' || key === '' || GENERIC.test(key)) return false;
  return normalize(keyLine(base.logExcerpt)) === normalize(key);
}

function looksFlaky(excerpt) {
  if (FLAKY.some((pattern) => pattern.test(excerpt))) return true;
  return CANCELED.test(excerpt) && !TEST_FAILED.test(excerpt);
}

/** Classify a CI result. baseResult is the base check's CI result, if any. */
export function triage(ciResult, baseResult = null) {
  switch (ciResult?.conclusion) {
    case 'success':
      return { class: 'passing', keyLine: '' };
    case 'no-ci':
      return { class: 'no-ci', keyLine: 'no CI ran: enable Actions on the fork' };
    case 'timeout':
      return { class: 'timeout', keyLine: 'CI did not finish in time' };
    default:
      break;
  }
  if (ciResult?.allCancelled === true) return { class: 'ci-cancelled', keyLine: CANCELLED_KEY_LINE };
  const excerpt = String(ciResult?.logExcerpt ?? '');
  const key = keyLine(excerpt);
  if (sameFailureAsBase(key, baseResult)) return { class: 'base-broken', keyLine: key };
  if (looksFlaky(excerpt)) return { class: 'flaky-infra', keyLine: key };
  return { class: 'code-break', keyLine: key };
}
