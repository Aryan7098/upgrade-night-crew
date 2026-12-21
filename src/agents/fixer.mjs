// Fixer: the hand-off from Omega to Tirion.
//
// fix(job, ci, attempt, lessons) runs one attempt for a prepped job:
//   1. a git worktree of night-shift/pr-<n> (or night-shift/base) at
//      work/wt/<name>-<n>; if the branch already has this attempt's commit, go to 4
//   2. Tirion headless in that worktree, run the way Omega cookbook 52 runs a CLI
//      as a subagent: CommandSubagentRunner + createShellSubagentProfile in a
//      LocalSandbox with inheritEnv:false, so no token reaches Tirion
//   3. read result-json: exit 75/130/143 -> retry-later, exit 1 or changed:false -> gave-up
//   4. commit "fix: make <package> <to> work (night-shift attempt <n>)", push
// A fix that drops a Node version (CI matrix or package.json engines) is not a
// plain fix: it gets needsHuman in state and a line on top of the draft PR.
//
//   node src/agents/fixer.mjs <name> <upstreamPr|base>

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from '@future-agi/omega-core';

import { loadEnv } from '../env.mjs';
import { createGit } from '../git.mjs';
import { createGitHub } from '../github.mjs';
import { log } from '../log.mjs';
import { noCrossRefs } from '../refs.mjs';
import { queuePath, readJson, writeJsonAtomic } from '../state.mjs';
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

export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    changed: { type: 'boolean' },
    summary: { type: 'string' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
  required: ['changed', 'summary', 'filesChanged', 'confidence'],
  additionalProperties: false,
};

const short = (sha) => String(sha).slice(0, 7);
const isBase = (job) => job.base === true || job.upstreamPr === 'base';
const jobLabel = (job) => `${job.repo}#${isBase(job) ? 'base' : job.upstreamPr}`;
const money = (usd) => (typeof usd === 'number' ? `$${usd.toFixed(2)}` : 'cost unknown');

/** Keep at most `max` UTF-8 bytes of text, marking the cut. */
export function trimBytes(text, max) {
  const value = String(text ?? '');
  if (Buffer.byteLength(value, 'utf8') <= max) return value;
  const cut = Buffer.from(value, 'utf8').subarray(0, max).toString('utf8').replace(/\uFFFD+$/, '');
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

function lessonsSection(lessons) {
  const list = (Array.isArray(lessons) ? lessons : [lessons]).map((l) => String(l ?? '').trim()).filter(Boolean);
  if (list.length === 0) return [];
  return ['Past fixes and reviewer feedback to follow:', ...list.map((lesson) => `- ${lesson}`), ''];
}

function sonarText(issues) {
  if (Array.isArray(issues)) return issues.map((issue) => `- ${typeof issue === 'string' ? issue : JSON.stringify(issue)}`).join('\n');
  return String(issues);
}

function previousAttemptSection(ci, attempt) {
  if (attempt < 2) return [];
  if (ci?.sonarIssues && (!Array.isArray(ci.sonarIssues) || ci.sonarIssues.length > 0)) {
    return ['SonarQube rejected it:', sonarText(ci.sonarIssues), ''];
  }
  return ['Your previous attempt still failed with:', fenced(ci?.logExcerpt), ''];
}

/**
 * The task Tirion gets. `ci` is the latest CI result ({logExcerpt}, or
 * {sonarIssues} when the quality gate sent the work back); `originalCi` is the
 * one that sent the job to the Fixer (defaults to `ci`).
 */
export function buildTask({ job, ci, attempt = 1, lessons = [], originalCi = undefined }) {
  const first = originalCi ?? ci;
  if (isBase(job)) {
    return [
      "This repo's CI fails before any upgrade. Fix the CI so it runs on supported runners: here's the log:",
      fenced(first?.logExcerpt),
      '',
      "Prefer updating .github/workflows (current actions/checkout and actions/setup-node major versions, Node versions that the package's engines field and its dependencies support). Don't change source code unless the log requires it.",
      '',
      ...lessonsSection(lessons),
      ...previousAttemptSection(ci, attempt),
      'You cannot run commands: CI will test your change.',
    ].join('\n');
  }
  const changes = (job.packages ?? []).map(packageChange).join(', ') || job.title;
  return [
    `This repo's CI fails after upgrading ${changes}. Make the code work with the new version.`,
    '',
    'Here is the failing CI log:',
    fenced(first?.logExcerpt),
    '',
    "Here are the upgrade's release notes from the Dependabot PR:",
    trimBytes(job.body, BODY_MAX_BYTES).trim() || '(none)',
    '',
    ...lessonsSection(lessons),
    ...previousAttemptSection(ci, attempt),
    'Rules:',
    '- Keep the new version: never revert or pin back the bump.',
    '- Never delete, skip or weaken tests.',
    '- Never add @ts-ignore, @ts-expect-error, eslint-disable or any-casts to hide errors.',
    '- Keep every Node version the package supports (the CI matrix and package.json "engines"). Drop one only if the log shows that is the only way, and say so in your summary.',
    '- Change as little as possible.',
    '- You cannot run commands: CI will test your change.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Breaking-change check: did the fix drop a Node version?

const NODE_KEY = /^(\s*)(?:-\s*)?(?:node-version|node_version|node-versions|node)\s*:\s*(.*)$/;
const LIST_ITEM = /^(\s*)-\s*(.+)$/;
const VERSION = /(?<![\w.$])v?(\d{1,2})(?:\.(?:\d+|x|\*))*(?![\w])/g;

function addMajors(text, into) {
  for (const [, major] of String(text).replace(/#.*$/, '').matchAll(VERSION)) into.add(Number(major));
}

/** Node majors a workflow file tests on: node-version/node keys, inline or as a list. */
export function nodeVersionsInWorkflow(text) {
  const majors = new Set();
  const lines = String(text ?? '').split(/\r?\n/);
  lines.forEach((line, index) => {
    const key = NODE_KEY.exec(line);
    if (!key) return;
    const rest = key[2].replace(/#.*$/, '').trim();
    if (rest !== '') {
      addMajors(rest, majors);
      return;
    }
    for (let next = index + 1; next < lines.length; next++) {
      const item = LIST_ITEM.exec(lines[next]);
      if (!item || item[1].length < key[1].length) break;
      addMajors(item[2], majors);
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

/** Did the commit `sha` drop a Node version? Compares it with its parent. */
export async function checkBreaking(git, dir, sha) {
  const { stdout } = await git(['diff', '--name-only', `${sha}^`, sha], { cwd: dir });
  const files = stdout.split('\n').map((f) => f.trim()).filter((f) => f === 'package.json' || /^\.github\/workflows\//.test(f));
  const before = {};
  const after = {};
  for (const file of files) {
    before[file] = await fileAt(git, dir, `${sha}^`, file);
    after[file] = await fileAt(git, dir, sha, file);
  }
  return droppedNodeVersions(before, after);
}

async function changedFiles(git, dir, sha) {
  const { stdout } = await git(['diff', '--name-only', `${sha}^`, sha], { cwd: dir });
  return stdout.split('\n').map((f) => f.trim()).filter(Boolean);
}

/** The commit on HEAD carrying this attempt's marker, or null. */
async function attemptCommit(git, wt, attempt) {
  const { stdout } = await git(['log', '-n', '200', '--format=%H%x09%s'], { cwd: wt });
  const marker = attemptMarker(attempt);
  const line = stdout.split('\n').find((l) => l.includes(marker));
  return line ? line.split('\t')[0] : null;
}

async function commitBody(git, wt, sha) {
  return (await git(['log', '-1', '--format=%b', sha], { cwd: wt })).stdout.trim();
}

/**
 * Create or reuse work/wt/<name>-<n> on `branch`. A reused worktree is reset to
 * the pushed branch unless it holds this attempt's commit (killed before push).
 */
async function ensureWorktree({ git, logger }, cloneDir, wt, branch, attempt, label) {
  if (existsSync(path.join(wt, '.git'))) {
    const done = await attemptCommit(git, wt, attempt);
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
  return { done: await attemptCommit(git, wt, attempt) };
}

// ---------------------------------------------------------------------------
// Tirion as an Omega subagent

/** Cost in USD from result-json's usage.session, or null. */
export function costFrom(result) {
  const session = result?.usage?.session;
  if (typeof session === 'number') return session;
  for (const key of ['cost_usd', 'costUsd', 'total_cost_usd', 'totalCostUsd', 'cost']) {
    const value = session?.[key];
    if (typeof value === 'number') return value;
    if (typeof value?.usd === 'number') return value.usd;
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

/**
 * Map Tirion's exit code and result-json to the Fixer's outcome:
 * {status: 'retry-later'|'gave-up'|'changed', reason?, costUsd, output}.
 */
export function interpretRun({ exitCode, timedOut = false, stdout, stderr }) {
  const result = parseResultJson(stdout);
  const costUsd = costFrom(result);
  const output = result?.structured_output ?? null;
  const said = trimReason(result?.final_text) || trimReason(stderr).slice(-REASON_MAX_CHARS);
  if (RETRY_LATER_EXITS.has(exitCode)) {
    return { status: 'retry-later', reason: `tirion exited ${exitCode} (${RETRY_LATER_EXITS.get(exitCode)})`, costUsd, output };
  }
  if (timedOut) return { status: 'gave-up', reason: 'Tirion ran out of time', costUsd, output };
  if (exitCode === 1) return { status: 'gave-up', reason: said || 'tirion exited 1', costUsd, output };
  if (exitCode !== 0) return { status: 'gave-up', reason: `tirion exited ${exitCode}: ${said}`.trim(), costUsd, output };
  if (output?.changed === false) return { status: 'gave-up', reason: said || trimReason(output.summary) || 'no change', costUsd, output };
  return { status: 'changed', outcome: result?.outcome?.status ?? null, costUsd, output, finalText: said };
}

function writeRunFiles(workRoot, slug, attempt, task) {
  const dir = path.join(workRoot, 'fixer');
  mkdirSync(dir, { recursive: true });
  const schemaFile = path.join(dir, 'output-schema.json');
  writeFileSync(schemaFile, `${JSON.stringify(OUTPUT_SCHEMA, null, 2)}\n`, 'utf8');
  const promptFile = path.join(dir, `${slug}-attempt-${attempt}.md`);
  writeFileSync(promptFile, task, 'utf8');
  return { schemaFile, promptFile };
}

/**
 * Run Tirion headless in `worktree` through Omega's CommandSubagentRunner.
 * The prompt and schema files live outside the worktree so they are never committed.
 */
export async function runTirion({ worktree, task, promptFile, schemaFile, tirion = {}, timeoutMin = DEFAULT_TIMEOUT_MIN, runner = new CommandSubagentRunner() }) {
  const timeoutMs = timeoutMin * 60_000;
  const profile = createShellSubagentProfile({
    id: 'night-shift-fixer',
    name: 'Tirion fixer',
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
      '--prompt-permission-mode',
      'fail-on-ask',
      '--allow-network=deny',
      '--output-schema',
      `@${schemaFile}`,
    ],
    timeoutMs,
    description: 'Edits one upgrade branch in a throwaway worktree; CI tests the result.',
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

async function flagNeedsHuman({ gh, logger }, target, job, branch, breaking, statePath) {
  const label = jobLabel(job);
  const state = await readJson(statePath, {});
  await writeJsonAtomic(statePath, { ...state, needsHuman: breaking.needsHuman, needsHumanReason: breaking.reason });
  logger('fixer', `${label}: needs a human, the fix ${breaking.needsHuman} (${breaking.reason}); keeping the PR a draft`);
  const owner = target.fork.split('/')[0];
  const head = encodeURIComponent(`${owner}:${branch}`);
  const open = await gh.get(`/repos/${target.fork}/pulls?state=open&head=${head}`);
  const pr = Array.isArray(open) ? open[0] : undefined;
  if (!pr) {
    logger('fixer', `${label}: no open PR for ${branch}, could not add the needs-human line`);
    return;
  }
  const line = needsHumanLine(breaking.needsHuman, breaking.reason);
  const body = String(pr.body ?? '');
  if (body.startsWith(line)) return;
  await gh.patch(`/repos/${target.fork}/pulls/${pr.number}`, { body: noCrossRefs(`${line}\n\n${body}`) });
}

// ---------------------------------------------------------------------------
// fix()

function context(options = {}) {
  return {
    gh: options.gh ?? createGitHub(),
    git: options.git ?? createGit(),
    logger: options.logger ?? log,
    workRoot: options.workRoot ?? workDir(),
  };
}

async function cloneFor(target, ctx, options) {
  if (!options.cloneDir) return clone(target, ctx);
  await ctx.git(['fetch', '--quiet', '--prune', 'origin'], { cwd: options.cloneDir });
  return options.cloneDir;
}

/**
 * One Fixer attempt. Resolves {status: 'pushed', sha, summary, filesChanged,
 * costUsd, needsHuman?}, {status: 'gave-up', reason, costUsd} or
 * {status: 'retry-later', reason, costUsd}.
 * Options: target, gh, git, logger, workRoot, cloneDir, tirion {command, args},
 * runner, timeoutMin, originalCi.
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
  const { done } = await ensureWorktree(ctx, cloneDir, wt, branch, attempt, label);

  let sha = done;
  let summary = '';
  let costUsd = null;
  if (done) {
    ctx.logger('fixer', `${label}: already committed as ${short(done)}, skipping Tirion`);
    summary = await commitBody(ctx.git, wt, done);
  } else {
    const task = buildTask({ job, ci, attempt, lessons, originalCi: options.originalCi });
    const files = writeRunFiles(ctx.workRoot, slug, attempt, task);
    ctx.logger('fixer', `${label}: handing ${base ? 'the base CI' : 'the upgrade'} to Tirion`);
    const run = await runTirion({ worktree: wt, task, ...files, tirion: options.tirion, timeoutMin: options.timeoutMin, runner: options.runner });
    const outcome = interpretRun(run);
    costUsd = outcome.costUsd;
    if (outcome.status !== 'changed') {
      ctx.logger('fixer', `${label}: ${outcome.status} (${outcome.reason}), ${money(costUsd)}`);
      return { status: outcome.status, reason: outcome.reason, costUsd };
    }
    const status = await ctx.git(['status', '--porcelain'], { cwd: wt });
    if (status.stdout.trim() === '') {
      const reason = 'Tirion reported a change but the worktree is unchanged';
      ctx.logger('fixer', `${label}: gave-up (${reason}), ${money(costUsd)}`);
      return { status: 'gave-up', reason, costUsd };
    }
    summary = trimReason(outcome.output?.summary) || outcome.finalText || 'Tirion fix';
    ctx.logger('fixer', `${label}: Tirion finished (${outcome.outcome ?? 'no outcome'}), ${money(costUsd)}`);
    await ctx.git(['add', '-A'], { cwd: wt });
    await ctx.git(['commit', '--quiet', '-m', commitMessage(job, attempt), '-m', summary], { cwd: wt });
    sha = (await ctx.git(['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim();
  }

  await ctx.git(['push', '--quiet', 'origin', branch], { cwd: wt });
  const filesChanged = await changedFiles(ctx.git, wt, sha);
  ctx.logger('fixer', `${label}: pushed ${short(sha)} (${filesChanged.length} files), ${money(costUsd)}`);
  const result = { status: 'pushed', sha, summary, filesChanged, costUsd };

  const breaking = await checkBreaking(ctx.git, wt, sha);
  if (breaking) {
    await flagNeedsHuman(ctx, target, job, branch, breaking, statePath);
    result.needsHuman = breaking.needsHuman;
  }
  return result;
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = 'usage: node src/agents/fixer.mjs <target name> <upstream PR number|base>';

async function loadJob(target, what) {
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

async function main([name, what]) {
  if (!name || !what) throw new Error(USAGE);
  const target = findTarget(name);
  const { job, statePath } = await loadJob(target, what);
  const state = await readJson(statePath, null);
  if (!state?.ci) {
    throw new Error(`no CI result in ${path.basename(statePath)}: run "node src/agents/prep.mjs ${name} ${what}" first`);
  }
  loadEnv();
  if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is missing: the Fixer pushes to the fork');
  const attempt = (state.fixAttempts ?? 0) + 1;
  const originalCi = state.originalCi ?? state.ci;
  const result = await fix(job, state.ci, attempt, [], { target, originalCi });
  const latest = await readJson(statePath, {});
  const counted = result.status === 'retry-later' ? attempt - 1 : attempt;
  await writeJsonAtomic(statePath, { ...latest, originalCi, fixAttempts: counted, lastFix: { attempt, at: new Date().toISOString(), ...result } });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`fixer: ${err.message}`);
    process.exitCode = 1;
  });
}
