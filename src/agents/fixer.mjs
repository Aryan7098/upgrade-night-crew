// Fixer: the hand-off from Omega to Tirion.
//
// fix(job, ci, attempt, lessons) runs one attempt for a prepped job:
//   1. a git worktree of night-shift/pr-<n> (or night-shift/base) at
//      work/wt/<name>-<n>; if the branch already has this attempt's commit, go to 4
//   2. Tirion headless in that worktree, run the way Omega cookbook 52 runs a CLI
//      as a subagent: CommandSubagentRunner + createShellSubagentProfile in a
//      LocalSandbox with inheritEnv:false, so no token reaches Tirion
//   3. read result-json and the reply's last ```json block (the git diff decides
//      what changed): exit 75/130/143 -> retry-later, exit 1 or no change -> gave-up,
//      any refused permission (shell, network, outside the workspace, protected
//      content, "needs a person") -> refused (an attempt; its edits are dropped),
//      a CLI usage error or a missing tirion binary -> config-error (not an attempt)
//   4. lockfiles Tirion edited are restored; when package.json's dependencies
//      changed, npm regenerates package-lock.json (--package-lock-only, no scripts)
//   5. commit "fix: make <package> <to> work (night-shift attempt <n>)", then the
//      lockfile as its own commit (Night-Shift-Lockfile: npm), push both
// A fix that drops a Node version (CI matrix or package.json engines) is not a
// plain fix: it gets needsHuman in state and a line on top of the draft PR.
//
//   node src/agents/fixer.mjs <name> <upstreamPr|base>

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from '@future-agi/omega-core';

import { loadEnv } from '../env.mjs';
import { createGit } from '../git.mjs';
import { createGitHub } from '../github.mjs';
import { log } from '../log.mjs';
import { loadGuidance } from '../memory.mjs';
import { noCrossRefs } from '../refs.mjs';
import { formatIssue } from '../sonar.mjs';
import { queuePath, readJson, writeJsonAtomic } from '../state.mjs';
import { assertCrewBranch } from '../targets.mjs';
import { BASE_BRANCH, baseStatePath, clone, upgradeBranch, upgradeStatePath, workDir } from './prep.mjs';
import { findTarget } from './scout.mjs';

const BODY_MAX_BYTES = 6 * 1024;
const REASON_MAX_CHARS = 1000;
const DEFAULT_TIMEOUT_MIN = 30;
const RETRY_LATER_EXITS = new Map([
  [75, 'provider unavailable'],
  [130, 'interrupted'],
  [143, 'terminated'],
]);
// Host variables Tirion needs to find its own sign-in and settings. None of
// them is a token; GITHUB_TOKEN and SONAR_TOKEN never reach it.
const TIRION_HOST_ENV = [
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'SystemRoot',
  'SystemDrive',
  'ComSpec',
  'PATHEXT',
  'HOMEDRIVE',
  'HOMEPATH',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'LANG',
];

// The Claude plan provider has no --output-schema, so the task asks for a
// ```json block at the end of the reply instead.
export const REPLY_INSTRUCTION =
  'When you are done, end your reply with one fenced ```json block: {"changed": boolean, "summary": string, "confidence": "low"|"medium"|"high"}';
const FALLBACK_SUMMARY_CHARS = 300;
const JSON_BLOCK = /```json[^\S\n]*\r?\n([\s\S]*?)```/gi;
const CONFIDENCE = new Set(['low', 'medium', 'high']);
function cliErrorLine(text) {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (raw.trim().startsWith('error: cli:')) return raw.trim();
  }
  return null;
}
// Every permission Tirion was refused (any mode), in order.
function refusedPermissionLines(text) {
  const lines = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('permission:') && line.includes('denied')) lines.push(line);
    else if (line.includes('non-interactive prompt requested permission') || line.includes('This permission needs a person to choose')) lines.push(line);
  }
  return lines;
}
// Follow-up lines that name no tool: "permission: denied once: ...", "error: non-interactive prompt requested permission".
const GENERIC_REFUSAL = /(?:^permission:\s*denied\b)|(?:non-interactive prompt requested permission)/i;

/**
 * The refused permission to report, or null: the first refusal that names a
 * tool (shell, grep outside the workspace, protected content...), else the
 * first generic follow-up line.
 */
function refusedPermissionLine(texts) {
  const refused = texts.flatMap(refusedPermissionLines);
  return refused.find((line) => !GENERIC_REFUSAL.test(line)) ?? refused[0] ?? null;
}

/**
 * The only tools Tirion may use in the Fixer (repeated --allow-tool): read,
 * search, edit and code-graph tools. No shell, no network, no delegation; the
 * Fixer does all git. --access workspace allows edits inside the -C worktree;
 * anything else asks, and fail-on-ask ends the run: status 'refused', a counted
 * attempt whose edits are dropped. Every "permission:" line Tirion prints is
 * copied into the night log.
 */
export const TIRION_ALLOWED_TOOLS = Object.freeze([
  'list_dir',
  'tree_view',
  'read_slice',
  'diff_context',
  'json_inspect',
  'resolve_edit_failure',
  'grep',
  'glob',
  'apply_patch',
  'write_file',
  'repo_map',
  'code_body_search',
  'decl_search',
  'definition_search',
  'reference_search',
  'symbol_overview',
  'symbol_outline',
  'caller_trace',
  'callee_trace',
  'symbol_at',
  'load_tool_schema',
  'invoke_deferred_tool',
  'read_tool_output',
]);

/** Every "permission: ..." line in Tirion's output, stderr first, trimmed. */
export function permissionLines(stderr, stdout) {
  return [String(stderr ?? ''), String(stdout ?? '')].flatMap((text) =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('permission:')),
  );
}
// "tirion: ... $0.19, session ...": the summary line, when result-json has no cost.
const COST_LINE = /^tirion:.*?\$(\d+(?:\.\d+)?),\s*session/m;
export const NO_PROTECTED_RULE = 'Never edit .npmrc, .yarnrc*, CI secrets or other files that make npm run code or grant access; if the fix needs that, stop and say so.';
export const NO_SHELL_RULE = 'You have no shell. Do not try to run git, npm or tests; only read and edit files. CI will test your change.';
export const STAY_INSIDE_RULE =
  'Only read and search inside this folder. Never look in the npm cache, home folder or any other path outside it: that ends your run.';
export const NO_LOCKFILE_RULE = 'Never edit package-lock.json or any lockfile. Change package.json only; npm regenerates the lockfile after you finish.';
// Lockfiles a package manager writes; Tirion's edits to them are undone.
const LOCKFILE_NAMES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']);
const isLockfile = (file) => LOCKFILE_NAMES.has(path.posix.basename(String(file).replaceAll('\\', '/')));
export const NPM_LOCKFILE = 'package-lock.json';
export const LOCKFILE_TRAILER = 'Night-Shift-Lockfile: npm';
export const NPM_LOCK_ARGS = Object.freeze(['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']);
const NPM_TIMEOUT_MS = 5 * 60_000;
// package.json sections whose change makes npm rewrite the lockfile.
const LOCK_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies', 'overrides'];
const NOT_FOUND = /\bENOENT\b|command not found|is not recognized as an internal or external command|cannot find the file/i;

const short = (sha) => String(sha).slice(0, 7);
const isBase = (job) => job.base === true || job.upstreamPr === 'base';
const jobLabel = (job) => `${job.repo}#${isBase(job) ? 'base' : job.upstreamPr}`;
const money = (usd) => (typeof usd === 'number' ? `$${usd.toFixed(2)}` : 'cost unknown');

/** Keep at most `max` UTF-8 bytes of text, marking the cut. */
export function trimBytes(text, max) {
  const value = String(text ?? '');
  if (Buffer.byteLength(value, 'utf8') <= max) return value;
  let cut = Buffer.from(value, 'utf8').subarray(0, max).toString('utf8');
  let end = cut.length;
  while (end > 0 && cut.charCodeAt(end - 1) === 0xfffd) end--;
  cut = cut.slice(0, end);
  return `${cut}\n[trimmed]`;
}

const fenced = (text) => ['```text', String(text ?? '').trim() || '(no log excerpt)', '```'].join('\n');

function packageChange({ name, from, to }) {
  return from && to ? `${name} from ${from} to ${to}` : name;
}

/** "fix: make chai 6.3.0 work (night-shift attempt 1)" or the base-fix message. */
export function commitMessage(job, attempt) {
  if (isBase(job)) return `ci: fix workflow (night-shift attempt ${attempt})`;
  const what = (job.packages ?? []).map(({ name, to }) => (to ? `${name} ${to}` : name)).join(' and ');
  return `fix: make ${what || 'the upgrade'} work (night-shift attempt ${attempt})`;
}

const attemptMarker = (attempt) => `(night-shift attempt ${attempt})`;

/**
 * The trailer on every Fixer commit, e.g. "Night-Shift-Job: barrelsby#729". An
 * upgrade branch built on night-shift/base inherits the base's "(night-shift
 * attempt N)" commits; the trailer says whose attempt a commit is.
 */
export const TRAILER_KEY = 'Night-Shift-Job';
export const jobTrailer = (job) => `${TRAILER_KEY}: ${jobLabel(job)}`;
const TRAILER_LINE = new RegExp(`^${TRAILER_KEY}:.*$`, 'gm');
const withoutTrailer = (text) => String(text ?? '').replace(TRAILER_LINE, '').trim();

function lessonsSection(lessons) {
  const list = (Array.isArray(lessons) ? lessons : [lessons]).map((l) => String(l ?? '').trim()).filter(Boolean);
  if (list.length === 0) return [];
  return ['Past fixes and reviewer feedback to follow:', ...list.map((lesson) => `- ${lesson}`), ''];
}

function sonarText(issues) {
  if (Array.isArray(issues)) return issues.map((issue) => `- ${formatIssue(issue)}`).join('\n');
  return String(issues);
}

// Earlier attempts that ended without a push, with why, so the next one avoids the same dead end.
const EARLIER_ENDINGS = {
  'gave-up': 'gave up',
  refused: 'was refused a permission',
  'npm-failed': 'npm could not update package-lock.json',
};
function earlierAttemptsSection(earlierAttempts, attempt) {
  if (attempt < 2 || !Array.isArray(earlierAttempts)) return [];
  const list = earlierAttempts
    .filter((a) => a && EARLIER_ENDINGS[a.status] && (a.reason || a.summary))
    .map((a) => `- attempt ${a.attempt} ${EARLIER_ENDINGS[a.status]}: ${String(a.reason || a.summary).trim()}`);
  if (list.length === 0) return [];
  return ['Earlier attempts (do not repeat what they tried):', ...list, ''];
}

function previousAttemptSection(ci, attempt) {
  if (attempt < 2) return [];
  if (Array.isArray(ci?.reviewReasons) && ci.reviewReasons.length > 0) {
    return ['A reviewer rejected the previous attempt:', ...ci.reviewReasons.map((reason) => `- ${reason}`), ''];
  }
  if (ci?.sonarIssues && (!Array.isArray(ci.sonarIssues) || ci.sonarIssues.length > 0)) {
    return ['SonarQube rejected it:', sonarText(ci.sonarIssues), ''];
  }
  if (Array.isArray(ci?.gateReasons) && ci.gateReasons.length > 0) {
    return ['The Gatekeeper rejected it:', ...ci.gateReasons.map((reason) => `- ${reason}`), ''];
  }
  return ['Your previous attempt still failed with:', fenced(ci?.logExcerpt), ''];
}

/**
 * Why a first attempt is here although CI passed: SonarQube's issues or the
 * Gatekeeper's reasons on `ci`, as {who, lines}, or null for a real CI failure.
 */
function gateRejection(ci) {
  const issues = ci?.sonarIssues;
  if (issues !== undefined && issues !== null && (!Array.isArray(issues) || issues.length > 0)) {
    return { who: 'SonarQube', lines: ['What SonarQube found:', sonarText(issues)] };
  }
  if (Array.isArray(ci?.gateReasons) && ci.gateReasons.length > 0) {
    return { who: 'the Gatekeeper', lines: ['Why the Gatekeeper rejected it:', ...ci.gateReasons.map((reason) => `- ${reason}`)] };
  }
  if (Array.isArray(issues) && ci?.conclusion === 'success') {
    return { who: 'SonarQube', lines: ['SonarQube listed no individual issues: a quality-gate condition (such as coverage on new code) failed.'] };
  }
  return null;
}

/**
 * The task Tirion gets. `ci` is the latest CI result ({logExcerpt}, or
 * {sonarIssues} when the quality gate sent the work back); `originalCi` is the
 * one that sent the job to the Fixer (defaults to `ci`); `earlierAttempts` is
 * the job's attempt history from state (gave-up reasons go into the task).
 */
export function buildTask({ job, ci, attempt = 1, lessons = [], originalCi = undefined, earlierAttempts = [] }) {
  const first = originalCi ?? ci;
  // Attempt 1 after a gate rejection: CI passed, so there is no failing log to show.
  const rejected = attempt < 2 ? gateRejection(ci) : null;
  if (isBase(job) && rejected) {
    return [
      `This repo's CI passes on the base branch, but ${rejected.who} rejected the base check. Fix what it found; keep the CI passing.`,
      '',
      ...rejected.lines,
      '',
      ...lessonsSection(lessons),
      ...earlierAttemptsSection(earlierAttempts, attempt),
      NO_SHELL_RULE,
      STAY_INSIDE_RULE,
      NO_LOCKFILE_RULE,
      '',
      REPLY_INSTRUCTION,
    ].join('\n');
  }
  if (isBase(job)) {
    return [
      "This repo's CI fails before any upgrade. Fix the CI so it runs on supported runners: here's the log:",
      fenced(first?.logExcerpt),
      '',
      "Prefer updating .github/workflows (current actions/checkout and actions/setup-node major versions, Node versions that the package's engines field and its dependencies support). Don't change source code unless the log requires it.",
      '',
      ...lessonsSection(lessons),
      ...earlierAttemptsSection(earlierAttempts, attempt),
      ...previousAttemptSection(ci, attempt),
      NO_SHELL_RULE,
      STAY_INSIDE_RULE,
      NO_LOCKFILE_RULE,
      '',
      REPLY_INSTRUCTION,
    ].join('\n');
  }
  const changes = (job.packages ?? []).map(packageChange).join(', ') || job.title;
  const opening = rejected
    ? [`This repo's CI passes after upgrading ${changes}, but ${rejected.who} rejected the upgrade. Fix what it found and keep the new version.`, '', ...rejected.lines, '']
    : [`This repo's CI fails after upgrading ${changes}. Make the code work with the new version.`, '', 'Here is the failing CI log:', fenced(first?.logExcerpt), ''];
  return [
    ...opening,
    "Here are the upgrade's release notes from the Dependabot PR:",
    trimBytes(job.body, BODY_MAX_BYTES).trim() || '(none)',
    '',
    ...lessonsSection(lessons),
    ...earlierAttemptsSection(earlierAttempts, attempt),
    ...previousAttemptSection(ci, attempt),
    'Rules:',
    '- Keep the new version: never revert or pin back the bump.',
    '- Never delete, skip or weaken tests.',
    '- Never add @ts-ignore, @ts-expect-error, eslint-disable or any-casts to hide errors.',
    '- Keep every Node version the package supports (the CI matrix and package.json "engines"). Drop one only if the log shows that is the only way, and say so in your summary.',
    '- Change as little as possible.',
    `- ${NO_PROTECTED_RULE}`,
    `- ${NO_LOCKFILE_RULE}`,
    `- ${NO_SHELL_RULE}`,
    `- ${STAY_INSIDE_RULE}`,
    '',
    REPLY_INSTRUCTION,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Breaking-change check: did the fix drop a Node version?

const NODE_KEYS = new Set(['node-version', 'node_version', 'node-versions', 'node']);
const VERSION = /(?<![\w.$])v?(\d{1,2})(?:\.(?:\d+|x|\*))*(?![\w])/g;

const indentOf = (line) => line.length - line.trimStart().length;
const withoutComment = (text) => {
  const at = text.indexOf('#');
  return at === -1 ? text : text.slice(0, at);
};
const isListItem = (line, minIndent) => indentOf(line) >= minIndent && line.trimStart().startsWith('-');

function addMajors(text, into) {
  for (const [, major] of withoutComment(String(text)).matchAll(VERSION)) into.add(Number(major));
}

/** Parse "node-version: 20" (optionally under a "- " item): {indent, value} or null. */
function nodeKeyOf(line) {
  const indent = indentOf(line);
  let rest = line.slice(indent).trimStart();
  if (rest.startsWith('-')) rest = rest.slice(1).trimStart();
  const colon = rest.indexOf(':');
  if (colon === -1) return null;
  const key = rest.slice(0, colon).trim();
  if (!NODE_KEYS.has(key)) return null;
  return { indent, value: rest.slice(colon + 1) };
}

/** Node majors a workflow file tests on: node-version/node keys, inline or as a list. */
export function nodeVersionsInWorkflow(text) {
  const majors = new Set();
  const lines = String(text ?? '').split(/\r?\n/);
  lines.forEach((line, index) => {
    const key = nodeKeyOf(line);
    if (!key) return;
    const rest = withoutComment(key.value).trim();
    if (rest !== '') {
      addMajors(rest, majors);
      return;
    }
    for (let next = index + 1; next < lines.length; next++) {
      if (!isListItem(lines[next], key.indent)) break;
      addMajors(lines[next].slice(indentOf(lines[next]) + 1), majors);
    }
  });
  return majors;
}

/** Lowest Node major an engines range admits (">= 18" -> 18), or null. */
export function enginesMinMajor(range) {
  if (typeof range !== 'string' || range.trim() === '') return null;
  const mins = range
    .split('||')
    .map((part) => /(\d+)/.exec(part)?.[1])
    .filter((major) => major !== undefined)
    .map(Number);
  return mins.length > 0 ? Math.min(...mins) : null;
}

function enginesNode(text) {
  try {
    return JSON.parse(text)?.engines?.node ?? null;
  } catch {
    return null;
  }
}

/**
 * Compare files before and after a fix. `before`/`after` map path -> text
 * ('' when absent). Returns {dropped: number[], reason} or null.
 */
export function droppedNodeVersions(before, after) {
  const dropped = new Set();
  const details = [];
  const workflows = Object.keys({ ...before, ...after }).filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
  const was = new Set();
  const now = new Set();
  for (const file of workflows) {
    for (const major of nodeVersionsInWorkflow(before[file])) was.add(major);
    for (const major of nodeVersionsInWorkflow(after[file])) now.add(major);
  }
  const removed = [...was].filter((major) => !now.has(major));
  if (removed.length > 0) {
    removed.forEach((major) => dropped.add(major));
    details.push(`CI matrix no longer tests Node ${removed.sort((a, b) => a - b).join(', ')}`);
  }
  if ('package.json' in before || 'package.json' in after) {
    const oldRange = enginesNode(before['package.json']);
    const newRange = enginesNode(after['package.json']);
    const oldMin = enginesMinMajor(oldRange);
    const newMin = enginesMinMajor(newRange);
    if (newMin !== null && (oldMin === null || newMin > oldMin)) {
      if (oldMin !== null) dropped.add(oldMin);
      details.push(`package.json engines.node "${oldRange ?? '(none)'}" -> "${newRange}"`);
    }
  }
  if (details.length === 0) return null;
  const versions = [...dropped].sort((a, b) => a - b);
  const label = versions.length > 0 ? `drops Node ${versions.join(', ')}` : `raises engines to Node ${enginesMinMajor(enginesNode(after['package.json']))}`;
  return { dropped: versions, needsHuman: label, reason: details.join('; ') };
}

// ---------------------------------------------------------------------------
// Worktree and git

async function fileAt(git, dir, rev, file) {
  const res = await git(['show', `${rev}:${file}`], { cwd: dir, allowFail: true });
  return res.code === 0 ? res.stdout : '';
}

/**
 * Does `headRev` drop a Node version compared with `baseRev` (the fork's
 * default branch)? Looks at every workflow and package.json that differs.
 */
export async function checkBreaking(git, dir, baseRev, headRev) {
  const { stdout } = await git(['diff', '--name-only', baseRev, headRev], { cwd: dir });
  const files = stdout.split('\n').map((f) => f.trim()).filter((f) => f === 'package.json' || /^\.github\/workflows\//.test(f));
  const before = {};
  const after = {};
  for (const file of files) {
    before[file] = await fileAt(git, dir, baseRev, file);
    after[file] = await fileAt(git, dir, headRev, file);
  }
  return droppedNodeVersions(before, after);
}

/** The Fixer's commits in baseRev..headRev, oldest first: [{sha, summary}]. */
export async function fixCommits(git, dir, baseRev, headRev) {
  const { stdout } = await git(['log', '--reverse', '--format=%H%x1f%s%x1f%b%x1e', `${baseRev}..${headRev}`], { cwd: dir });
  return stdout
    .split('\x1e')
    .map((entry) => entry.replace(/^\s+/, '').split('\x1f'))
    // The lockfile commit is npm's, not a fix.
    .filter(([sha, subject, body = '']) => sha && subject?.includes('(night-shift attempt ') && !body.includes(LOCKFILE_TRAILER))
    .map(([sha, subject, body = '']) => ({ sha, summary: shortSummary(withoutTrailer(body) || subject) }));
}

const SUMMARY_MAX_CHARS = 200;

/**
 * A one-line summary: the first sentence when it fits in `max` characters,
 * else the text cut at the last word boundary before `max` with "…". Never
 * cuts mid-word (unless a single word is longer than `max`).
 */
const SUMMARY_TRIM = new Set([',', ';', ':', '–', '—', '-']);

function trimSummaryTail(text) {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch.trim() !== '' && !SUMMARY_TRIM.has(ch)) break;
    end--;
  }
  return text.slice(0, end);
}

export function shortSummary(text, max = SUMMARY_MAX_CHARS) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const sentence = /^.+?[.!?](?=\s|$)/.exec(flat)?.[0];
  if (sentence && sentence.length <= max) return sentence;
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const at = cut.lastIndexOf(' ');
  return `${trimSummaryTail(at > 0 ? cut.slice(0, at) : cut.slice(0, max - 1))}…`;
}

async function changedFiles(git, dir, fromSha, sha) {
  const { stdout } = await git(['diff', '--name-only', `${fromSha}^`, sha], { cwd: dir });
  return stdout.split('\n').map((f) => f.trim()).filter(Boolean);
}

/**
 * This job's commits for this attempt, or null: {fix, lockfile} where lockfile
 * is npm's commit on top of the fix (null when there is none, e.g. a kill
 * between the two). Only commits in startRef..HEAD (startRef = what Prep built
 * the branch from, so inherited base commits are out) whose subject has the
 * attempt marker and whose trailer names this job.
 */
async function attemptCommit(git, wt, { attempt, tag, startRef }) {
  const { stdout } = await git(['log', '--format=%H%x1f%B%x1e', `${startRef}..HEAD`], { cwd: wt });
  const marker = attemptMarker(attempt);
  let lockfile = null;
  for (const entry of stdout.split('\x1e')) {
    const [sha, message = ''] = entry.replace(/^\s+/, '').split('\x1f');
    if (!sha?.trim()) continue;
    const lines = message.split('\n').map((l) => l.trim());
    if (!lines[0].includes(marker) || !lines.includes(tag)) continue;
    if (lines.includes(LOCKFILE_TRAILER)) lockfile ??= sha.trim();
    else return { fix: sha.trim(), lockfile };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lockfiles: never Tirion's, regenerated by npm when package.json's dependencies change

const porcelainPath = (line) => {
  const rest = line.slice(3);
  const arrow = rest.indexOf(' -> ');
  return (arrow === -1 ? rest : rest.slice(arrow + 4)).replace(/^"|"$/g, '');
};

/** Undo every lockfile change in the worktree (tracked: back to HEAD; new: deleted). Returns the paths. */
async function restoreLockfiles({ git }, wt) {
  const { stdout } = await git(['status', '--porcelain', '--untracked-files=all'], { cwd: wt });
  const restored = [];
  for (const line of stdout.split('\n').filter((l) => l.trim())) {
    const file = porcelainPath(line.replace(/\r$/, ''));
    if (!isLockfile(file)) continue;
    const tracked = (await git(['cat-file', '-e', `HEAD:${file}`], { cwd: wt, allowFail: true })).code === 0;
    if (tracked) await git(['checkout', '--quiet', 'HEAD', '--', file], { cwd: wt });
    else rmSync(path.join(wt, file), { force: true });
    restored.push(file);
  }
  return restored;
}

function lockSections(text) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return null;
  }
  return JSON.stringify(LOCK_SECTIONS.map((key) => pkg?.[key] ?? null));
}

/** Did package.json's dependencies change between `fromRev` and the worktree? */
async function dependenciesChanged({ git }, wt, fromRev) {
  const file = path.join(wt, 'package.json');
  if (!existsSync(file)) return false;
  const before = await fileAt(git, wt, fromRev, 'package.json');
  return lockSections(before) !== lockSections(readFileSync(file, 'utf8'));
}

/** How to start npm: options.npm, NPM_BIN, npm-cli.js next to node, else `npm`. */
function npmCommand(npm) {
  if (npm?.command) return { command: npm.command, args: npm.args ?? [] };
  const bin = process.env.NPM_BIN;
  if (bin) return /\.[cm]?js$/.test(bin) ? { command: process.execPath, args: [bin] } : { command: bin, args: [] };
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const cli = candidates.find((file) => file && /npm-cli\.js$/.test(file) && existsSync(file));
  return cli ? { command: process.execPath, args: [cli] } : { command: 'npm', args: [] };
}

/**
 * npm's environment: the Fixer's, without GITHUB_TOKEN, SONAR_TOKEN or any
 * inherited npm_config_* setting, and with an empty user config.
 */
export function npmEnv(userconfig, base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (/^(?:GITHUB_TOKEN|SONAR_TOKEN|GH_TOKEN|DISCORD_BOT_TOKEN)$/i.test(key) || /^npm_config_/i.test(key)) continue;
    env[key] = value;
  }
  env.NPM_CONFIG_USERCONFIG = userconfig;
  return env;
}

/** `npm install --package-lock-only --ignore-scripts ...` in `cwd`: {code, stdout, stderr, timedOut, error}. */
export function runNpm({ cwd, npm, userconfig, timeoutMs = NPM_TIMEOUT_MS }) {
  const { command, args } = npmCommand(npm);
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(command, [...args, ...NPM_LOCK_ARGS], { cwd, env: npmEnv(userconfig), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ code: null, stdout, stderr, timedOut, error: err.message });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut, error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, error: null });
    });
  });
}

/** npm's error lines ("npm error ..."), else its output, for the reason and the next prompt. */
export function npmFailure(res, timeoutMs = NPM_TIMEOUT_MS) {
  if (res.timedOut) return `npm install --package-lock-only timed out after ${Math.round(timeoutMs / 60_000)} min`;
  if (res.error) return `npm could not start: ${res.error}`;
  const all = `${res.stderr ?? ''}\n${res.stdout ?? ''}`;
  const lines = all.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^npm (?:error|ERR!)/.test(l));
  const said = (lines.length > 0 ? lines.join('\n') : all.trim()) || `exit code ${res.code}`;
  return `npm install --package-lock-only failed: ${trimReason(said).slice(0, 600)}`;
}

/**
 * Regenerate package-lock.json in the worktree when package.json's
 * dependencies changed since `fromRev` and the repo has one. Resolves
 * {needed: false}, {needed: true} or {needed: true, failure}.
 */
async function regenerateLockfile(ctx, wt, { fromRev, label, npm, timeoutMs = NPM_TIMEOUT_MS }) {
  if (!existsSync(path.join(wt, NPM_LOCKFILE)) || !(await dependenciesChanged(ctx, wt, fromRev))) return { needed: false };
  const dir = path.join(ctx.workRoot, 'fixer');
  mkdirSync(dir, { recursive: true });
  const userconfig = path.join(dir, 'empty-npmrc');
  writeFileSync(userconfig, '', 'utf8');
  ctx.logger('fixer', `${label}: package.json dependencies changed, npm ${NPM_LOCK_ARGS.join(' ')}`);
  const res = await runNpm({ cwd: wt, npm, userconfig, timeoutMs });
  if (res.code === 0 && !res.timedOut && !res.error) return { needed: true };
  return { needed: true, failure: npmFailure(res, timeoutMs) };
}

export const lockfileCommitMessage = (attempt) => `chore: update ${NPM_LOCKFILE} (night-shift attempt ${attempt})`;

/** Commit npm's lockfile on top of the fix. Returns the new sha, or null when npm left it as it was. */
async function commitLockfile({ git, logger }, wt, { attempt, tag, label }) {
  await git(['add', '--', NPM_LOCKFILE], { cwd: wt });
  const staged = (await git(['diff', '--cached', '--name-only'], { cwd: wt })).stdout.trim();
  if (!staged) {
    logger('fixer', `${label}: npm left ${NPM_LOCKFILE} as it was`);
    return null;
  }
  const body = `Regenerated with npm ${NPM_LOCK_ARGS.join(' ')} after package.json changed.`;
  await git(['commit', '--quiet', '-m', lockfileCommitMessage(attempt), '-m', body, '-m', `${tag}\n${LOCKFILE_TRAILER}`], { cwd: wt });
  return (await git(['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim();
}

/** Drop everything uncommitted in the worktree (a refused run's or a failed npm run's edits). */
async function discardChanges({ git }, wt) {
  await git(['reset', '--hard', '--quiet', 'HEAD'], { cwd: wt });
  await git(['clean', '-fdq'], { cwd: wt });
}

async function commitBody(git, wt, sha) {
  return withoutTrailer((await git(['log', '-1', '--format=%b', sha], { cwd: wt })).stdout);
}

/**
 * Create or reuse work/wt/<name>-<n> on `branch`. A reused worktree is reset to
 * the pushed branch unless it holds this attempt's commit (killed before push).
 */
export async function ensureWorktree({ git, logger }, cloneDir, wt, branch, find, label) {
  if (existsSync(path.join(wt, '.git'))) {
    const done = await find();
    if (done) return { done };
    await git(['reset', '--hard', '--quiet', `origin/${branch}`], { cwd: wt });
    await git(['clean', '-fdq'], { cwd: wt });
    logger('fixer', `${label}: reusing worktree ${path.basename(wt)}, reset to origin/${branch}`);
    return { done: null };
  }
  await git(['worktree', 'prune'], { cwd: cloneDir });
  // The branch may be checked out in the clone (Prep leaves it there); a branch
  // can live in one worktree only, so detach the clone first.
  await git(['checkout', '--quiet', '--detach'], { cwd: cloneDir, allowFail: true });
  mkdirSync(path.dirname(wt), { recursive: true });
  await git(['worktree', 'add', '--quiet', '-B', branch, wt, `origin/${branch}`], { cwd: cloneDir });
  logger('fixer', `${label}: worktree ${path.basename(wt)} on ${branch}`);
  return { done: await find() };
}

// ---------------------------------------------------------------------------
// Tirion as an Omega subagent

const COST_KEYS = ['cost_usd', 'costUsd', 'total_cost_usd', 'totalCostUsd', 'cost'];

function costIn(value) {
  if (typeof value === 'number') return value;
  if (!value || typeof value !== 'object') return null;
  for (const key of COST_KEYS) {
    const found = value[key];
    if (typeof found === 'number') return found;
    if (typeof found?.usd === 'number') return found.usd;
  }
  return null;
}

/**
 * Cost in USD: result-json's usage (usage.session, then usage itself), else the
 * "$N.NN" on Tirion's "tirion: ... $0.19, session" summary line, else null.
 */
export function costFrom(result, ...texts) {
  const fromJson = costIn(result?.usage?.session) ?? costIn(result?.usage);
  if (fromJson !== null) return fromJson;
  for (const text of texts) {
    const match = COST_LINE.exec(String(text ?? ''));
    if (match) return Number(match[1]);
  }
  return null;
}

/** The result-json object from Tirion's stdout, or null. */
export function parseResultJson(stdout) {
  const text = String(stdout ?? '').trim();
  try {
    return JSON.parse(text);
  } catch {
    // fall back to the last line that is a JSON object
  }
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {
      // keep looking
    }
  }
  return null;
}

const trimReason = (text) => String(text ?? '').trim().slice(0, REASON_MAX_CHARS);

/** The parsed value of the reply's last ```json block, or null when it is missing or not JSON. */
export function lastJsonBlock(finalText) {
  const last = [...String(finalText ?? '').matchAll(JSON_BLOCK)].at(-1);
  if (!last) return null;
  try {
    return JSON.parse(last[1]);
  } catch {
    return null;
  }
}

/** The reply's last ```json block as {changed, summary, confidence}, or null when it is missing or invalid. */
export function parseReply(finalText) {
  const value = lastJsonBlock(finalText);
  if (!value || typeof value !== 'object' || typeof value.changed !== 'boolean') return null;
  return {
    changed: value.changed,
    summary: typeof value.summary === 'string' ? value.summary.trim() : '',
    confidence: CONFIDENCE.has(value.confidence) ? value.confidence : 'low',
  };
}

/** final_text without its last ```json block, trimmed. */
export function replyProse(finalText) {
  const text = String(finalText ?? '');
  const last = [...text.matchAll(JSON_BLOCK)].at(-1);
  if (!last) return text.trim();
  return (text.slice(0, last.index) + text.slice(last.index + last[0].length)).trim();
}

/**
 * Why a run is a real setup problem (an "error: cli:" line, no tirion binary),
 * or null. A refused permission is not one: that is 'refused', for this job.
 */
function configError({ exitCode, result, finalText, stderr }) {
  if (exitCode === 0) return null;
  for (const text of [String(stderr ?? ''), finalText]) {
    const line = cliErrorLine(text);
    if (line) return line;
  }
  if (!result && NOT_FOUND.test(String(stderr ?? ''))) return `tirion could not start: ${trimReason(stderr).slice(0, 300)}`;
  return null;
}

/**
 * Map Tirion's exit code and result-json to an outcome:
 * {status: 'config-error'|'refused'|'retry-later'|'gave-up'|'finished', reason?, costUsd, reply, prose, outcome}.
 * 'refused' carries the refusal line as its reason. 'finished' still needs the
 * git diff to say whether anything changed.
 */
export function interpretRun({ exitCode, timedOut = false, stdout, stderr }) {
  const result = parseResultJson(stdout);
  const finalText = String(result?.final_text ?? '');
  const base = {
    costUsd: costFrom(result, stderr, stdout),
    reply: parseReply(finalText),
    prose: replyProse(finalText),
    outcome: result?.outcome?.status ?? null,
  };
  const config = configError({ exitCode, result, finalText, stderr });
  if (config) return { ...base, status: 'config-error', reason: config };
  // Any refused permission, whatever the exit code: the run's edits are not to be trusted.
  const refusal = refusedPermissionLine([String(stderr ?? ''), finalText, ...(result ? [] : [String(stdout ?? '')])]);
  if (refusal) return { ...base, status: 'refused', reason: trimReason(refusal) };
  if (RETRY_LATER_EXITS.has(exitCode)) {
    return { ...base, status: 'retry-later', reason: `tirion exited ${exitCode} (${RETRY_LATER_EXITS.get(exitCode)})` };
  }
  const said = trimReason(base.prose) || trimReason(stderr);
  if (timedOut) return { ...base, status: 'gave-up', reason: 'Tirion ran out of time' };
  if (exitCode === 1) return { ...base, status: 'gave-up', reason: said || 'tirion exited 1' };
  if (exitCode !== 0) return { ...base, status: 'gave-up', reason: `tirion exited ${exitCode}: ${said}`.trim() };
  return { ...base, status: 'finished' };
}

/** Write a task to work/<agent>/<name>.md (outside every worktree). Returns {promptFile}. */
export function writeTaskFile(workRoot, agent, name, task) {
  const dir = path.join(workRoot, agent);
  mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, `${name}.md`);
  writeFileSync(promptFile, task, 'utf8');
  return { promptFile };
}

const FIXER_PROFILE = Object.freeze({
  id: 'night-shift-fixer',
  name: 'Tirion fixer',
  description: 'Edits one upgrade branch in a throwaway worktree; CI tests the result.',
  allowTools: TIRION_ALLOWED_TOOLS,
  denyTools: [],
});

/**
 * Run Tirion headless in `worktree` through Omega's CommandSubagentRunner.
 * The prompt file lives outside the worktree so it is never committed.
 * `agent` ({id, name, description, allowTools, denyTools}) defaults to the Fixer's.
 */
export async function runTirion({ worktree, task, promptFile, tirion = {}, timeoutMin = DEFAULT_TIMEOUT_MIN, runner = new CommandSubagentRunner(), agent = FIXER_PROFILE }) {
  const timeoutMs = timeoutMin * 60_000;
  const profile = createShellSubagentProfile({
    id: agent.id,
    name: agent.name,
    runtime: 'code-agent',
    command: tirion.command ?? (process.env.TIRION_BIN || 'tirion'),
    args: [
      ...(tirion.args ?? []),
      '--prompt',
      `@${promptFile}`,
      '-C',
      worktree,
      '--format',
      'result-json',
      // Edits inside the worktree are allowed; anything outside it asks, and
      // fail-on-ask ends the run ('refused', a counted attempt) instead of a silent refusal.
      '--access',
      'workspace',
      '--prompt-permission-mode',
      'fail-on-ask',
      '--allow-network=deny',
      // An allowlist: no `shell` (git and every other command), no delegation.
      ...agent.allowTools.flatMap((tool) => ['--allow-tool', tool]),
      // Deny wins over allow: belt and braces for a read-only agent.
      ...(agent.denyTools ?? []).flatMap((tool) => ['--deny-tool', tool]),
    ],
    timeoutMs,
    description: agent.description,
  });
  // inheritEnv:false: Tirion starts from PATH, HOME and temp dirs plus the
  // named profile variables. GITHUB_TOKEN and SONAR_TOKEN never reach it.
  const sandbox = new LocalSandbox({ mode: 'local', root: worktree, inheritEnv: false, secretEnv: TIRION_HOST_ENV, timeoutMs });
  try {
    return await runner.run({ task, profile, sandbox, stdin: '', cwd: '.' });
  } finally {
    await sandbox.dispose?.();
  }
}

// ---------------------------------------------------------------------------
// needsHuman: state + a line on top of the draft PR

export const needsHumanLine = (needsHuman, reason) =>
  `**Needs a human: ${needsHuman}.** ${reason}. Whether to drop it is the maintainer's call, so this PR stays a draft.`;

const NEEDS_HUMAN_PREFIX = /^\*\*(?:Needs a human: |Depends on the base PR)[^\n]*(?:\n+|$)/;

/**
 * "**Depends on the base PR #1** (CI fixes, needs a human: drops Node 12).
 * Merge or rebase onto that first." The base PR is on the fork itself, so its
 * #number may link; the reason still goes through noCrossRefs.
 */
export function dependsOnBaseLine(basePr, reason) {
  const which = basePr ? `the base PR #${basePr}` : 'the base PR';
  return `**Depends on ${which}** (CI fixes, needs a human: ${noCrossRefs(reason)}). Merge or rebase onto that first.`;
}

/**
 * The dependency line for an upgrade built on night-shift/base while the base
 * needs a human (merging the upgrade would merge the base's changes too), or ''.
 */
export async function baseDependency(target, job, state) {
  if (isBase(job) || state?.baseRef !== BASE_BRANCH) return '';
  const base = await readJson(baseStatePath(target.name), {});
  return base.needsHuman ? dependsOnBaseLine(base.pr, base.needsHuman) : '';
}

/** A PR body without its needs-human and depends-on-base lines at the top. */
export function withoutNeedsHuman(body) {
  let text = String(body ?? '');
  while (NEEDS_HUMAN_PREFIX.test(text)) text = text.replace(NEEDS_HUMAN_PREFIX, '');
  return text;
}

/** Body of the base PR once it carries CI fixes. */
export function baseFixBody(defaultBranch, fixes) {
  return [
    `This branch carries CI fixes on top of \`${defaultBranch}\`, so this fork's CI can test upgrades on a healthy base. Upgrade branches are built on it.`,
    '',
    'Fix commits:',
    ...fixes.map(({ sha, summary }) => `- \`${short(sha)}\` ${summary}`),
    '',
    'Opened by Upgrade Night Crew; it never merges.',
  ].join('\n');
}

/**
 * Make state and the draft PR match the branch as it is now. needsHuman is
 * set, updated or removed from `breaking` (branch vs the fork's default
 * branch); the PR body's needs-human line follows it. The base PR's body lists
 * the fix commits. Returns needsHuman or null.
 */
async function reconcileNeedsHuman({ gh, logger }, { target, job, branch, breaking, statePath, fixes, label }) {
  const state = await readJson(statePath, {});
  const want = breaking ? { needsHuman: breaking.needsHuman, needsHumanReason: breaking.reason } : {};
  if (state.needsHuman !== want.needsHuman || state.needsHumanReason !== want.needsHumanReason) {
    const { needsHuman: _old, needsHumanReason: _oldReason, ...rest } = state;
    await writeJsonAtomic(statePath, { ...rest, ...want });
    if (breaking) {
      const verb = state.needsHuman ? 'still needs' : 'needs';
      logger('fixer', `${label}: ${verb} a human, the branch ${breaking.needsHuman} (${breaking.reason}); keeping the PR a draft`);
    } else {
      logger('fixer', `${label}: no longer drops a Node version, needs-human cleared`);
    }
  }

  const owner = target.fork.split('/')[0];
  const head = encodeURIComponent(`${owner}:${branch}`);
  const open = await gh.get(`/repos/${target.fork}/pulls?state=open&head=${head}`);
  const pr = Array.isArray(open) ? open[0] : undefined;
  if (!pr) {
    logger('fixer', `${label}: no open PR for ${branch}, could not update its body`);
    return want.needsHuman ?? null;
  }
  const current = String(pr.body ?? '');
  let rest = withoutNeedsHuman(current);
  if (isBase(job) && fixes.length > 0) rest = baseFixBody(target.defaultBranch, fixes);
  const line = breaking ? needsHumanLine(breaking.needsHuman, breaking.reason) : '';
  const depends = await baseDependency(target, job, state);
  const body = [depends, noCrossRefs(line ? `${line}\n\n${rest}` : rest)].filter(Boolean).join('\n\n');
  if (body !== current) await gh.patch(`/repos/${target.fork}/pulls/${pr.number}`, { body });
  return want.needsHuman ?? null;
}

/**
 * The ref a job's own changes are measured against: for an upgrade built on a
 * fixed base, origin/night-shift/base (so the base's workflow changes neither
 * flag nor reject every upgrade); otherwise the fork's default branch.
 */
export function compareRef(target, job, state) {
  const ref = !isBase(job) && state?.baseRef ? state.baseRef : target.defaultBranch;
  return `origin/${ref}`;
}

/**
 * Bring state and the draft PR body in line with the branch at `head`:
 * needsHuman recomputed against the fork's default branch (not the previous
 * attempt), and for the base PR the list of fix commits. Used by the Fixer
 * after every push and by the Gatekeeper. Returns the breaking result or null.
 */
export async function syncPrBody(ctx, { target, job, dir, head, statePath, label }) {
  const branch = isBase(job) ? BASE_BRANCH : upgradeBranch(job.upstreamPr);
  const defaultRef = `origin/${target.defaultBranch}`;
  const breaking = await checkBreaking(ctx.git, dir, compareRef(target, job, await readJson(statePath, {})), head);
  const fixes = isBase(job) ? await fixCommits(ctx.git, dir, defaultRef, head) : [];
  await reconcileNeedsHuman(ctx, { target, job, branch, breaking, statePath, fixes, label });
  return breaking;
}

// ---------------------------------------------------------------------------
// fix()

export function context(options = {}) {
  return {
    gh: options.gh ?? createGitHub(),
    git: options.git ?? createGit(),
    logger: options.logger ?? log,
    workRoot: options.workRoot ?? workDir(),
  };
}

export async function cloneFor(target, ctx, options) {
  if (!options.cloneDir) return clone(target, ctx);
  await ctx.git(['fetch', '--quiet', '--prune', 'origin'], { cwd: options.cloneDir });
  return options.cloneDir;
}

/**
 * One Fixer attempt. Resolves {status: 'pushed', sha, summary, filesChanged,
 * costUsd, needsHuman?}, {status: 'gave-up'|'refused'|'npm-failed', reason,
 * costUsd}, {status: 'retry-later', reason, costUsd} or {status:
 * 'config-error', reason} (a CLI usage error or no tirion binary: the night
 * must stop, not move on). 'refused' and 'npm-failed' push nothing.
 * Options: target, gh, git, logger, workRoot, cloneDir, tirion {command, args},
 * runner, timeoutMin, originalCi, earlierAttempts, npm {command, args}, npmTimeoutMs.
 */
export async function fix(job, ci, attempt = 1, lessons = [], options = {}) {
  const ctx = context(options);
  const target = options.target ?? findTarget(job.repo);
  const base = isBase(job);
  const label = `${jobLabel(job)} attempt ${attempt}`;
  const branch = base ? BASE_BRANCH : upgradeBranch(job.upstreamPr);
  const slug = `${target.name}-${base ? 'base' : job.upstreamPr}`;
  const statePath = base ? baseStatePath(target.name) : upgradeStatePath(target.name, job.upstreamPr);

  const cloneDir = await cloneFor(target, ctx, options);
  const wt = path.join(ctx.workRoot, 'wt', slug);
  const tag = jobTrailer(job);
  const startRef = compareRef(target, job, await readJson(statePath, {}));
  const find = () => attemptCommit(ctx.git, wt, { attempt, tag, startRef });
  const { done } = await ensureWorktree(ctx, cloneDir, wt, branch, find, label);

  const npmOptions = { label, npm: options.npm, timeoutMs: options.npmTimeoutMs };
  const npmFailed = async (failure, cost) => {
    await discardChanges(ctx, wt);
    ctx.logger('fixer', `${label}: npm-failed, pushing nothing (${shortSummary(failure)}), ${money(cost)}`);
    return { status: 'npm-failed', reason: failure, costUsd: cost };
  };
  let fixSha = done?.fix ?? null;
  let sha = done?.lockfile ?? fixSha;
  let summary = '';
  let costUsd = null;
  if (done) {
    ctx.logger('fixer', `${label}: already committed as ${short(sha)}, skipping Tirion`);
    summary = await commitBody(ctx.git, wt, fixSha);
    if (!done.lockfile) {
      // Killed between the fix commit and the lockfile commit (or no lockfile was due).
      await discardChanges(ctx, wt);
      const lock = await regenerateLockfile(ctx, wt, { ...npmOptions, fromRev: `${fixSha}^` });
      if (lock.failure) return npmFailed(lock.failure, null);
      if (lock.needed) sha = (await commitLockfile(ctx, wt, { attempt, tag, label })) ?? sha;
    }
  } else {
    let allLessons = lessons;
    if (options.memory !== false) {
      try {
        const memory = options.memory && typeof options.memory === 'object' ? options.memory : {};
        const guidance = memory.guidance ? await memory.guidance(job) : await loadGuidance(job, memory.store ? { store: memory.store } : {});
        const list = (guidance ?? []).map((item) => String(item ?? '').trim()).filter(Boolean);
        if (list.length > 0) {
          allLessons = [...list, ...lessons];
          ctx.logger('fixer', `${label}: memory gave ${list.length} past fix${list.length === 1 ? '' : 'es'}/lesson${list.length === 1 ? '' : 's'} for ${job.repo}`);
          for (const item of list) ctx.logger('fixer', `${label}: memory hint: ${shortSummary(item, 160)}`);
        }
      } catch (err) {
        ctx.logger('fixer', `${label}: memory unavailable (${err.message}), going on without hints`);
      }
    }
    const task = buildTask({ job, ci, attempt, lessons: allLessons, originalCi: options.originalCi, earlierAttempts: options.earlierAttempts });
    const files = writeTaskFile(ctx.workRoot, 'fixer', `${slug}-attempt-${attempt}`, task);
    ctx.logger('fixer', `${label}: handing ${base ? 'the base CI' : 'the upgrade'} to Tirion`);
    const run = await runTirion({ worktree: wt, task, ...files, tirion: options.tirion, timeoutMin: options.timeoutMin, runner: options.runner });
    // On record: every permission Tirion used (or was refused).
    for (const line of permissionLines(run.stderr, run.stdout)) ctx.logger('tirion', `${label}: ${line}`);
    const outcome = interpretRun(run);
    costUsd = outcome.costUsd;
    if (outcome.status === 'config-error') {
      ctx.logger('fixer', `${label}: CONFIG ERROR, stopping the night (not counted as an attempt): ${outcome.reason}`);
      return { status: 'config-error', reason: outcome.reason, costUsd };
    }
    if (outcome.status === 'refused') {
      // Nothing from a refused run is committed or pushed.
      await discardChanges(ctx, wt);
      ctx.logger('fixer', `${label}: refused, dropping its edits (${outcome.reason}), ${money(costUsd)}`);
      return { status: 'refused', reason: outcome.reason, costUsd };
    }
    if (outcome.status !== 'finished') {
      ctx.logger('fixer', `${label}: ${outcome.status} (${shortSummary(outcome.reason)}), ${money(costUsd)}`);
      return { status: outcome.status, reason: outcome.reason, costUsd };
    }
    // Lockfiles are npm's: undo whatever Tirion did to them.
    for (const file of await restoreLockfiles(ctx, wt)) {
      ctx.logger('fixer', `${label}: restored ${file}: Tirion edited a lockfile; npm regenerates it`);
    }
    // The git diff is the truth for "changed"; the reply only adds a summary.
    const status = await ctx.git(['status', '--porcelain'], { cwd: wt });
    const changed = status.stdout.trim() !== '';
    const reply = outcome.reply ?? {
      changed,
      summary: outcome.prose.slice(0, FALLBACK_SUMMARY_CHARS),
      confidence: 'low',
    };
    if (!outcome.reply) {
      ctx.logger('fixer', `${label}: no valid json block in Tirion's reply, going by the git diff (changed: ${changed})`);
    } else if (outcome.reply.changed !== changed) {
      ctx.logger('fixer', `${label}: Tirion said changed: ${outcome.reply.changed}, the git diff says ${changed}; going by the diff`);
    }
    if (!changed) {
      const reason = trimReason(outcome.prose) || trimReason(reply.summary) || 'Tirion made no change';
      ctx.logger('fixer', `${label}: gave-up (${shortSummary(reason)}), ${money(costUsd)}`);
      return { status: 'gave-up', reason, costUsd };
    }
    summary = trimReason(reply.summary) || trimReason(outcome.prose) || 'Tirion fix';
    ctx.logger('fixer', `${label}: Tirion finished (${outcome.outcome ?? 'no outcome'}, confidence ${reply.confidence}), ${money(costUsd)}`);
    // npm runs before anything is committed: if it fails, nothing is.
    const lock = await regenerateLockfile(ctx, wt, { ...npmOptions, fromRev: 'HEAD' });
    if (lock.failure) return npmFailed(lock.failure, costUsd);
    await ctx.git(['add', '-A'], { cwd: wt });
    if (lock.needed) await ctx.git(['reset', '--quiet', '--', NPM_LOCKFILE], { cwd: wt });
    await ctx.git(['commit', '--quiet', '-m', commitMessage(job, attempt), '-m', summary, '-m', tag], { cwd: wt });
    fixSha = (await ctx.git(['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim();
    sha = (lock.needed ? await commitLockfile(ctx, wt, { attempt, tag, label }) : null) ?? fixSha;
  }

  assertCrewBranch(branch);
  await ctx.git(['push', '--quiet', 'origin', branch], { cwd: wt });
  // "Pushed <sha>" must mean the branch is at <sha>, or CI would be awaited on some other commit.
  const remote = (await ctx.git(['ls-remote', 'origin', `refs/heads/${branch}`], { cwd: wt })).stdout.trim().split(/\s+/)[0] || null;
  if (remote !== sha) {
    const reason = `pushed ${short(sha)}, but origin ${branch} is at ${remote ? short(remote) : 'nothing'}`;
    ctx.logger('fixer', `${label}: error: ${reason}`);
    return { status: 'error', reason, sha, costUsd };
  }
  const filesChanged = await changedFiles(ctx.git, wt, fixSha, sha);
  ctx.logger('fixer', `${label}: pushed ${short(sha)} (${filesChanged.length} files), ${money(costUsd)}`);
  const result = { status: 'pushed', sha, summary, filesChanged, costUsd };

  const breaking = await syncPrBody(ctx, { target, job, dir: wt, head: sha, statePath, label });
  if (breaking) result.needsHuman = breaking.needsHuman;
  return result;
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = 'usage: node src/agents/fixer.mjs <target name> <upstream PR number|base>';

/** The job and its state file for "<upstream PR number|base>". */
export async function loadJob(target, what) {
  if (what === 'base') {
    return { job: { id: `${target.name}#base`, repo: target.name, base: true }, statePath: baseStatePath(target.name) };
  }
  const upstreamPr = Number(what);
  if (!Number.isInteger(upstreamPr)) throw new Error(USAGE);
  const queue = await readJson(queuePath(), []);
  const job = (Array.isArray(queue) ? queue : []).find((j) => j.repo === target.name && j.upstreamPr === upstreamPr);
  if (!job) throw new Error(`no queued job for ${target.name}#${upstreamPr}: run the Scout first`);
  return { job, statePath: upgradeStatePath(target.name, upstreamPr) };
}

/** A real setup problem (an "error: cli:" line, no tirion binary): stop, don't count an attempt. */
export class FixerConfigError extends Error {
  constructor(reason) {
    super(`CONFIG ERROR, stopping (not counted as an attempt): ${reason}`);
    this.name = 'FixerConfigError';
    this.reason = reason;
  }
}

/**
 * One attempt for a prepped job, using its last CI result from state, and
 * record it there. A config error throws FixerConfigError and writes nothing.
 */
export async function runAttempt(target, what, options = {}) {
  const { job, statePath } = await loadJob(target, what);
  const state = await readJson(statePath, null);
  if (!state?.ci) {
    throw new Error(`no CI result in ${path.basename(statePath)}: run "node src/agents/prep.mjs ${target.name} ${what}" first`);
  }
  const attempt = (state.fixAttempts ?? 0) + 1;
  const originalCi = state.originalCi ?? state.ci;
  const result = await fix(job, state.ci, attempt, [], { ...options, target, originalCi, earlierAttempts: state.attempts ?? [] });
  const summary = shortSummary(result.summary || result.reason);
  const fullReason = ['gave-up', 'refused', 'npm-failed'].includes(result.status) ? trimReason(result.reason) : '';
  if (result.status === 'config-error') throw new FixerConfigError(result.reason);
  const latest = await readJson(statePath, {});
  const counted = result.status === 'retry-later' ? attempt - 1 : attempt;
  // Running total of Tirion's cost for this job, for the Gatekeeper's summary.
  const totalCostUsd = typeof result.costUsd === 'number' ? Math.round(((latest.totalCostUsd ?? 0) + result.costUsd) * 100) / 100 : latest.totalCostUsd;
  const at = new Date().toISOString();
  // History of counted attempts (retry-later is not one), kept across Prep re-checks.
  const attempts = [...(latest.attempts ?? [])];
  if (result.status !== 'retry-later') {
    attempts.push({
      attempt,
      at,
      status: result.status,
      sha: result.sha ?? null,
      costUsd: typeof result.costUsd === 'number' ? result.costUsd : null,
      summary,
      // The full reason when the summary cut it, for the next attempt's task.
      ...(fullReason && fullReason !== summary ? { reason: fullReason } : {}),
    });
  }
  await writeJsonAtomic(statePath, {
    ...latest,
    originalCi,
    fixAttempts: counted,
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    attempts,
    lastFix: { attempt, at, ...result },
  });
  return result;
}

async function main([name, what]) {
  if (!name || !what) throw new Error(USAGE);
  const target = findTarget(name);
  loadEnv();
  if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is missing: the Fixer pushes to the fork');
  const result = await runAttempt(target, what);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`fixer: ${err.message}`);
    process.exitCode = err instanceof FixerConfigError ? 2 : 1;
  });
}
