// Publish the morning report to GitHub (optional, off by default).
//
// With REPORT_REPO=owner/repo set, the finished runs/<shift date>/morning-report.md
// is written with the GitHub contents API to the same path on the branch
// night-shift/reports of that repo (created from its default branch when
// missing), with "[skip ci]" in the commit message. Its github.com URL is saved
// in runs/<shift date>/report-link.json, which crew uses as the "Read the full
// story" link. A shift publishes once: with report-link.json there, nothing is
// written again (a restart). Anything that goes wrong is logged and the local
// path is used; it never throws and gives up after `timeoutMs`.
//
// Off by default: in a public repo the report would be public.

import { existsSync } from 'node:fs';
import path from 'node:path';

import { createGitHub, GitHubError } from './github.mjs';
import { log, runsDir } from './log.mjs';
import { readJson, writeJsonAtomic } from './state.mjs';

export const REPORTS_BRANCH = 'night-shift/reports';
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_TIMEOUT_MS = 20_000;

/** REPORT_REPO as "owner/repo", null when unset, or {error} when it is not owner/repo. */
export function reportRepoSetting(env = process.env) {
  const value = String(env.REPORT_REPO ?? '').trim();
  if (!value) return null;
  if (!REPO_SLUG.test(value)) return { error: `REPORT_REPO must be owner/repo, got "${value}"` };
  return value;
}

export const reportLinkPath = (folder, root = runsDir()) => path.join(root, folder, 'report-link.json');

/** The saved link of a shift's published report, or null. */
export async function readReportLink(folder, root = runsDir()) {
  const link = await readJson(reportLinkPath(folder, root), null);
  return typeof link?.url === 'string' && link.url.startsWith('https://github.com/') ? link.url : null;
}

class PublishGuardError extends Error {}

/**
 * The only writes publishing makes: create the reports branch, and put a file
 * under runs/ on it, in `repo`. Anything else throws before a request goes out.
 */
function assertReportWrite(repo, method, apiPath, body) {
  const base = `/repos/${repo}`;
  if (method === 'POST' && apiPath === `${base}/git/refs` && body?.ref === `refs/heads/${REPORTS_BRANCH}`) return;
  if (method === 'PUT' && apiPath.startsWith(`${base}/contents/runs/`) && body?.branch === REPORTS_BRANCH) return;
  throw new PublishGuardError(`${method} ${apiPath}: publishing only writes runs/ files on ${REPORTS_BRANCH}`);
}

const notFound = (err) => err instanceof GitHubError && err.status === 404;

async function publishOnce({ repo, folder, markdown, gh }) {
  const call = async (method, apiPath, body) => {
    if (method !== 'GET') assertReportWrite(repo, method, apiPath, body);
    return (await gh.request(method, apiPath, body)).data;
  };
  const branchRef = `/repos/${repo}/git/ref/heads/${REPORTS_BRANCH}`;
  try {
    await call('GET', branchRef);
  } catch (err) {
    if (!notFound(err)) throw err;
    const info = await call('GET', `/repos/${repo}`);
    const head = await call('GET', `/repos/${repo}/git/ref/heads/${encodeURIComponent(info.default_branch)}`);
    await call('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${REPORTS_BRANCH}`, sha: head.object.sha });
  }
  const file = `runs/${folder}/morning-report.md`;
  const filePath = file.split('/').map(encodeURIComponent).join('/');
  let sha;
  try {
    sha = (await call('GET', `/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(REPORTS_BRANCH)}`))?.sha;
  } catch (err) {
    if (!notFound(err)) throw err;
  }
  await call('PUT', `/repos/${repo}/contents/${filePath}`, {
    message: `Morning report ${folder} [skip ci]`,
    content: Buffer.from(markdown, 'utf8').toString('base64'),
    branch: REPORTS_BRANCH,
    ...(sha ? { sha } : {}),
  });
  return `https://github.com/${repo}/blob/${REPORTS_BRANCH}/${filePath}`;
}

/**
 * Publish once per shift. Resolves the github.com URL, or null (not set, bad
 * setting, failed, timed out). Never throws.
 */
export async function publishReport({ folder, markdown, env = process.env, gh = null, logger = log, root = runsDir(), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const repo = reportRepoSetting(env);
  if (!repo) return null;
  if (repo.error) {
    logger('reporter', `not publishing the morning report: ${repo.error}`);
    return null;
  }
  try {
    const saved = await readReportLink(folder, root);
    if (saved || existsSync(reportLinkPath(folder, root))) {
      logger('reporter', `morning report for ${folder} was already published, not publishing it again`);
      return saved;
    }
    const client = gh ?? createGitHub({ token: env.GITHUB_TOKEN, maxRetries: 0 });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    });
    let url;
    try {
      url = await Promise.race([publishOnce({ repo, folder, markdown, gh: client }), timeout]);
    } finally {
      clearTimeout(timer);
    }
    await writeJsonAtomic(reportLinkPath(folder, root), { url, repo, branch: REPORTS_BRANCH, at: new Date().toISOString() });
    logger('reporter', `published the morning report to ${url}`);
    return url;
  } catch (err) {
    logger('reporter', `could not publish the morning report to ${repo} (${err?.message ?? err}), using the local path`);
    return null;
  }
}
