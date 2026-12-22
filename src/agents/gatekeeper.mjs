// Gatekeeper: decides whether a night-shift PR on the fork is ready for review.
//
// gate(job, ci):
//   1. diff policy on what the Fixer changed: the branch head against the
//      commit Prep made (the merge of the upstream PR head), so the bot's own
//      bump is not judged; package-lock.json changes pass only from the
//      Fixer's npm commits (Night-Shift-Lockfile: npm, lockfile only), and
//      their lines don't count toward MAX_DIFF_LINES
//   2. CI on the branch head must be "success"
//   3. SonarQube Cloud quality gate for the fork PR, polled every 2 min for 30 min
//   4. pass: mark the PR ready, label night-shift:ready, comment a summary
//      fail: comment the reasons
//   5. needsHuman (e.g. "drops Node 18"): never ready; comment why
// Every comment goes through noCrossRefs and carries a hidden marker, so a
// re-run after a restart does not comment twice.
//
//   node src/agents/gatekeeper.mjs <name> <upstreamPr|base>

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadEnv } from '../env.mjs';
import { createGit } from '../git.mjs';
import { createGitHub } from '../github.mjs';
import { log } from '../log.mjs';
import { rememberFix } from '../memory.mjs';
import { noCrossRefs } from '../refs.mjs';
import { createSonar, formatCondition, formatIssue, toIssue } from '../sonar.mjs';
import { readJson, writeJsonAtomic } from '../state.mjs';
import { waitForCi } from './ciwatch.mjs';
import { baseDependency, compareRef, fixCommits, jobTrailer, loadJob, LOCKFILE_TRAILER, NPM_LOCKFILE, syncPrBody } from './fixer.mjs';
import { BASE_BRANCH, clone, upgradeBranch, workDir } from './prep.mjs';
import { findTarget } from './scout.mjs';
import { keyLine } from './triage.mjs';

export const READY_LABEL = 'night-shift:ready';
export const DEFAULT_MAX_DIFF_LINES = 400;
const SONAR_POLL_MIN = 2;
const SONAR_TIMEOUT_MIN = 30;
const MINUTE_MS = 60_000;
const ATTEMPT_MARK = '(night-shift attempt ';
const ISSUES_IN_COMMENT = 20;

const short = (sha) => String(sha).slice(0, 7);
const isBase = (job) => job.base === true || job.upstreamPr === 'base';
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Diff policy (pure: tested with small fixture diffs)

/** Files of a `git diff --unified=0` as [{path, oldPath, status: A|M|D|R, binary, added, removed}]. */
export function parseDiff(text) {
  const files = [];
  let file = null;
  let inHunk = false;
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) {
      file = { path: head[2], oldPath: head[1], status: 'M', binary: false, added: [], removed: [] };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
    } else if (!inHunk) {
      if (line.startsWith('new file mode')) file.status = 'A';
      else if (line.startsWith('deleted file mode')) file.status = 'D';
      else if (line.startsWith('rename from ')) {
        file.status = 'R';
        file.oldPath = line.slice('rename from '.length);
      } else if (line.startsWith('rename to ')) file.path = line.slice('rename to '.length);
      else if (line.startsWith('Binary files ')) file.binary = true;
    } else if (line.startsWith('+')) {
      file.added.push(line.slice(1));
    } else if (line.startsWith('-')) {
      file.removed.push(line.slice(1));
    }
  }
  return files;
}

const TEST_FILE = /(?:(?:^|\/)(?:tests?|spec|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$)/;
const ALLOWED_DIR = /^(?:src|lib|tests?|spec|__tests__|\.github\/workflows)\//;
const LOCKFILE = /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const CONFIG_FILE =
  /^(?:package\.json|[jt]sconfig(?:\.[\w-]+)?\.json|\.?[\w-]+\.config\.(?:[cm]?[jt]s|json)|\.(?:eslintrc|prettierrc|babelrc|mocharc|nycrc|c8rc|swcrc|npmrc|nvmrc|node-version|editorconfig|browserslistrc|eslintignore|prettierignore)(?:\.\w+)?|eslint\.config\.[cm]?js|karma\.conf\.[cm]?js)$/;
const FOCUS_OR_SKIP = /(?<![\w.$])(?:(?:describe|it|test|context|suite|specify)\.(?:skip|only)|x(?:it|describe|test|context)|f(?:it|describe))\s*\(/g;
const TEST_CALL = /(?<![\w.$])(?:it|test)\s*\(/g;
const SILENCERS = [
  ['@ts-ignore', /@ts-ignore/g],
  ['@ts-expect-error', /@ts-expect-error/g],
  ['eslint-disable', /eslint-disable/g],
  ['"as any"', /\bas\s+any\b/g],
];
const THRESHOLD = /["']?\b(branches|functions|lines|statements)\b["']?\s*[:=]\s*(-?\d+(?:\.\d+)?)|--(branches|functions|lines|statements)[= ](\d+(?:\.\d+)?)/g;
const THRESHOLD_BLOCK = /coverageThreshold|check-coverage|checkCoverage/;
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const PIN_SECTIONS = ['overrides', 'resolutions'];

export const isTestFile = (file) => TEST_FILE.test(file);
export const isAllowedFile = (file) => ALLOWED_DIR.test(file) || CONFIG_FILE.test(file);

const count = (lines, pattern) => lines.reduce((n, line) => n + (line.match(pattern)?.length ?? 0), 0);

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** [major, minor, patch] of the first version in a range, or null. */
export function versionOf(spec) {
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(spec ?? ''));
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null;
}

function lower(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

function specIn(pkg, name, sections) {
  for (const section of sections) {
    const spec = pkg?.[section]?.[name];
    if (typeof spec === 'string') return spec;
  }
  return null;
}

/** Reasons the Fixer reverted or pinned back the bump of one of `packages`. */
function bumpReasons(packages, beforeText, afterText) {
  const before = parseJson(beforeText);
  const after = parseJson(afterText);
  if (!before || !after) return [];
  const reasons = [];
  for (const { name, to } of packages ?? []) {
    const was = specIn(before, name, DEP_SECTIONS);
    const now = specIn(after, name, DEP_SECTIONS);
    if (was !== null && now === null) {
      reasons.push(`removes ${name} from package.json instead of keeping the bump to ${to ?? was}`);
    } else if (was !== null && now !== was && versionOf(now) && versionOf(was) && lower(versionOf(now), versionOf(was))) {
      reasons.push(`pins ${name} back from ${was} to ${now}`);
    }
    const pin = specIn(after, name, PIN_SECTIONS);
    const target = versionOf(to) ?? versionOf(was);
    if (pin !== null && pin !== specIn(before, name, PIN_SECTIONS) && target && versionOf(pin) && lower(versionOf(pin), target)) {
      reasons.push(`pins ${name} back to ${pin} with an override`);
    }
  }
  return reasons;
}

function thresholds(lines) {
  const found = {};
  for (const line of lines) {
    for (const m of line.matchAll(THRESHOLD)) {
      const metric = m[1] ?? m[3];
      (found[metric] ??= []).push(Number(m[2] ?? m[4]));
    }
  }
  return found;
}

function coverageReasons(file) {
  if (!CONFIG_FILE.test(file.path)) return [];
  const reasons = [];
  const was = thresholds(file.removed);
  const now = thresholds(file.added);
  for (const [metric, old] of Object.entries(was)) {
    const next = now[metric] ?? [];
    old.forEach((value, i) => {
      if (i >= next.length) reasons.push(`removes the ${metric} coverage threshold (${value}) in ${file.path}`);
      else if (next[i] < value) reasons.push(`lowers the ${metric} coverage threshold from ${value} to ${next[i]} in ${file.path}`);
    });
  }
  const blockGone = file.removed.some((l) => THRESHOLD_BLOCK.test(l)) && !file.added.some((l) => THRESHOLD_BLOCK.test(l));
  if (blockGone) reasons.push(`removes the coverage check in ${file.path}`);
  return reasons;
}

/**
 * Lockfiles whose every change in the commits came from the Fixer's npm run:
 * commits with the "Night-Shift-Lockfile: npm" and this job's trailer that
 * touch package-lock.json only. A lockfile any other commit touches is a hand
 * edit and is left out. `commits`: [{sha, message, files}].
 */
export function npmLockfiles(commits, tag) {
  const byNpm = new Set();
  const byHand = new Set();
  for (const { message = '', files = [] } of commits) {
    const locks = files.filter((file) => LOCKFILE.test(file));
    if (locks.length === 0) continue;
    const lines = String(message).split('\n').map((line) => line.trim());
    const fromNpm = lines.includes(LOCKFILE_TRAILER) && lines.includes(tag) && files.every((file) => file === NPM_LOCKFILE);
    for (const file of locks) (fromNpm ? byNpm : byHand).add(file);
  }
  return [...byNpm].filter((file) => !byHand.has(file));
}

/** `git log --format=%x1e%H%x1f%B%x1f --name-only` as [{sha, message, files}]. */
export function parseCommitFiles(text) {
  return String(text ?? '')
    .split('\x1e')
    .map((entry) => entry.split('\x1f'))
    .filter(([sha]) => sha?.trim())
    .map(([sha, message = '', files = '']) => ({
      sha: sha.trim(),
      message: message.replace(/\r/g, ''),
      files: files.split('\n').map((file) => file.trim()).filter(Boolean),
    }));
}

/**
 * Check the Fixer's diff. Returns {ok, reasons, changedLines, files}.
 * diff: `git diff -M --unified=0 <prep tip> <head>`; before/after: package.json
 * at those commits; packages: the job's bumped packages; npmLockfiles: lockfiles
 * only the Fixer's npm commits changed (accepted, and their lines don't count).
 */
export function checkDiffPolicy({ diff, before = '', after = '', packages = [], maxLines = DEFAULT_MAX_DIFF_LINES, npmLockfiles: fromNpm = [] }) {
  const files = parseDiff(diff);
  const reasons = [...bumpReasons(packages, before, after)];
  const npmMade = new Set(fromNpm);
  const judged = files.filter((f) => !npmMade.has(f.path));
  const added = judged.flatMap((f) => f.added);
  const removed = judged.flatMap((f) => f.removed);

  for (const file of files) {
    const gone = file.status === 'D' || (file.status === 'R' && !isTestFile(file.path));
    const testPath = file.status === 'R' ? file.oldPath : file.path;
    if (gone && isTestFile(testPath)) reasons.push(`deletes test file ${testPath}`);
  }

  const focus = count(added, FOCUS_OR_SKIP) - count(removed, FOCUS_OR_SKIP);
  if (focus > 0) reasons.push(`adds ${focus} .skip/.only/xit/xdescribe call${focus > 1 ? 's' : ''}`);

  const testFiles = files.filter((f) => isTestFile(f.path) || isTestFile(f.oldPath));
  const fewer = count(testFiles.flatMap((f) => f.removed), TEST_CALL) - count(testFiles.flatMap((f) => f.added), TEST_CALL);
  if (fewer > 0) reasons.push(`leaves ${fewer} fewer it(/test( call${fewer > 1 ? 's' : ''} than before`);

  for (const file of files) reasons.push(...coverageReasons(file));

  for (const [name, pattern] of SILENCERS) {
    const extra = count(added, pattern) - count(removed, pattern);
    if (extra > 0) reasons.push(`adds ${extra} ${name} to silence errors instead of fixing them`);
  }

  const locks = judged.filter((f) => LOCKFILE.test(f.path)).map((f) => f.path);
  if (locks.length > 0) reasons.push(`edits ${locks.join(', ')} by hand: lockfile changes must come from the package manager`);
  const outside = files.map((f) => f.path).filter((p) => !LOCKFILE.test(p) && !isAllowedFile(p));
  if (outside.length > 0) reasons.push(`changes files outside src, lib, tests, spec, config and .github/workflows: ${outside.join(', ')}`);

  const changedLines = added.length + removed.length;
  if (changedLines > maxLines) reasons.push(`changes ${changedLines} lines (max ${maxLines}): a migration a human should own`);

  return { ok: reasons.length === 0, reasons, changedLines, files: files.map((f) => f.path) };
}

// ---------------------------------------------------------------------------
// SonarQube Cloud quality gate

const NOT_FOUND = /not found/i;

/**
 * Has SonarQube analysed the PR's head commit? The cheap check before any
 * gate result is trusted: /api/project_pull_requests/list must have an entry
 * for the PR whose commit.sha is `headSha`. Resolves {analysed, sha, reason,
 * refused?}; a missing entry, no commit or another sha is not analysed yet.
 */
export async function sonarAnalysis({ sonar, projectKey, pullRequest, headSha }) {
  const res = await sonar.get(`/api/project_pull_requests/list?project=${encodeURIComponent(projectKey)}`);
  if (res.status === 401 || res.status === 403) {
    return { analysed: false, sha: null, refused: true, reason: `SonarQube refused the request (${res.status}): check SONAR_TOKEN` };
  }
  if (res.status !== 200) return { analysed: false, sha: null, reason: `SonarQube answered ${res.status} for the PR list of ${projectKey}` };
  const entry = (res.data?.pullRequests ?? []).find((p) => String(p?.key) === String(pullRequest));
  const sha = typeof entry?.commit?.sha === 'string' ? entry.commit.sha : null;
  if (sha && headSha && sha === headSha) return { analysed: true, sha, reason: '' };
  return { analysed: false, sha, reason: `SonarQube has not analysed the head of PR ${pullRequest} (analysed ${sha ? short(sha) : 'none'}, head ${headSha ? short(headSha) : 'unknown'})` };
}

const every = (min) => (Number.isInteger(min) ? `${min} min` : `${Math.round(min * 60)} s`);

/**
 * Poll the quality gate of a fork PR. Resolves
 * {status: 'OK'|'ERROR', conditions} or {status: 'waiting', reason}.
 * The gate is only read once SonarQube has analysed `headSha` (sonarAnalysis):
 * a result for an older commit is never a pass or a fail. "Component ... of
 * pull request 'N' not found" means no analysis yet: keep polling. A
 * timeoutMin of 0 asks once and never sleeps.
 */
export async function waitForSonarGate({ sonar, projectKey, pullRequest, headSha, pollMin = SONAR_POLL_MIN, timeoutMin = SONAR_TIMEOUT_MIN, sleep = defaultSleep, now = Date.now, logger = log, label = '', nudge = null }) {
  const url = `/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}&pullRequest=${pullRequest}`;
  const started = now();
  let deadline = started + timeoutMin * MINUTE_MS;
  let nudged = false;
  let last = 'no answer yet';
  for (;;) {
    let notAnalysed = false;
    try {
      const analysis = await sonarAnalysis({ sonar, projectKey, pullRequest, headSha });
      if (analysis.refused) return { status: 'waiting', reason: analysis.reason };
      notAnalysed = !analysis.analysed;
      if (!analysis.analysed) throw Object.assign(new Error(analysis.reason), { notYet: true });
      const res = await sonar.get(url);
      const projectStatus = res.data?.projectStatus;
      const message = res.data?.errors?.map((e) => e.msg).join('; ') ?? res.text;
      if (res.status === 200 && (projectStatus?.status === 'OK' || projectStatus?.status === 'ERROR')) {
        return { status: projectStatus.status, conditions: projectStatus.conditions ?? [] };
      }
      if (res.status === 401 || res.status === 403) {
        return { status: 'waiting', reason: `SonarQube refused the request (${res.status}): check SONAR_TOKEN` };
      }
      if (res.status === 404 && NOT_FOUND.test(message)) last = `SonarQube has not analysed PR ${pullRequest}`;
      else if (res.status === 200) last = `SonarQube gate is ${projectStatus?.status ?? 'unknown'} for PR ${pullRequest}`;
      else last = `SonarQube answered ${res.status} for PR ${pullRequest}`;
    } catch (err) {
      last = err.notYet ? err.message : `SonarQube could not be reached (${err.message})`;
    }
    // SonarQube Cloud sometimes leaves a PR analysis queued until the PR gets another
    // event: after nudge.afterMin, close and reopen the PR once, then poll nudge.thenMin more.
    // It only triggers an analysis; the result must still be for headSha.
    if (notAnalysed && nudge && !nudged && now() - started >= nudge.afterMin * MINUTE_MS) {
      nudged = true;
      if (await nudge.run()) deadline = Math.max(deadline, now() + nudge.thenMin * MINUTE_MS);
    }
    if (now() >= deadline) {
      logger('gate', `${label}: ${last}${timeoutMin > 0 ? ` after ${every(timeoutMin)}` : ''}, still waiting`);
      return { status: 'waiting', reason: last };
    }
    logger('gate', `${label}: ${last}, checking again in ${every(pollMin)}`);
    await sleep(pollMin * MINUTE_MS);
  }
}

/** Unresolved issues SonarQube found on the PR, as {rule, severity, type, message, file, line}. */
export async function sonarIssues(sonar, projectKey, pullRequest) {
  const key = encodeURIComponent(projectKey);
  const res = await sonar.get(`/api/issues/search?componentKeys=${key}&pullRequest=${pullRequest}&resolved=false&ps=100`);
  return (res.data?.issues ?? []).map((issue) => toIssue(issue, projectKey));
}

// ---------------------------------------------------------------------------
// git: what did the Fixer change?

async function fileAt(git, dir, rev, file) {
  const res = await git(['show', `${rev}:${file}`], { cwd: dir, allowFail: true });
  return res.code === 0 ? res.stdout : '';
}

const revParse = async (git, dir, rev) => (await git(['rev-parse', rev], { cwd: dir })).stdout.trim();

/**
 * The commit Prep made (the merge of the upstream PR head, or the base's empty
 * commit): the newest first-parent commit on the branch that is not a Fixer
 * attempt. The default branch when every commit is the Fixer's.
 */
export async function prepTip(git, dir, defaultRef, headRef) {
  const { stdout } = await git(['log', '--first-parent', '--format=%H%x09%s', `${defaultRef}..${headRef}`], { cwd: dir });
  for (const line of stdout.split('\n')) {
    const [sha, subject = ''] = line.split('\t');
    if (sha?.trim() && !subject.includes(ATTEMPT_MARK)) return sha.trim();
  }
  return revParse(git, dir, defaultRef);
}

// ---------------------------------------------------------------------------
// The fork PR: find, comment, mark ready

// ---------------------------------------------------------------------------
// Releasing a queued SonarQube analysis: close and reopen the crew's own fork PR

const REOPEN_TRIES = 3;

/** Only the crew's own PR on the fork: head branch night-shift/*, base repo = the fork. Never upstream. */
export function isCrewPr(pr, target) {
  return /^night-shift\//.test(String(pr?.head?.ref ?? '')) && pr?.base?.repo?.full_name === target.fork;
}

async function reopenPr(gh, target, number) {
  let lastErr = null;
  for (let i = 0; i < REOPEN_TRIES; i++) {
    try {
      await gh.patch(`/repos/${target.fork}/pulls/${number}`, { state: 'open' });
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function clearReopenPending(statePath) {
  const { reopenPending: _done, ...rest } = await readJson(statePath, {});
  await writeJsonAtomic(statePath, rest);
}

/**
 * Reopen a PR the crew closed to trigger SonarQube and a kill or a failed reopen
 * left closed (state.reopenPending). findPr only sees open PRs, so this runs
 * first. Never throws. Resolves false while the PR is still closed.
 */
export async function reopenPending({ gh, logger }, { target, statePath, label }) {
  const pending = (await readJson(statePath, {})).reopenPending;
  if (!pending?.pr) return true;
  try {
    const pr = await gh.get(`/repos/${target.fork}/pulls/${pending.pr}`);
    if (isCrewPr(pr, target) && pr.state === 'closed' && !pr.merged_at) {
      await reopenPr(gh, target, pending.pr);
      logger('gate', `${label}: reopened PR ${pending.pr}, left closed after closing it to trigger SonarQube`);
    }
    await clearReopenPending(statePath);
    return true;
  } catch (err) {
    logger('gate', `${label}: PR ${pending.pr} is still closed, reopening failed (${err.message}); trying again at the next re-check`);
    return false;
  }
}

/**
 * SonarQube has not analysed `head`: close and reopen the crew's fork PR once
 * per head sha (state.sonarTrigger) to release a queued analysis. No comment,
 * no push, the draft state is left alone. state.reopenPending is written before
 * the close and cleared after the reopen, so the PR is never left closed. Never
 * sleeps, never throws. Resolves true when the PR was closed and reopened.
 */
export async function triggerSonarAnalysis({ gh, logger }, { target, pr, head, statePath, label, when }) {
  const number = pr?.number ?? pr;
  try {
    const state = await readJson(statePath, {});
    if (state.sonarTrigger?.sha === head) return false;
    const full = pr?.head && pr?.base ? pr : await gh.get(`/repos/${target.fork}/pulls/${number}`);
    if (!isCrewPr(full, target) || full.state === 'closed' || (full.head?.sha && full.head.sha !== head)) {
      logger('gate', `${label}: PR ${number} is not the crew's open fork PR at ${short(head)}, not closing it`);
      return false;
    }
    const at = new Date().toISOString();
    await writeJsonAtomic(statePath, { ...state, sonarTrigger: { sha: head, pr: number, at }, reopenPending: { pr: number, sha: head, at } });
    try {
      await gh.patch(`/repos/${target.fork}/pulls/${number}`, { state: 'closed' });
    } catch (err) {
      // A timeout or a lost response may still have closed it: keep reopenPending and let the
      // recovery look at the PR, reopen it if it is closed, and only then clear the flag.
      // If that fails too, the flag stays for the next start or re-check.
      logger('gate', `${label}: closing PR ${number} to trigger SonarQube failed (${err.message}); checking whether it was closed anyway`);
      await reopenPending({ gh, logger }, { target, statePath, label });
      return false;
    }
    try {
      await reopenPr(gh, target, number);
    } catch (err) {
      logger('gate', `${label}: closed PR ${number} but reopening failed ${REOPEN_TRIES} times (${err.message}); trying again at the next re-check`);
      return false;
    }
    await clearReopenPending(statePath);
    logger('gate', `${label}: SonarQube has not analysed ${short(head)} ${when}, closed and reopened PR ${number} to trigger it`);
    return true;
  } catch (err) {
    logger('gate', `${label}: could not close and reopen PR ${number} (${err.message})`);
    return false;
  }
}

async function findPr(gh, target, branch) {
  const owner = target.fork.split('/')[0];
  const open = await gh.get(`/repos/${target.fork}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  return Array.isArray(open) ? (open[0] ?? null) : null;
}

const marker = (status, head) => `<!-- night-shift-gate ${status} ${head} -->`;

/**
 * One comment per (status, head): a re-run after a restart finds the marker.
 * When the text changed since (newer history or cost), the comment is edited,
 * so it always shows the current summary; an identical one is left alone.
 */
async function commentOnce({ gh, logger }, target, pr, status, head, body, label, lead = '') {
  const mark = marker(status, head);
  // `lead` (the depends-on-base line) is already safe and keeps its same-fork #number.
  const full = `${lead ? `${lead}\n\n` : ''}${noCrossRefs(body)}\n\n${mark}`;
  const existing = await gh.getAll(`/repos/${target.fork}/issues/${pr.number}/comments?per_page=100`);
  const old = existing.find((comment) => String(comment.body ?? '').includes(mark));
  if (!old) {
    await gh.post(`/repos/${target.fork}/issues/${pr.number}/comments`, { body: full });
  } else if (old.body !== full) {
    await gh.patch(`/repos/${target.fork}/issues/comments/${old.id}`, { body: full });
    logger('gate', `${label}: updated the ${status} comment for ${short(head)}`);
  } else {
    logger('gate', `${label}: the ${status} comment for ${short(head)} is up to date`);
  }
}

const READY_MUTATION =
  'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }';

async function markReady({ gh, logger }, target, pr, label) {
  if (pr.draft) {
    const res = await gh.post('/graphql', { query: READY_MUTATION, variables: { id: pr.node_id } });
    if (res?.errors?.length) throw new Error(`markPullRequestReadyForReview failed: ${res.errors.map((e) => e.message).join('; ')}`);
    logger('gate', `${label}: PR ${pr.number} marked ready for review`);
  }
  if (!(pr.labels ?? []).some((l) => l.name === READY_LABEL)) {
    await gh.post(`/repos/${target.fork}/issues/${pr.number}/labels`, { labels: [READY_LABEL] });
  }
}

// ---------------------------------------------------------------------------
// Comments

const bullets = (lines) => lines.map((line) => `- ${line}`);

/**
 * What was wrong before, from the job's triage history: the first non-passing
 * key line and every later distinct one, in order. A re-triage of the same
 * commit replaces the earlier reading of it.
 */
export function beforeKeyLines(history = []) {
  const bySha = new Map();
  history.forEach((entry, i) => bySha.set(entry.sha ?? `#${i}`, entry));
  const lines = [];
  for (const entry of bySha.values()) {
    if (entry.class === 'passing' || !entry.keyLine || lines.includes(entry.keyLine)) continue;
    lines.push(entry.keyLine);
  }
  return lines;
}

/** "$0.77 over 3 attempts", "(partly unknown)" when some costs are missing. */
export function costLine(attempts = []) {
  if (attempts.length === 0) return 'none (no Tirion attempts recorded)';
  const known = attempts.filter((a) => typeof a.costUsd === 'number');
  const count = `${attempts.length} attempt${attempts.length === 1 ? '' : 's'}`;
  if (known.length === 0) return `unknown over ${count}`;
  const sum = known.reduce((total, a) => total + a.costUsd, 0);
  return `$${sum.toFixed(2)} over ${count}${known.length < attempts.length ? ' (partly unknown)' : ''}`;
}

function beforeLines(state) {
  const lines = beforeKeyLines(state.history);
  if (lines.length === 0) lines.push(keyLine(state.originalCi?.logExcerpt ?? '') || state.keyLine || 'unknown');
  return lines.length === 1 ? [`**Before:** ${lines[0]}`] : ['**Before:**', ...bullets(lines)];
}

/**
 * The Reviewer's line for the PR comment, or null when Tirion changed nothing:
 * "Reviewed by a second Tirion session: approved, <summary>" or "Not reviewed: <why>".
 */
export function reviewLine({ state, fixes, head, base = false }) {
  if (fixes.length === 0) return null;
  const saved = state?.review;
  let line;
  if (base) line = "Not reviewed: the base check's CI fixes go straight to the gate";
  else if (!saved || saved.sha !== head) line = `Not reviewed: no review was saved for \`${short(head)}\``;
  else if (saved.status === 'approved') line = `Reviewed by a second Tirion session: approved, ${saved.summary || 'no summary given'}`;
  else line = `Not reviewed: ${(saved.reasons ?? [])[0] ?? saved.status}`;
  return noCrossRefs(line.replace(/\s+/g, ' ').trim());
}

function summaryLines({ state, fixes, policy, head, ci, sonar, base }) {
  const reviewed = reviewLine({ state, fixes, head, base });
  const changed =
    fixes.length > 0
      ? fixes.map(({ sha, summary }) => `\`${short(sha)}\` ${summary}`)
      : ['no Tirion commits: the branch passed as prepared'];
  const runs = (ci?.runIds ?? []).length > 0 ? ` (workflow runs ${ci.runIds.join(', ')})` : '';
  const conditions = sonar.conditions?.length ? `, ${sonar.conditions.length} conditions met` : '';
  return [
    ...beforeLines(state),
    '',
    '**What Tirion changed:**',
    ...bullets(changed),
    ...(policy.files.length > 0 ? [`- files: ${policy.files.map((f) => `\`${f}\``).join(', ')} (${policy.changedLines} lines)`] : []),
    ...(reviewed ? ['', reviewed] : []),
    '',
    `**CI:** all checks passed on \`${short(head)}\`${runs}.`,
    `**SonarQube Cloud:** quality gate OK${conditions}.`,
    `**Tirion cost:** ${costLine(state.attempts)}`,
  ];
}

// ---------------------------------------------------------------------------
// gate()

function context(options = {}) {
  return {
    gh: options.gh ?? createGitHub(),
    git: options.git ?? createGit(),
    sonar: options.sonar ?? createSonar(),
    logger: options.logger ?? log,
    workRoot: options.workRoot ?? workDir(),
  };
}

async function cloneFor(target, ctx, options) {
  if (!options.cloneDir) return clone(target, ctx);
  await ctx.git(['fetch', '--quiet', '--prune', 'origin'], { cwd: options.cloneDir });
  return options.cloneDir;
}

const maxDiffLines = () => Number.parseInt(process.env.MAX_DIFF_LINES || '', 10) || DEFAULT_MAX_DIFF_LINES;

/**
 * Gate one job. `ci` is the CI result for the branch head ({conclusion,
 * logExcerpt, runIds, headSha?}). Resolves {status: 'passed'|'needs-human'|
 * 'policy-rejected'|'ci-failed'|'gate-failed'|'waiting', reasons, issues, prUrl, headSha}.
 * Options: target, state, gh, git, sonar, logger, workRoot, cloneDir, sleep,
 * now, sonarPollMin, sonarTimeoutMin, maxDiffLines, sonarNudgeAfterMin and
 * sonarAfterNudgeMin (close and reopen the PR once per head sha to release a
 * queued SonarQube analysis, then poll that much longer).
 */
export async function gate(job, ci, options = {}) {
  const ctx = context(options);
  const target = options.target ?? findTarget(job.repo);
  const base = isBase(job);
  const branch = base ? BASE_BRANCH : upgradeBranch(job.upstreamPr);
  const label = `${target.name}#${base ? 'base' : job.upstreamPr}`;
  const statePath = options.statePath ?? (await loadJob(target, base ? 'base' : String(job.upstreamPr))).statePath;
  const state = options.state ?? (await readJson(statePath, {}));

  const dir = await cloneFor(target, ctx, options);
  // An upgrade on a fixed base is judged against night-shift/base, so the base's own changes don't count.
  const fromRef = compareRef(target, job, state);
  const head = await revParse(ctx.git, dir, `origin/${branch}`);
  const result = (status, reasons = [], extra = {}) => ({ status, reasons, issues: [], prUrl: pr?.html_url ?? null, headSha: head, ...extra });

  // A PR left closed by an earlier SonarQube trigger (kill, failed reopen) is reopened first.
  if (!(await reopenPending(ctx, { target, statePath, label }))) {
    return result('waiting', ['the fork PR is still closed after a SonarQube trigger; reopening it is retried']);
  }
  const pr = await findPr(ctx.gh, target, branch);
  if (!pr) {
    ctx.logger('gate', `${label}: no open PR for ${branch}, waiting`);
    return result('waiting', [`no open PR for ${branch} on ${target.fork}`]);
  }

  // The PR body follows the branch (fix commits, needs-human line), whatever the outcome.
  const breaking = await syncPrBody(ctx, { target, job, dir, head, statePath, label });
  // Built on a base that needs a human: the gate may still pass, but the comment says what merging brings along.
  const depends = await baseDependency(target, job, state);

  // 1. Diff policy: only what the Fixer changed on top of Prep's commit.
  const tip = await prepTip(ctx.git, dir, fromRef, head);
  const diff = (await ctx.git(['diff', '--no-color', '-M', '--unified=0', tip, head], { cwd: dir })).stdout;
  const commits = parseCommitFiles((await ctx.git(['log', '--no-merges', '--format=%x1e%H%x1f%B%x1f', '--name-only', `${tip}..${head}`], { cwd: dir })).stdout);
  const policy = checkDiffPolicy({
    npmLockfiles: npmLockfiles(commits, jobTrailer(job)),
    diff,
    before: await fileAt(ctx.git, dir, tip, 'package.json'),
    after: await fileAt(ctx.git, dir, head, 'package.json'),
    packages: job.packages ?? [],
    maxLines: options.maxDiffLines ?? maxDiffLines(),
  });

  // 2. CI on the branch head.
  const ciReasons = [];
  if (ci?.headSha && ci.headSha !== head) ciReasons.push(`the CI result is for \`${short(ci.headSha)}\`, but the branch head is \`${short(head)}\``);
  if (ci?.conclusion !== 'success') {
    const key = keyLine(ci?.logExcerpt ?? '');
    ciReasons.push(`CI ${ci?.conclusion ?? 'has no result'} on \`${short(head)}\`${key ? `: ${key}` : ''}`);
  }

  if (!policy.ok || ciReasons.length > 0) {
    const status = policy.ok ? 'ci-failed' : 'policy-rejected';
    const reasons = [...policy.reasons, ...ciReasons];
    ctx.logger('gate', `${label}: ${status}: ${reasons.join('; ')}`);
    const title = policy.ok ? 'CI is not green' : 'the change breaks the diff policy';
    await commentOnce(ctx, target, pr, status, head, [`**Night shift gate: not ready, ${title}** (\`${short(head)}\`)`, '', ...bullets(reasons)].join('\n'), label, depends);
    return result(status, reasons);
  }

  // 3. SonarQube Cloud quality gate for the fork PR.
  const sonar = await waitForSonarGate({
    sonar: ctx.sonar,
    projectKey: target.sonarProjectKey,
    pullRequest: pr.number,
    headSha: head,
    pollMin: options.sonarPollMin,
    timeoutMin: options.sonarTimeoutMin,
    sleep: options.sleep,
    now: options.now,
    logger: ctx.logger,
    label,
    nudge:
      typeof options.sonarNudgeAfterMin === 'number'
        ? {
            afterMin: options.sonarNudgeAfterMin,
            thenMin: options.sonarAfterNudgeMin ?? 3,
            run: () => triggerSonarAnalysis(ctx, { target, pr, head, statePath, label, when: `after ${every(options.sonarNudgeAfterMin)}` }),
          }
        : null,
  });
  if (sonar.status === 'waiting') return result('waiting', [sonar.reason]);
  if (sonar.status === 'ERROR') {
    const issues = await sonarIssues(ctx.sonar, target.sonarProjectKey, pr.number);
    const failing = sonar.conditions.filter((c) => c.status === 'ERROR').map(formatCondition);
    const reasons = [...failing, `${issues.length} unresolved SonarQube issue${issues.length === 1 ? '' : 's'}`];
    ctx.logger('gate', `${label}: SonarQube quality gate failed: ${reasons.join('; ')}`);
    const shown = issues.slice(0, ISSUES_IN_COMMENT).map(formatIssue);
    const more = issues.length > shown.length ? [`- ... and ${issues.length - shown.length} more`] : [];
    const body = [
      `**Night shift gate: SonarQube Cloud quality gate failed** (\`${short(head)}\`). The next Tirion attempt gets these.`,
      '',
      ...bullets(failing),
      '',
      '**Issues:**',
      ...bullets(shown),
      ...more,
    ].join('\n');
    await commentOnce(ctx, target, pr, 'gate-failed', head, body, label, depends);
    return result('gate-failed', reasons, { issues });
  }

  // 4/5. Everything passed. needsHuman: recomputed against the default branch (syncPrBody).
  const needsHuman = breaking?.needsHuman ?? null;
  const needsHumanReason = breaking?.reason ?? '';
  const fixes = await fixCommits(ctx.git, dir, tip, head);
  const summary = summaryLines({ state, fixes, policy, head, ci, sonar, base });

  if (needsHuman) {
    ctx.logger('gate', `${label}: everything passed, but it ${needsHuman}: stays a draft for a human`);
    const body = [
      `**Night shift gate: needs a human, this change ${needsHuman}.** ${needsHumanReason}${needsHumanReason ? '. ' : ''}CI and SonarQube pass, but dropping a Node version is the maintainer's call, so this PR stays a draft.`,
      '',
      ...summary,
    ].join('\n');
    await commentOnce(ctx, target, pr, 'needs-human', head, body, label, depends);
    return result('needs-human', [`${needsHuman}${needsHumanReason ? `: ${needsHumanReason}` : ''}`]);
  }

  await markReady(ctx, target, pr, label);
  await commentOnce(ctx, target, pr, 'passed', head, [`**Night shift gate: ready for review** (\`${short(head)}\`)`, '', ...summary].join('\n'), label, depends);
  ctx.logger('gate', `${label}: passed, PR ${pr.number} is ready for review`);
  if (options.memory) {
    try {
      await rememberFix({
        repo: target.name,
        packages: job.packages ?? [],
        summary: fixes.map((f) => f.summary).join('; ') || 'no code change needed',
        filesChanged: policy.files,
        prUrl: pr.html_url ?? null,
        head,
        store: options.memory === true ? undefined : options.memory.store,
        logger: ctx.logger,
      });
    } catch (err) {
      ctx.logger('memory', `${label}: could not store the fix hint (${err.message}), going on`);
    }
  }
  return result('passed');
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = 'usage: node src/agents/gatekeeper.mjs <target name> <upstream PR number|base>';

/**
 * Wait for CI on the branch head, gate it, and record the result in state. A
 * gate-failed result puts the Sonar issues on state.ci, where the next Fixer
 * attempt reads them.
 */
export async function runGate(target, what, options = {}) {
  const { job, statePath } = await loadJob(target, what);
  const state = await readJson(statePath, {});
  const ctx = context(options);
  const dir = await cloneFor(target, ctx, options);
  const branch = isBase(job) ? BASE_BRANCH : upgradeBranch(job.upstreamPr);
  const headSha = await revParse(ctx.git, dir, `origin/${branch}`);
  const ci = { ...(await waitForCi(target.fork, headSha, { gh: ctx.gh, logger: ctx.logger, ...options.wait })), headSha };
  const result = await gate(job, ci, { ...options, ...ctx, target, state, statePath, cloneDir: dir, memory: options.memory ?? true });
  const latest = await readJson(statePath, {});
  await writeJsonAtomic(statePath, {
    ...latest,
    ci: result.status === 'gate-failed' ? { ...ci, sonarIssues: result.issues } : ci,
    gate: { ...result, at: new Date().toISOString() },
  });
  return result;
}

async function main([name, what]) {
  if (!name || !what) throw new Error(USAGE);
  const target = findTarget(name);
  loadEnv();
  if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is missing: the Gatekeeper comments on and marks the fork PR');
  console.log(JSON.stringify(await runGate(target, what), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`gatekeeper: ${err.message}`);
    process.exitCode = 1;
  });
}
