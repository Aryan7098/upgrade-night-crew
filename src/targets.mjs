// Targets in targets.json are either a fork ("upstream" is someone else's repo,
// "fork" is yours) or a repo you own directly ("upstream" and "fork" are the
// same repo). Either way the crew only ever writes night-shift/ branches and
// its own night-shift PRs: never the default branch, never the bot's PR or its
// branch. The guards below make that a hard rule for the night loop.

export const CREW_PREFIX = 'night-shift/';

const lower = (slug) => String(slug ?? '').toLowerCase();

/** True when the target is a repo the user owns directly (upstream = fork). */
export function isOwnRepo(target) {
  return Boolean(target?.fork) && lower(target.fork) === lower(target.upstream);
}

export const isCrewBranch = (ref) => String(ref ?? '').replace(/^refs\/heads\//, '').startsWith(CREW_PREFIX);

export class CrewGuardError extends Error {
  constructor(message) {
    super(`refused: ${message}`);
    this.name = 'CrewGuardError';
  }
}

/** Throws unless `branch` is a night-shift/ branch. */
export function assertCrewBranch(branch) {
  if (!isCrewBranch(branch)) throw new CrewGuardError(`the crew only pushes night-shift/ branches, not "${branch}"`);
}

/**
 * Wrap a git function so a `push` can only update night-shift/ branches:
 * every refspec after the remote must name one (as the destination).
 */
export function guardGitPush(git) {
  return async function guardedGit(args, options) {
    if (args[0] === 'push') {
      const words = args.slice(1).filter((a) => !a.startsWith('-'));
      if (args.some((a) => a === '--all' || a === '--mirror' || a === '--tags')) throw new CrewGuardError(`git ${args.join(' ')}`);
      const refspecs = words.slice(1);
      if (refspecs.length === 0) throw new CrewGuardError('a git push must name its night-shift/ branch');
      for (const spec of refspecs) {
        const dest = spec.replace(/^\+/, '').split(':').pop();
        assertCrewBranch(dest);
      }
    }
    return git(args, options);
  };
}

const API = 'https://api.github.com';
const pathOf = (pathOrUrl) => new URL(pathOrUrl, API).pathname;
const repoOf = (p) => /^\/repos\/([^/]+\/[^/]+)(?:\/|$)/.exec(p)?.[1] ?? null;

/**
 * Wrap a GitHub client (github.mjs) so the night loop can write only:
 * - to the forks in targets.json (for an own repo, that repo);
 * - PRs and their issue threads whose head branch is night-shift/ (looked up
 *   once per PR number), labels and comments on them, and edits of comments
 *   found on them;
 * - a new PR only from a night-shift/ head branch;
 * - the ready-for-review mutation only for a crew PR it has seen;
 * - re-runs of workflow runs, and merge-upstream on a real fork only.
 * Anything else throws a CrewGuardError before a request goes out. Reads pass.
 */
export function guardCrewWrites(gh, targets) {
  const forks = new Map((targets ?? []).map((t) => [lower(t.fork), t]));
  const crewPrs = new Map(); // "owner/repo#n" -> true/false
  const crewNodes = new Set();
  const crewComments = new Set();

  const note = (repo, pr) => {
    if (!pr || typeof pr !== 'object' || !Number.isInteger(pr.number) || !pr.head) return;
    const crew = isCrewBranch(pr.head.ref) && (!pr.base?.repo?.full_name || lower(pr.base.repo.full_name) === lower(repo));
    crewPrs.set(`${lower(repo)}#${pr.number}`, crew);
    if (crew && pr.node_id) crewNodes.add(pr.node_id);
  };
  const observe = (p, data) => {
    const repo = repoOf(p);
    if (repo && /\/pulls(?:\/\d+)?$/.test(p)) for (const pr of Array.isArray(data) ? data : [data]) note(repo, pr);
    return data;
  };
  async function isCrewPr(repo, number) {
    const key = `${lower(repo)}#${number}`;
    if (!crewPrs.has(key)) note(repo, await gh.get(`/repos/${repo}/pulls/${number}`));
    return crewPrs.get(key) === true;
  }

  async function check(method, pathOrUrl, body) {
    const p = pathOf(pathOrUrl);
    if (p === '/graphql') {
      if (!crewNodes.has(body?.variables?.id)) throw new CrewGuardError('a GraphQL write for a PR that is not a night-shift PR');
      return;
    }
    const repo = repoOf(p);
    const target = repo ? forks.get(lower(repo)) : null;
    if (!target) throw new CrewGuardError(`${method} ${p}: the crew only writes to the forks in targets.json`);
    const rest = p.slice(`/repos/${repo}`.length);
    if (rest === '/merge-upstream') {
      if (isOwnRepo(target)) throw new CrewGuardError(`${repo} is your own repo: there is no fork to sync`);
      return;
    }
    if (rest === '/pulls') {
      if (method !== 'POST' || !isCrewBranch(body?.head)) throw new CrewGuardError(`a PR from "${body?.head}": only night-shift/ branches get PRs`);
      return;
    }
    const thread = /^\/(?:pulls|issues)\/(\d+)(\/labels|\/comments)?$/.exec(rest);
    if (thread) {
      if (!(await isCrewPr(repo, Number(thread[1])))) throw new CrewGuardError(`${repo} #${thread[1]} is not a night-shift PR (never the bot's PR)`);
      return;
    }
    const comment = /^\/issues\/comments\/(\d+)$/.exec(rest);
    if (comment) {
      if (!crewComments.has(`${lower(repo)}/${comment[1]}`)) throw new CrewGuardError(`comment ${comment[1]} is not on a night-shift PR`);
      return;
    }
    if (/^\/actions\/runs\/\d+\/rerun-failed-jobs$/.test(rest)) return;
    throw new CrewGuardError(`${method} ${p} is not a write the crew makes`);
  }

  return {
    ...gh,
    async get(path) {
      return observe(pathOf(path), await gh.get(path));
    },
    async getAll(path, options) {
      const items = await gh.getAll(path, options);
      const p = pathOf(path);
      observe(p, items);
      const thread = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(p);
      if (thread && (await isCrewPr(thread[1], Number(thread[2])))) for (const c of items) if (c?.id) crewComments.add(`${lower(thread[1])}/${c.id}`);
      return items;
    },
    async post(path, body) {
      await check('POST', path, body);
      return observe(pathOf(path), await gh.post(path, body));
    },
    async patch(path, body) {
      await check('PATCH', path, body);
      return gh.patch(path, body);
    },
    async request(method, path, body, options) {
      if (String(method).toUpperCase() !== 'GET') await check(String(method).toUpperCase(), path, body);
      const res = await gh.request(method, path, body, options);
      if (String(method).toUpperCase() === 'GET') observe(pathOf(path), res?.data);
      return res;
    },
  };
}
