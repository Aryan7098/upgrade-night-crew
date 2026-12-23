// CI Watcher: waits for the fork's GitHub Actions jobs on one commit.
//
// waitForCi(fork, sha) polls the commit's check runs every 30 s until all are
// completed and returns {conclusion, failedJobs, logExcerpt, runIds}. Only
// GitHub Actions check runs count; SonarCloud's check is the Gatekeeper's.
// After a restart, pass the runIds saved in the checkpoint: it then re-polls
// those runs' jobs instead of waiting for new ones.

import { stripVTControlCharacters } from 'node:util';

import { createGitHub, GitHubError } from '../github.mjs';
import { log } from '../log.mjs';
import { testExcerpt } from '../testlog.mjs';

const PASSING = new Set(['success', 'neutral', 'skipped']);
const MINUTE_MS = 60_000;
const DEFAULT_TIMEOUT_MIN = 40;
const DEFAULT_NO_CI_MIN = 5;
const DEFAULT_POLL_SEC = 30;
const EXCERPT_LINES = 80;
export const EXCERPT_MAX_BYTES = 8 * 1024;
const ERROR_MARK = '##[error]';
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
const RUN_IN_URL = /\/actions\/runs\/(\d+)/;

const short = (sha) => String(sha).slice(0, 7);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const byteLength = (text) => Buffer.byteLength(text, 'utf8');

function capBytes(lines) {
  let start = 0;
  while (start < lines.length - 1 && byteLength(lines.slice(start).join('\n')) > EXCERPT_MAX_BYTES) start++;
  const text = lines.slice(start).join('\n');
  if (byteLength(text) <= EXCERPT_MAX_BYTES) return text;
  // One huge line: keep its end, dropping a multi-byte character cut in half.
  let cut = Buffer.from(text, 'utf8').subarray(-EXCERPT_MAX_BYTES).toString('utf8');
  let lead = 0;
  while (lead < cut.length && cut.charCodeAt(lead) === 0xfffd) lead++;
  return cut.slice(lead);
}

// git clone/fetch progress: noise that would crowd the error out of the excerpt.
const GIT_PROGRESS_PREFIXES = [
  'Receiving objects:',
  'Resolving deltas:',
  'Counting objects:',
  'Compressing objects:',
  'Enumerating objects:',
  'Unpacking objects:',
  'Updating files:',
];
function isGitProgress(line) {
  let text = String(line).trimStart();
  if (text.startsWith('remote: ')) {
    text = text.slice('remote: '.length).trimStart();
    if (text.includes('%')) return true;
  }
  return GIT_PROGRESS_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/** Collapse runs of identical lines into one line marked "[repeated N times]". */
export function collapseRepeats(lines) {
  const out = [];
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    count++;
    if (lines[i + 1] === lines[i]) continue;
    out.push(count > 1 && lines[i].trim() !== '' ? `${lines[i]} [repeated ${count} times]` : lines[i]);
    count = 0;
  }
  return out;
}

/**
 * Turn a raw job log into an excerpt: ANSI codes, timestamp prefixes and git
 * progress lines stripped, repeated lines collapsed, then at most 8 KB of:
 * - with jest/mocha failures: the FAIL lines, each failing-test block (title +
 *   first 25 lines, app logger lines such as "⬤  debug" dropped), the summary
 *   and the "##[error]" line (see testlog.mjs);
 * - otherwise: the 80 lines before the first "##[error]" plus that line (or the
 *   last 80 lines), oldest lines dropped first.
 */
export function excerptFromLog(text) {
  const raw = stripVTControlCharacters(String(text ?? '').replace(/^\uFEFF/, ''))
    .split(/\r?\n/)
    .map((line) => line.replace(TIMESTAMP, ''));
  const lines = collapseRepeats(raw.filter((line) => !isGitProgress(line)));
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop();
  const tests = testExcerpt(lines, EXCERPT_MAX_BYTES);
  if (tests !== null) return capBytes(tests.split('\n'));
  const at = lines.findIndex((line) => line.includes(ERROR_MARK));
  const kept = at === -1 ? lines.slice(-EXCERPT_LINES) : lines.slice(Math.max(0, at - EXCERPT_LINES), at + 1);
  return capBytes(kept);
}

/** Excerpt of one job's log, or '' when GitHub no longer has the log. */
export async function logExcerpt(fork, jobId, { gh = createGitHub(), logger = log } = {}) {
  try {
    return excerptFromLog(await gh.getText(`/repos/${fork}/actions/jobs/${jobId}/logs`));
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    logger('ci', `${fork}: could not read the log of job ${jobId} (${err.status})`);
    return '';
  }
}

const runPath = (fork, runId) => `/repos/${fork}/actions/runs/${runId}`;
const attemptOf = (run) => (Number.isInteger(run?.run_attempt) && run.run_attempt > 0 ? run.run_attempt : 1);
export const ATTEMPT_WAIT_MS = 60_000;
export const ATTEMPT_POLL_MS = 5_000;

/**
 * Re-run the failed jobs of each workflow run, once. Before the POST it notes
 * each run's run_attempt and hands them to onBefore (so a caller can save them:
 * after a restart, pass them back as `before` and a run already re-run is not
 * posted again). After the POST it waits up to ATTEMPT_WAIT_MS for GitHub to
 * show a higher attempt. Resolves {minAttempts}: per run id the first attempt
 * whose result counts (before + 1); waitForCi never reads an older one.
 */
export async function rerunFailedJobs(fork, runIds, options = {}) {
  const { gh = createGitHub(), logger = log, before = {}, onBefore = undefined, sleep = defaultSleep, now = Date.now, waitMs = ATTEMPT_WAIT_MS, pollMs = ATTEMPT_POLL_MS } = options;
  const attempts = {};
  const toPost = [];
  for (const runId of runIds) {
    const run = await gh.get(runPath(fork, runId));
    const saved = before?.[String(runId)];
    // Saved before a restart and GitHub has moved on (or is running it again): posted already.
    if (Number.isInteger(saved) && (attemptOf(run) > saved || run?.status !== 'completed')) {
      attempts[String(runId)] = saved;
      logger('ci', `${fork}: run ${runId} was already re-run (attempt ${attemptOf(run)}), not posting again`);
      continue;
    }
    attempts[String(runId)] = attemptOf(run);
    toPost.push(runId);
  }
  if (onBefore) await onBefore({ ...attempts });
  for (const runId of toPost) {
    await gh.post(`${runPath(fork, runId)}/rerun-failed-jobs`);
    logger('ci', `${fork}: re-running the failed jobs of run ${runId} (after attempt ${attempts[String(runId)]})`);
  }
  const minAttempts = Object.fromEntries(Object.entries(attempts).map(([id, n]) => [id, n + 1]));
  await waitForNewAttempts(fork, minAttempts, { gh, logger, sleep, now, waitMs, pollMs });
  return { minAttempts };
}

/** Wait (at most waitMs) until every run shows at least its minimum attempt. Logs the runs that never do. */
async function waitForNewAttempts(fork, minAttempts, { gh, logger, sleep, now, waitMs, pollMs }) {
  const started = now();
  let behind = Object.keys(minAttempts);
  for (;;) {
    const still = [];
    for (const id of behind) if (attemptOf(await gh.get(runPath(fork, id))) < minAttempts[id]) still.push(id);
    behind = still;
    if (behind.length === 0) return true;
    if (now() - started + pollMs > waitMs) break;
    await sleep(pollMs);
  }
  logger('ci', `${fork}: GitHub does not show the new attempt of run ${behind.join(', ')} after ${Math.round(waitMs / 1000)} s; the old result never counts, so CI waits for the new attempt`);
  return false;
}

/**
 * The jobs of the saved runs, and whether they are finished: every run is
 * completed on GitHub, at its counted attempt or later, with at least one job,
 * and every job completed. A run with no jobs (as GitHub shows for a few
 * seconds after a re-run) is never finished.
 */
async function savedRunsState(gh, fork, runIds, minAttempts) {
  const jobs = [];
  let finished = true;
  for (const runId of runIds) {
    const run = await gh.get(runPath(fork, runId));
    const list = (await gh.getAll(`${runPath(fork, runId)}/jobs?filter=latest&per_page=100`, { key: 'jobs' })).map(fromJob);
    jobs.push(...list);
    const min = minAttempts?.[String(runId)] ?? 1;
    const done = run?.status === 'completed' && attemptOf(run) >= min && list.length > 0 && list.every((j) => j.status === 'completed');
    if (!done) finished = false;
  }
  return { jobs, finished };
}

const isActions = (run) => !run.app?.slug || run.app.slug === 'github-actions';

function fromCheckRun(run) {
  const runId = Number(RUN_IN_URL.exec(run.details_url ?? '')?.[1]) || null;
  return { name: run.name, jobId: run.id, url: run.html_url, status: run.status, conclusion: run.conclusion, runId };
}

function fromJob(job) {
  return { name: job.name, jobId: job.id, url: job.html_url, status: job.status, conclusion: job.conclusion, runId: job.run_id };
}

async function actionsCheckRuns(gh, fork, sha) {
  const runs = await gh.getAll(`/repos/${fork}/commits/${sha}/check-runs?per_page=100`, { key: 'check_runs' });
  return runs.filter(isActions).map(fromCheckRun);
}

function addRunIds(known, checks) {
  const before = known.size;
  for (const check of checks) if (check.runId) known.add(check.runId);
  return known.size > before;
}

/**
 * "1 failed, 3 cancelled of 4 jobs": on a re-run GitHub cancels the rest of a
 * matrix once one job fails, so cancelled jobs are counted on their own.
 */
export function failureSummary(failedCount, cancelledCount, total) {
  const parts = [];
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  if (cancelledCount > 0) parts.push(`${cancelledCount} cancelled`);
  return `${parts.join(', ')} of ${total} jobs`;
}

async function finish({ gh, fork, label, checks, runIds, logger }) {
  // Cancelled counts as failed for the result; only the log line tells them apart.
  const failed = checks.filter((check) => !PASSING.has(check.conclusion));
  const failedJobs = failed.map(({ name, jobId, url, runId }) => ({ name, jobId, url, runId }));
  if (failed.length === 0) {
    logger('ci', `${label}: all ${checks.length} jobs passed`);
    return { conclusion: 'success', failedJobs, logExcerpt: '', runIds };
  }
  const cancelled = failed.filter((check) => check.conclusion === 'cancelled');
  const broken = failed.filter((check) => check.conclusion !== 'cancelled');
  const named = broken.length > 0 ? broken : cancelled;
  const names = named.map((check) => check.name).join(', ');
  logger('ci', `${label}: ${failureSummary(broken.length, cancelled.length, checks.length)} (${names})`);
  // A cancelled job's log only says it was cancelled: read a real failure's.
  const excerpt = await logExcerpt(fork, named[0].jobId, { gh, logger });
  // Every red job was cancelled (e.g. GitHub found no runner): not a code break.
  return { conclusion: 'failure', failedJobs, logExcerpt: excerpt, runIds, allCancelled: broken.length === 0 };
}

/**
 * Wait for CI on `sha` in `fork`. Resolves
 * {conclusion: 'success'|'failure'|'timeout'|'no-ci', failedJobs, logExcerpt, runIds}
 * (a failure also has allCancelled: true when every red job was cancelled).
 * onRunIds(runIds) is called whenever new workflow runs appear, so the caller
 * can checkpoint them before the wait ends. With saved runIds, CI is finished
 * only when every saved run is completed at its `minAttempts` attempt (from
 * rerunFailedJobs) or later, with at least one job, all completed; until then
 * it keeps polling up to the timeout.
 */
export async function waitForCi(fork, sha, options = {}) {
  const {
    gh = createGitHub(),
    runIds = [],
    minAttempts = {},
    timeoutMin = DEFAULT_TIMEOUT_MIN,
    noCiMin = DEFAULT_NO_CI_MIN,
    pollSec = DEFAULT_POLL_SEC,
    onRunIds = undefined,
    sleep = defaultSleep,
    now = Date.now,
    logger = log,
  } = options;
  const label = `${fork}@${short(sha)}`;
  const saved = runIds.length > 0;
  const known = new Set(runIds);
  if (saved) logger('ci', `${label}: re-polling saved runs ${runIds.join(', ')}`);
  const started = now();

  for (;;) {
    const polled = saved ? await savedRunsState(gh, fork, runIds, minAttempts) : null;
    const checks = saved ? polled.jobs : await actionsCheckRuns(gh, fork, sha);
    if (addRunIds(known, checks)) {
      logger('ci', `${label}: watching runs ${[...known].join(', ')}`);
      if (onRunIds) await onRunIds([...known]);
    }
    const finished = saved ? polled.finished : checks.length > 0 && checks.every((check) => check.status === 'completed');
    if (finished) return finish({ gh, fork, label, checks, runIds: [...known], logger });
    const waited = now() - started;
    // Saved runs exist, so CI did run: an empty job list means "not yet", never "no CI".
    if (!saved && checks.length === 0 && waited >= noCiMin * MINUTE_MS) {
      logger('ci', `${label}: no CI ran: enable Actions on the fork`);
      return { conclusion: 'no-ci', failedJobs: [], logExcerpt: '', runIds: [] };
    }
    if (waited >= timeoutMin * MINUTE_MS) {
      logger('ci', `${label}: CI still running after ${timeoutMin} min, stopped waiting`);
      return { conclusion: 'timeout', failedJobs: [], logExcerpt: '', runIds: [...known] };
    }
    await sleep(pollSec * 1000);
  }
}
