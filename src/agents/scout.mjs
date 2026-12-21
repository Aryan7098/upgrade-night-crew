// Scout: finds the red Dependabot/Renovate PRs on a target's upstream repo.
//
// A PR is "red" when its head commit has a failed check run (conclusion
// failure or timed_out) or a failed combined status. Each red PR becomes a job
// in state/queue.json. v1 skips grouped PRs and PRs for a subdirectory.
//
//   node src/agents/scout.mjs <target name>

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadEnv } from '../env.mjs';
import { createGitHub } from '../github.mjs';
import { log } from '../log.mjs';
import { queuePath, readJson, writeJsonAtomic } from '../state.mjs';

export const BOT_AUTHORS = new Set(['dependabot[bot]', 'renovate[bot]']);
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out']);
const SHORT_SHA = 7;

// "build(deps-dev): " and similar commit-message prefixes Dependabot can add.
const CONVENTIONAL_PREFIX = /^[a-z]+(?:\([^)]*\))?!?:\s*/i;
const GROUPED = /^the\s+(\S+)\s+group\b/i;
const SINGLE = /^(\S+)\s+from\s+(\S+)\s+to\s+(\S+)$/i;
const NAME = /^\S+$/;
const BODY_UPDATE = /Updates `([^`]+)` from (\S+) to (\S+)/g;

const trimDot = (version) => version.replace(/\.$/, '');

// "foo and bar" -> ["foo", "bar"] (the old /\s+and\s+/ split, without the backtracking).
function splitOnAnd(part) {
  const out = [];
  let current = [];
  for (const token of String(part).trim().split(/\s+/)) {
    if (!token) continue;
    if (token === 'and') {
      if (current.length > 0) out.push(current.join(' '));
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) out.push(current.join(' '));
  return out;
}

function splitDirectory(rest) {
  const at = rest.lastIndexOf(' in /');
  if (at === -1) return { rest, directory: null };
  const directory = rest.slice(at + 4).trim();
  return { rest: rest.slice(0, at).trim(), directory: directory === '/' ? null : directory };
}

/**
 * Parse a Dependabot title. Returns null when it is not a bump title, else
 * {kind: 'single'|'multi'|'grouped', packages: [{name, from, to}], directory, group}.
 * "multi" titles carry no versions; fill them from the body with versionsFromBody.
 */
export function parseTitle(title) {
  const text = String(title ?? '').trim().replace(CONVENTIONAL_PREFIX, '');
  if (!/^bump\s/i.test(text)) return null;
  const { rest, directory } = splitDirectory(text.slice(5).trim());

  const grouped = GROUPED.exec(rest);
  if (grouped) return { kind: 'grouped', group: grouped[1], packages: [], directory };

  const single = SINGLE.exec(rest);
  if (single) {
    const [, name, from, to] = single;
    return { kind: 'single', packages: [{ name, from, to: trimDot(to) }], directory };
  }

  const names = rest
    .split(',')
    .flatMap(splitOnAnd)
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length < 2 || !names.every((name) => NAME.test(name))) return null;
  return { kind: 'multi', packages: names.map((name) => ({ name, from: null, to: null })), directory };
}

/** Versions from a Dependabot body's "Updates `x` from A to B" lines. */
export function versionsFromBody(body) {
  const versions = new Map();
  for (const [, name, from, to] of String(body ?? '').matchAll(BODY_UPDATE)) {
    versions.set(name, { from: trimDot(from), to: trimDot(to) });
  }
  return versions;
}

function withBodyVersions(packages, body) {
  const versions = versionsFromBody(body);
  return packages.map((pkg) => ({ ...pkg, ...(pkg.from === null ? versions.get(pkg.name) : undefined) }));
}

/** Why a parsed title is skipped in v1, or null when it is handled. */
export function skipReason(parsed) {
  if (!parsed) return 'unrecognised title';
  if (parsed.kind === 'grouped') return 'grouped';
  if (parsed.directory) return 'subdirectory';
  return null;
}

/** True when the commit has a failed check run or a failed combined status. */
export async function isRed(gh, upstream, sha) {
  const runs = await gh.getAll(`/repos/${upstream}/commits/${sha}/check-runs?per_page=100`, {
    key: 'check_runs',
  });
  if (runs.some((run) => FAILED_CONCLUSIONS.has(run.conclusion))) return true;
  const status = await gh.get(`/repos/${upstream}/commits/${sha}/status`);
  return status?.state === 'failure';
}

export const jobId = (name, pr, sha) => `${name}#${pr}@${String(sha).slice(0, SHORT_SHA)}`;

/** "chai 4.5.0 → 6.3.0", or just the name when the versions are unknown. */
export function describePackage({ name, from, to }) {
  return from && to ? `${name} ${from} → ${to}` : name;
}

async function saveJobs(repo, jobs) {
  const file = queuePath();
  let queue = await readJson(file, []);
  if (!Array.isArray(queue)) {
    log('queue', 'ignoring old-format state/queue.json');
    queue = [];
  }
  const others = queue.filter((job) => job.repo !== repo);
  await writeJsonAtomic(file, [...others, ...jobs]);
}

/**
 * The red bot PRs of `target.upstream` as jobs (read-only: nothing is written).
 * Grouped PRs and PRs for a subdirectory are skipped, as in v1.
 */
export async function redBotJobs(target, { gh = createGitHub(), logger = log } = {}) {
  const pulls = await gh.getAll(`/repos/${target.upstream}/pulls?state=open&per_page=100`);
  const jobs = [];
  for (const pr of pulls.filter((p) => BOT_AUTHORS.has(p.user?.login))) {
    const label = `${target.name}#${pr.number}`;
    const parsed = parseTitle(pr.title);
    const reason = skipReason(parsed);
    if (reason) {
      logger('scout', `${label} skipped (${reason})`, { title: pr.title });
      continue;
    }
    if (!(await isRed(gh, target.upstream, pr.head.sha))) continue;

    const job = {
      id: jobId(target.name, pr.number, pr.head.sha),
      repo: target.name,
      upstreamPr: pr.number,
      title: pr.title,
      packages: withBodyVersions(parsed.packages, pr.body),
      headSha: pr.head.sha,
      body: pr.body ?? '',
      createdAt: pr.created_at,
    };
    jobs.push(job);
    const since = String(pr.created_at ?? '').slice(0, 10) || 'unknown';
    logger('scout', `${label} ${job.packages.map(describePackage).join(', ')}, red since ${since}`, { id: job.id });
  }
  return jobs;
}

/**
 * Scout one target: list its red bot PRs, write them to state/queue.json
 * (replacing only this repo's jobs) and return them.
 */
export async function scout(target, { gh = createGitHub(), logger = log } = {}) {
  const jobs = await redBotJobs(target, { gh, logger });
  await saveJobs(target.name, jobs);
  logger('scout', `${target.name}: ${jobs.length} red bot PRs queued`);
  return jobs;
}

/** Find a target by name in targets.json. */
export function findTarget(name, file = 'targets.json') {
  const targets = JSON.parse(readFileSync(path.resolve(file), 'utf8'));
  const target = targets.find((t) => t.name === name);
  if (!target) {
    const known = targets.map((t) => t.name).join(', ');
    throw new Error(`unknown target "${name}" (known: ${known})`);
  }
  return target;
}

async function main(argv) {
  const name = argv[0];
  if (!name) throw new Error('usage: node src/agents/scout.mjs <target name>');
  const target = findTarget(name);
  loadEnv();
  if (!process.env.GITHUB_TOKEN) log('scout', 'GITHUB_TOKEN missing: using unauthenticated requests (60/hour)');
  const jobs = await scout(target);
  console.log(JSON.stringify(jobs, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`scout: ${err.message}`);
    process.exitCode = 1;
  });
}
