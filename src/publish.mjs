// Publish the morning report to GitHub (optional, off by default).
//
// With REPORT_REPO=owner/repo set, the finished report is written with the
// GitHub contents API to the branch night-shift/reports of that repo (created
// from its default branch when missing), each commit with "[skip ci]":
//
//   runs/<shift date>/morning-report.md     the report (needed: without it nothing counts)
//   runs/<shift date>/morning-report.html   the page
//   .nojekyll, index.html                   so GitHub Pages serves the branch as it is;
//                                           index.html sends visitors to the newest page
//
// With REPORT_SITE=https://<user>.github.io/<repo> set as well (GitHub Pages:
// Settings > Pages > Deploy from a branch > night-shift/reports > / (root)), it then
// waits until <REPORT_SITE>/runs/<shift date>/morning-report.html answers 200,
// every 5 s for 2 minutes at most, and links to that page; otherwise to the
// markdown file on github.com. The chosen link goes to
// runs/<shift date>/report-link.json, which crew uses as the "Read the full
// story" link. A shift publishes once: with report-link.json there, nothing is
// written again (a restart). Anything that goes wrong is logged and the markdown
// link or the local path is used; it never throws.
//
// Off by default: in a public repo the report would be public.

import { existsSync } from 'node:fs';
import path from 'node:path';

import { createGitHub, GitHubError } from './github.mjs';
import { log, runsDir } from './log.mjs';
import { readJson, writeJsonAtomic } from './state.mjs';

export const REPORTS_BRANCH = 'night-shift/reports';
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FOLDER = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/;
const DEFAULT_TIMEOUT_MS = 60_000;
export const SITE_POLL_MS = 5_000;
export const SITE_WAIT_MS = 2 * 60_000;
const SITE_REQUEST_MS = 10_000;
const ROOT_FILES = new Set(['.nojekyll', 'index.html']);

/** REPORT_REPO as "owner/repo", null when unset, or {error} when it is not owner/repo. */
export function reportRepoSetting(env = process.env) {
  const value = String(env.REPORT_REPO ?? '').trim();
  if (!value) return null;
  if (!REPO_SLUG.test(value)) return { error: `REPORT_REPO must be owner/repo, got "${value}"` };
  return value;
}

/** REPORT_SITE as an https:// URL without a trailing slash, null when unset, or {error}. */
export function reportSiteSetting(env = process.env) {
  const value = String(env.REPORT_SITE ?? '').trim();
  if (!value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return { error: `REPORT_SITE must be an https:// URL, got "${value}"` };
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) {
    return { error: `REPORT_SITE must be a plain https:// URL (no login, query or #), got "${value}"` };
  }
  let site = `${url.origin}${url.pathname}`;
  while (site.endsWith('/')) site = site.slice(0, -1);
  return site;
}

export const reportLinkPath = (folder, root = runsDir()) => path.join(root, folder, 'report-link.json');

/** The saved link of a shift's published report (the page or the markdown file), or null. */
export async function readReportLink(folder, root = runsDir()) {
  const link = await readJson(reportLinkPath(folder, root), null);
  return typeof link?.url === 'string' && link.url.startsWith('https://') ? link.url : null;
}

class PublishGuardError extends Error {}

/** The repo file a contents API path names, decoded; null when it is not one. */
function contentsFile(base, apiPath) {
  const prefix = `${base}/contents/`;
  if (!apiPath.startsWith(prefix) || apiPath.includes('?')) return null;
  try {
    return apiPath.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
}

/**
 * The only writes publishing makes, in `repo` only: create night-shift/reports,
 * and put runs/ files, .nojekyll or index.html on it. Anything else throws
 * before a request goes out.
 */
export function assertReportWrite(repo, method, apiPath, body) {
  const base = `/repos/${repo}`;
  if (method === 'POST' && apiPath === `${base}/git/refs` && body?.ref === `refs/heads/${REPORTS_BRANCH}`) return;
  if (method === 'PUT' && body?.branch === REPORTS_BRANCH) {
    const file = contentsFile(base, apiPath);
    const parts = file?.split('/') ?? [];
    const safe = parts.length > 0 && parts.every((p) => p !== '' && p !== '.' && p !== '..');
    if (safe && (ROOT_FILES.has(file) || (parts[0] === 'runs' && parts.length >= 3))) return;
  }
  throw new PublishGuardError(`${method} ${apiPath}: publishing only writes runs/ files, .nojekyll and index.html on ${REPORTS_BRANCH} of ${repo}`);
}

const notFound = (err) => err instanceof GitHubError && err.status === 404;
const encodePath = (file) => file.split('/').map(encodeURIComponent).join('/');
const escapeHtml = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/** The site's front page: sends the visitor to the newest report, with a plain link as a fallback. No script. */
export function indexHtml(folder) {
  const href = escapeHtml(`${encodePath(`runs/${folder}`)}/morning-report.html`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Night crew: the newest morning report</title>
<meta http-equiv="refresh" content="0; url=${href}">
</head>
<body>
<p>The newest morning report is <a href="${href}">the report of ${escapeHtml(folder)}</a>.</p>
</body>
</html>
`;
}

/** Write the report files. Resolves {markdownUrl, htmlOk}; throws when the markdown could not be written. */
async function publishFiles({ repo, folder, markdown, html, gh, logger }) {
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
  const put = async (file, text) => {
    const filePath = encodePath(file);
    let sha;
    try {
      sha = (await call('GET', `/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(REPORTS_BRANCH)}`))?.sha;
    } catch (err) {
      if (!notFound(err)) throw err;
    }
    await call('PUT', `/repos/${repo}/contents/${filePath}`, {
      message: `Morning report ${folder}: ${file} [skip ci]`,
      content: Buffer.from(text, 'utf8').toString('base64'),
      branch: REPORTS_BRANCH,
      ...(sha ? { sha } : {}),
    });
  };
  const mdFile = `runs/${folder}/morning-report.md`;
  await put(mdFile, markdown);
  const markdownUrl = `https://github.com/${repo}/blob/${REPORTS_BRANCH}/${encodePath(mdFile)}`;
  // The page and the site files are extra: if they fail, the markdown link still works.
  let htmlOk = false;
  if (typeof html === 'string' && html !== '') {
    try {
      await put(`runs/${folder}/morning-report.html`, html);
      htmlOk = true;
      await put('.nojekyll', '');
      await put('index.html', indexHtml(folder));
    } catch (err) {
      logger('reporter', `${htmlOk ? 'the site files' : 'the report page'} could not be published (${err?.message ?? err}), linking to the markdown file`);
    }
  }
  return { markdownUrl, htmlOk };
}

/**
 * Ask `url` every `intervalMs` until it answers 200, for `maxWaitMs` at most.
 * Resolves {live, why}. Never throws.
 */
export async function waitForPage(url, { fetch = (...a) => globalThis.fetch(...a), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, intervalMs = SITE_POLL_MS, maxWaitMs = SITE_WAIT_MS } = {}) {
  const started = now();
  let last = 'no answer';
  for (;;) {
    try {
      const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(SITE_REQUEST_MS) });
      if (res.status === 200) return { live: true, why: '' };
      last = `it answered ${res.status}`;
    } catch (err) {
      last = `no answer (${err?.name === 'TimeoutError' ? 'timed out' : (err?.code ?? err?.message ?? err)})`;
    }
    if (now() - started + intervalMs > maxWaitMs) return { live: false, why: `${last} after ${Math.round((now() - started) / 1000)} s` };
    await sleep(intervalMs);
  }
}

/**
 * Publish once per shift. Resolves the chosen https:// URL (the page, else the
 * markdown file), or null (not set, bad setting, failed, timed out). Never throws.
 * `site` (tests): {fetch, sleep, now} for the page check.
 */
export async function publishReport({ folder, markdown, html = null, env = process.env, gh = null, logger = log, root = runsDir(), timeoutMs = DEFAULT_TIMEOUT_MS, site = {} } = {}) {
  const repo = reportRepoSetting(env);
  if (!repo) return null;
  if (repo.error) {
    logger('reporter', `not publishing the morning report: ${repo.error}`);
    return null;
  }
  if (!FOLDER.test(String(folder ?? '')) || String(folder).split('/').includes('..')) {
    logger('reporter', `not publishing the morning report: "${folder}" is not a runs/ folder name`);
    return null;
  }
  let siteUrl = reportSiteSetting(env);
  if (siteUrl?.error) {
    logger('reporter', `not checking the report page: ${siteUrl.error}`);
    siteUrl = null;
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
    let files;
    try {
      files = await Promise.race([publishFiles({ repo, folder, markdown, html, gh: client, logger }), timeout]);
    } finally {
      clearTimeout(timer);
    }
    const { markdownUrl, htmlOk } = files;
    const record = { url: markdownUrl, markdownUrl, pageUrl: null, page: 'off', repo, branch: REPORTS_BRANCH, at: new Date().toISOString() };
    if (!siteUrl) {
      await writeJsonAtomic(reportLinkPath(folder, root), record);
      logger('reporter', `published the morning report to ${markdownUrl}`);
      return markdownUrl;
    }
    if (!htmlOk) {
      await writeJsonAtomic(reportLinkPath(folder, root), { ...record, page: 'not-published' });
      logger('reporter', `published the morning report to ${markdownUrl} (the page was not published, so Discord links to the markdown file)`);
      return markdownUrl;
    }
    // Saved before the wait: a restart during it does not publish again.
    const pageUrl = `${siteUrl}/${encodePath(`runs/${folder}`)}/morning-report.html`;
    await writeJsonAtomic(reportLinkPath(folder, root), { ...record, pageUrl, page: 'checking' });
    logger('reporter', `published the morning report; waiting for ${pageUrl} (every ${SITE_POLL_MS / 1000} s, at most ${SITE_WAIT_MS / 60_000} min)`);
    const { live, why } = await waitForPage(pageUrl, site);
    const url = live ? pageUrl : markdownUrl;
    await writeJsonAtomic(reportLinkPath(folder, root), { ...record, url, pageUrl, page: live ? 'live' : 'not-live', at: new Date().toISOString() });
    if (live) logger('reporter', `the report page is live: ${pageUrl}`);
    else logger('reporter', `the report page ${pageUrl} did not answer 200 (${why}), linking to the markdown file ${markdownUrl}`);
    return url;
  } catch (err) {
    logger('reporter', `could not publish the morning report to ${repo} (${err?.message ?? err}), using the local path`);
    return null;
  }
}
