// Prep: gets an upgrade ready for the fork's CI. No target code runs here:
// installs and tests run on the fork's GitHub Actions.
//
//   syncFork(target)            fork default branch = upstream's
//   clone(target)               blob-less clone in work/<name>, "upstream" remote
//   checkBase(target)           night-shift/base = default + empty commit, draft PR
//   prepUpgrade(job, baseRef)   night-shift/pr-<n> = baseRef + the bot's commits, draft PR
//
// Every step is idempotent: an existing branch or open PR is reused.
//
//   node src/agents/prep.mjs <name> base
//   node src/agents/prep.mjs <name> <upstream PR number>

import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadEnv } from '../env.mjs';
import { createGit } from '../git.mjs';
import { createGitHub, GitHubError } from '../github.mjs';
import { log } from '../log.mjs';
import { noCrossRefs, upstreamRef } from '../refs.mjs';
import { queuePath, readJson, stateDir, writeJsonAtomic } from '../state.mjs';
import { assertCrewBranch, isOwnRepo } from '../targets.mjs';
import { rerunFailedJobs, waitForCi } from './ciwatch.mjs';
import { findTarget } from './scout.mjs';
import { triage } from './triage.mjs';

export const LABEL = 'night-shift';
export const BASE_BRANCH = 'night-shift/base';
const BASE_COMMIT = 'chore: night-shift CI health check';
const BASE_TITLE = '[night-shift] CI health check';
const SYNC_REFUSED = new Set([409, 422]);

export const workDir = () => path.resolve(process.env.NIGHT_SHIFT_WORK_DIR || 'work');
export const baseStatePath = (name) => path.join(stateDir(), `base-${name}.json`);
export const upgradeStatePath = (name, upstreamPr) => path.join(stateDir(), `upgrade-${name}-${upstreamPr}.json`);
export const upgradeBranch = (upstreamPr) => `night-shift/pr-${upstreamPr}`;
const repoUrl = (slug) => `https://github.com/${slug}.git`;
const short = (sha) => String(sha).slice(0, 7);

function context(options = {}) {
  return {
    gh: options.gh ?? createGitHub(),
    git: options.git ?? createGit(),
    logger: options.logger ?? log,
    workRoot: options.workRoot ?? workDir(),
  };
}

/** Fast-forward (or merge) the fork's default branch to upstream's. */
export async function syncFork(target, options = {}) {
  const { gh, logger } = context(options);
  if (isOwnRepo(target)) {
    // upstream = fork: your own repo, nothing to sync.
    logger('prep', `${target.name}: your own repo (${target.fork}), no fork to sync`);
    return { synced: false, mergeType: null, message: 'own repo', ownRepo: true };
  }
  try {
    const res = await gh.post(`/repos/${target.fork}/merge-upstream`, { branch: target.defaultBranch });
    const mergeType = res?.merge_type ?? 'none';
    logger('prep', `${target.name}: fork ${target.defaultBranch} synced with upstream (${mergeType})`, {
      message: res?.message,
    });
    return { synced: true, mergeType, message: res?.message ?? '' };
  } catch (err) {
    if (!(err instanceof GitHubError) || !SYNC_REFUSED.has(err.status)) throw err;
    logger('prep', `${target.name}: could not sync the fork (${err.status}), using its ${target.defaultBranch} as is`);
    return { synced: false, mergeType: null, message: err.message };
  }
}

/** Blob-less clone of the fork in work/<name> (reused and fetched if present). */
export async function clone(target, options = {}) {
  const { git, logger, workRoot } = context(options);
  const dir = path.join(workRoot, target.name);
  if (existsSync(path.join(dir, '.git'))) {
    await git(['fetch', '--prune', 'origin'], { cwd: dir });
    logger('prep', `${target.name}: reusing the clone, fetched origin`);
  } else {
    mkdirSync(workRoot, { recursive: true });
    await git(['clone', '--filter=blob:none', repoUrl(target.fork), dir], { cwd: workRoot });
    logger('prep', `${target.name}: cloned ${target.fork} (blob-less)`);
  }
  // An own repo has no separate upstream: the bot's PR is fetched from origin.
  if (!isOwnRepo(target)) {
    const upstream = await git(['remote', 'get-url', 'upstream'], { cwd: dir, allowFail: true });
    if (upstream.code !== 0) await git(['remote', 'add', 'upstream', repoUrl(target.upstream)], { cwd: dir });
  }
  return dir;
}

async function remoteSha(git, dir, branch) {
  const { stdout } = await git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { cwd: dir });
  return stdout.trim().split(/\s+/)[0] || null;
}

async function headSha(git, dir) {
  return (await git(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
}

// Start from a clean worktree: a kill mid-merge leaves MERGE_HEAD and conflicts.
async function startFresh(git, dir, branch, from) {
  await git(['reset', '--hard', '--quiet'], { cwd: dir, allowFail: true });
  await git(['checkout', '--quiet', '-B', branch, from], { cwd: dir });
}

/**
 * Reuse the open PR for `branch` or open a draft one; make sure it is labelled.
 * Title and body go through noCrossRefs so nothing links back upstream.
 */
async function ensurePr({ gh, logger }, target, { branch, title, body }) {
  const owner = target.fork.split('/')[0];
  const head = encodeURIComponent(`${owner}:${branch}`);
  const open = await gh.get(`/repos/${target.fork}/pulls?state=open&head=${head}`);
  let pr = Array.isArray(open) ? open[0] : undefined;
  const reused = Boolean(pr);
  if (!pr) {
    pr = await gh.post(`/repos/${target.fork}/pulls`, {
      title: noCrossRefs(title),
      head: branch,
      base: target.defaultBranch,
      body: noCrossRefs(body),
      draft: true,
    });
  }
  if (!(pr.labels ?? []).some((label) => label.name === LABEL)) {
    await gh.post(`/repos/${target.fork}/issues/${pr.number}/labels`, { labels: [LABEL] });
  }
  logger('prep', `${target.name}: ${reused ? 'reusing' : 'opened'} draft PR #${pr.number} for ${branch}`);
  return { number: pr.number, url: pr.html_url, reused };
}

/**
 * night-shift/base = fork default branch + one empty commit, pushed, with a
 * draft PR so the fork's CI tests the base on its own. Returns {branch, headSha, pr}.
 */
export async function checkBase(target, options = {}) {
  const ctx = context(options);
  const dir = await clone(target, ctx);
  let sha = await remoteSha(ctx.git, dir, BASE_BRANCH);
  if (sha) {
    ctx.logger('prep', `${target.name}: reusing ${BASE_BRANCH} at ${short(sha)}`);
  } else {
    await startFresh(ctx.git, dir, BASE_BRANCH, `origin/${target.defaultBranch}`);
    await ctx.git(['commit', '--quiet', '--allow-empty', '-m', BASE_COMMIT], { cwd: dir });
    sha = await headSha(ctx.git, dir);
    assertCrewBranch(BASE_BRANCH);
    await ctx.git(['push', '--quiet', 'origin', BASE_BRANCH], { cwd: dir });
    ctx.logger('prep', `${target.name}: pushed ${BASE_BRANCH} at ${short(sha)}`);
  }
  const body =
    `An empty commit on top of \`${target.defaultBranch}\`, so this fork's CI shows whether the base ` +
    'is healthy before any upgrade is tested on it. Opened by Upgrade Night Crew; it never merges.';
  const pr = await ensurePr(ctx, target, { branch: BASE_BRANCH, title: BASE_TITLE, body });
  return { branch: BASE_BRANCH, headSha: sha, pr };
}

function upgradeBody(target, job, baseRef) {
  // Written as code, not a link: a link would show up on the upstream PR.
  return [
    `Night-shift copy of ${upstreamRef(target.upstream, job.upstreamPr)} (${job.title}).${isOwnRepo(target) ? ' The original PR and its branch are left exactly as they are.' : ''}`,
    '',
    baseRef === BASE_BRANCH
      ? `Built on \`${BASE_BRANCH}\` (see the base PR, which fixes this fork's CI) plus the bot's commit(s), so this fork's CI tests the upgrade on a healthy base.`
      : `Built from \`${baseRef}\` plus the bot's commit(s), so this fork's CI tests the upgrade.`,
    'It stays a draft until CI and the SonarQube quality gate pass. Opened by Upgrade Night Crew; it never merges.',
  ].join('\n');
}

/**
 * night-shift/pr-<n> = baseRef + the upstream bot PR's commits, pushed, with a
 * draft PR into the fork's default branch. Resolves
 * {status: 'ready', branch, baseRef, headSha, pr} or
 * {status: 'needs-human', reason: 'merge conflict', branch, baseRef}.
 */
export async function prepUpgrade(job, baseRef, options = {}) {
  const ctx = context(options);
  const target = options.target ?? findTarget(job.repo);
  const ref = baseRef || target.defaultBranch;
  const dir = await clone(target, ctx);
  const branch = upgradeBranch(job.upstreamPr);
  const label = `${target.name}#${job.upstreamPr}`;

  let sha = await remoteSha(ctx.git, dir, branch);
  if (sha) {
    ctx.logger('prep', `${label}: reusing ${branch} at ${short(sha)}`);
  } else {
    const own = isOwnRepo(target);
    // Read-only: the bot's PR head, from upstream (a fork) or origin (an own repo).
    await ctx.git(['fetch', '--quiet', own ? 'origin' : 'upstream', `pull/${job.upstreamPr}/head`], { cwd: dir });
    await startFresh(ctx.git, dir, branch, `origin/${ref}`);
    // In an own repo the bot's branch lives next to ours: --no-ff gives night-shift/pr-<n> its own
    // commit, so its CI runs are its own and it never points at the bot's commit.
    const merge = await ctx.git(['merge', '--no-edit', ...(own ? ['--no-ff'] : []), 'FETCH_HEAD'], { cwd: dir, allowFail: true });
    if (merge.code !== 0) {
      await ctx.git(['merge', '--abort'], { cwd: dir, allowFail: true });
      if (!/CONFLICT|Automatic merge failed/.test(`${merge.stdout}\n${merge.stderr}`)) {
        throw new Error(`${label}: git merge failed (exit ${merge.code}): ${merge.stderr.trim()}`);
      }
      ctx.logger('prep', `${label}: merge conflict on ${ref}, needs a human`);
      return { status: 'needs-human', reason: 'merge conflict', branch, baseRef: ref };
    }
    sha = await headSha(ctx.git, dir);
    assertCrewBranch(branch);
    await ctx.git(['push', '--quiet', 'origin', branch], { cwd: dir });
    ctx.logger('prep', `${label}: pushed ${branch} (${ref} + upstream PR) at ${short(sha)}`);
  }
  const pr = await ensurePr(ctx, target, {
    branch,
    title: `[night-shift] ${job.title}`,
    body: upgradeBody(target, job, ref),
  });
  return { status: 'ready', branch, baseRef: ref, headSha: sha, pr };
}

/** state/base-<name>.json, written by "prep <name> base", or null. */
export async function readBaseState(name) {
  return readJson(baseStatePath(name), null);
}

/**
 * Branch upgrades start from: night-shift/base when it has Tirion fix commits
 * (state.needsFix, set only by the night loop from the Fixer's attempts).
 */
export function baseRefFor(target, baseState) {
  return baseState?.needsFix ? BASE_BRANCH : target.defaultBranch;
}

/**
 * Wait for CI and triage it. A flaky-infra result gets its failed jobs re-run
 * once, re-polling the same runs. Resolves {class, keyLine, ci, rerun}.
 */
export async function watchAndTriage(fork, sha, baseCi, options = {}) {
  const { gh, logger } = context(options);
  const wait = { gh, logger, ...options.wait };
  let ci = await waitForCi(fork, sha, wait);
  let result = triage(ci, baseCi);
  let rerun = false;
  let minAttempts = {};
  const runIds = [...new Set(ci.failedJobs.map((job) => job.runId).filter(Boolean))];
  if (result.class === 'flaky-infra' && runIds.length > 0) {
    logger('triage', `${fork}@${short(sha)} looks flaky (${result.keyLine}), re-running once`);
    try {
      ({ minAttempts } = await rerunFailedJobs(fork, runIds, { gh, logger, ...(wait.sleep ? { sleep: wait.sleep } : {}), ...(wait.now ? { now: wait.now } : {}) }));
      rerun = true;
    } catch (err) {
      if (!(err instanceof GitHubError) || err.status < 400 || err.status > 499) throw err;
      // Treat it as a re-run that failed again: same CI result, not flaky.
      // triage() already ruled out base-broken, so this is a code break.
      const why = err.message.slice(err.message.indexOf('failed: ') + 'failed: '.length);
      logger('triage', `${fork}@${short(sha)} could not re-run: ${why}, treating as not flaky`);
      result = { class: 'code-break', keyLine: result.keyLine };
    }
    if (rerun) {
      ci = await waitForCi(fork, sha, { ...wait, runIds, minAttempts });
      result = triage(ci, baseCi);
    }
  }
  const detail = result.keyLine ? `: ${result.keyLine}` : '';
  logger('triage', `${fork}@${short(sha)} ${result.class}${detail}`);
  return { ...result, ci, rerun };
}

/**
 * Write a newer triage result into a job's state file: `fields` replace the
 * current ones, the result is appended to `history`, and everything else the
 * Fixer or Gatekeeper wrote (attempts, needsHuman, fixAttempts) is kept.
 */
export async function saveTriage(file, result, sha, fields) {
  const prev = await readJson(file, {});
  const entry = { at: new Date().toISOString(), sha, class: result.class, keyLine: result.keyLine ?? '' };
  await writeJsonAtomic(file, { ...prev, ...fields, history: [...(prev.history ?? []), entry] });
}

/**
 * "prep <name> base": check the base's CI and record the result (class, key
 * line, CI, history). needsFix and baseRef mean "night-shift/base has Tirion
 * fix commits"; only the night loop sets them, so they are kept as they are.
 */
export async function runBase(target, ctx) {
  const base = await checkBase(target, ctx);
  const result = await watchAndTriage(target.fork, base.headSha, null, ctx);
  // Still red after the flaky re-run: the base itself is broken.
  const red = result.ci.conclusion === 'failure';
  const cls = red ? 'base-broken' : result.class;
  await saveTriage(baseStatePath(target.name), result, base.headSha, {
    name: target.name,
    checkedAt: new Date().toISOString(),
    headSha: base.headSha,
    pr: base.pr.number,
    class: cls,
    keyLine: result.keyLine,
    ci: result.ci,
  });
  return { class: cls, keyLine: result.keyLine, pr: base.pr.url, headSha: base.headSha };
}

async function runUpgrade(target, upstreamPr, ctx) {
  const queue = await readJson(queuePath(), []);
  const jobs = Array.isArray(queue) ? queue : [];
  const job = jobs.find((j) => j.repo === target.name && j.upstreamPr === upstreamPr);
  if (!job) {
    throw new Error(`no queued job for ${target.name}#${upstreamPr}: run "node src/agents/scout.mjs ${target.name}" first`);
  }
  const baseState = await readBaseState(target.name);
  const prep = await prepUpgrade(job, baseRefFor(target, baseState), { ...ctx, target });
  if (prep.status !== 'ready') return { class: prep.status, keyLine: prep.reason, branch: prep.branch };
  const result = await watchAndTriage(target.fork, prep.headSha, baseState?.ci ?? null, ctx);
  // The Fixer reads its CI excerpt from here.
  await saveTriage(upgradeStatePath(target.name, upstreamPr), result, prep.headSha, {
    name: target.name,
    upstreamPr,
    jobId: job.id,
    checkedAt: new Date().toISOString(),
    branch: prep.branch,
    baseRef: prep.baseRef,
    headSha: prep.headSha,
    pr: prep.pr.number,
    class: result.class,
    keyLine: result.keyLine,
    ci: result.ci,
  });
  return { class: result.class, keyLine: result.keyLine, pr: prep.pr.url, headSha: prep.headSha, baseRef: prep.baseRef };
}

const USAGE = 'usage: node src/agents/prep.mjs <target name> base|<upstream PR number>';

async function main([name, what]) {
  if (!name || !what) throw new Error(USAGE);
  const upstreamPr = what === 'base' ? null : Number(what);
  if (upstreamPr !== null && !Number.isInteger(upstreamPr)) throw new Error(USAGE);
  const target = findTarget(name);
  loadEnv();
  if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is missing: prep pushes branches and opens PRs on the fork');
  const ctx = { gh: createGitHub(), git: createGit() };
  await syncFork(target, ctx);
  const summary = upstreamPr === null ? await runBase(target, ctx) : await runUpgrade(target, upstreamPr, ctx);
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`prep: ${err.message}`);
    process.exitCode = 1;
  });
}
