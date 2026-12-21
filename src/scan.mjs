// Read-only scan of a repository's red Dependabot PRs ("night-shift scan").
//
// Uses the Scout's selection (bot author, bump title, failed checks), reads
// each PR's failing CI job log from the upstream repo itself (no fork, no
// pushes, no state/ writes) and asks Triage why it is red. The base result is
// the repo's default branch CI, so a PR failing the same way as the base is
// classed base-broken.
//
//   night-shift scan <owner/repo>

import { excerptFromLog } from './agents/ciwatch.mjs';
import { describePackage, redBotJobs } from './agents/scout.mjs';
import { triage } from './agents/triage.mjs';
import { GitHubError } from './github.mjs';

const FAILED = new Set(['failure', 'timed_out']);
const ANY_FAILED = new Set(['failure', 'timed_out', 'cancelled']);
const KEY_MAX = 120;
const SHORT_SHA = 7;
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const quiet = () => {};

export const NO_TOKEN_HELP = [
  'night-shift scan needs a GitHub token to read pull requests and CI logs.',
  '',
  'Set GITHUB_TOKEN (a fine-grained token with public read access is enough):',
  '  PowerShell:  $env:GITHUB_TOKEN = "github_pat_..."',
  '  bash/zsh:    export GITHUB_TOKEN=github_pat_...',
  'or put this line in the .env file in the project folder:',
  '  GITHUB_TOKEN=github_pat_...',
  '',
  'Create one at https://github.com/settings/tokens (Public repositories: read-only).',
  'Then run: night-shift scan <owner/repo>',
].join('\n');

/** Parse and validate an "owner/repo" argument. */
export function parseRepoSlug(text) {
  const slug = String(text ?? '').trim();
  if (!REPO_SLUG.test(slug)) throw new Error(`expected <owner/repo>, got "${slug || '(nothing)'}"`);
  return slug;
}

const isActions = (run) => !run.app?.slug || run.app.slug === 'github-actions';
const LOG_GONE = new Set([404, 410]);

/** The failure annotations of a check run ("path:line message"), or ''. */
async function annotationLines(gh, repo, run) {
  if (!run.output?.annotations_count) return '';
  const url = run.output.annotations_url || `/repos/${repo}/check-runs/${run.id}/annotations?per_page=100`;
  try {
    const list = await gh.getAll(url);
    return (Array.isArray(list) ? list : [])
      .map((a) => {
        const where = a.path ? `${a.path}${a.start_line ? `:${a.start_line} ` : ' '}` : '';
        return `${where}${a.title ? `${a.title}: ` : ''}${a.message ?? ''}`.trim();
      })
      .filter(Boolean)
      .join('\n');
  } catch (err) {
    if (err instanceof GitHubError) return '';
    throw err;
  }
}

/**
 * The failure of one commit in `repo`: its failing check run's log excerpt
 * (or the check summary + annotations when GitHub has no log, e.g. 410 Gone
 * after the log retention window), else a failed combined status. Returns a
 * Triage-shaped CI result.
 */
export async function failureResult(gh, repo, sha, { logger = quiet } = {}) {
  const runs = await gh.getAll(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`, { key: 'check_runs' });
  const failed = runs.filter((run) => run.status === 'completed' && ANY_FAILED.has(run.conclusion));
  const pick = failed.find((run) => FAILED.has(run.conclusion)) ?? failed[0];
  if (pick) {
    const name = pick.name ?? 'check';
    if (isActions(pick)) {
      try {
        const excerpt = excerptFromLog(await gh.getText(`/repos/${repo}/actions/jobs/${pick.id}/logs`));
        if (excerpt) return { conclusion: 'failure', failedJobs: [name], logExcerpt: excerpt };
      } catch (err) {
        if (!(err instanceof GitHubError)) throw err;
        if (!LOG_GONE.has(err.status)) {
          logger('scan', `${repo}@${String(sha).slice(0, SHORT_SHA)}: no log for ${name} (${err.status})`);
        }
      }
    }
    const annotations = await annotationLines(gh, repo, pick);
    const summary = [pick.output?.title, pick.output?.summary, annotations].filter(Boolean).join('\n');
    const text = summary ? `${name}: ${summary}` : `${name}: failed (GitHub no longer keeps the job log)`;
    return { conclusion: 'failure', failedJobs: [name], logExcerpt: text };
  }
  const status = await gh.get(`/repos/${repo}/commits/${sha}/status`);
  if (status?.state === 'failure' || status?.state === 'error') {
    const lines = (status.statuses ?? [])
      .filter((entry) => entry.state === 'failure' || entry.state === 'error')
      .map((entry) => (entry.description ? `${entry.context}: ${entry.description}` : String(entry.context ?? 'status')));
    return { conclusion: 'failure', failedJobs: lines, logExcerpt: lines.join('\n') };
  }
  return { conclusion: runs.length > 0 ? 'success' : 'no-ci', failedJobs: [], logExcerpt: '' };
}

function normalizeKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** PR rows grouped by identical key error line: [{keyLine, count, numbers}], biggest first. */
export function groupReasons(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = normalizeKey(row.keyLine);
    if (!key) continue;
    const group = groups.get(key) ?? { keyLine: row.keyLine, count: 0, numbers: [] };
    group.count += 1;
    group.numbers.push(row.number);
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((group) => group.count >= 2)
    .sort((a, b) => b.count - a.count || a.keyLine.localeCompare(b.keyLine));
}

/**
 * Scan `repo` ("owner/repo") read-only. Returns
 * {repo, defaultBranch, base: {conclusion, logExcerpt}, rows: [...]}.
 */
export async function scanRepo(repo, { gh, logger = quiet } = {}) {
  if (!gh) throw new Error('scanRepo needs a GitHub client');
  const info = await gh.get(`/repos/${repo}`);
  const defaultBranch = info?.default_branch || 'main';
  const jobs = await redBotJobs({ name: repo, upstream: repo }, { gh, logger: quiet });

  const baseCommit = await gh.get(`/repos/${repo}/commits/${encodeURIComponent(defaultBranch)}`);
  const base = await failureResult(gh, repo, baseCommit.sha, { logger });

  const rows = [];
  for (const job of jobs) {
    const ci = await failureResult(gh, repo, job.headSha, { logger });
    // The Scout already saw this commit fail; keep Triage on the failure path
    // even when the log or the check summary could not be read.
    const failing = ci.conclusion === 'failure' ? ci : { ...ci, conclusion: 'failure' };
    const verdict = triage(failing, base);
    rows.push({
      number: job.upstreamPr,
      title: job.title,
      packages: job.packages,
      redSince: String(job.createdAt ?? '').slice(0, 10) || 'unknown',
      class: verdict.class,
      keyLine: verdict.keyLine,
      headSha: job.headSha,
      url: `https://github.com/${repo}/pull/${job.upstreamPr}`,
    });
  }
  rows.sort((a, b) => b.number - a.number);
  return { repo, defaultBranch, base: { conclusion: base.conclusion, logExcerpt: base.logExcerpt }, rows };
}

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3)}...`;
}

function baseLabel(scan) {
  const branch = scan.defaultBranch || 'main';
  if (scan.base?.conclusion === 'failure') return `base ${branch} is broken`;
  if (scan.base?.conclusion === 'success') return `base ${branch} is green`;
  return `base ${branch} has no CI result`;
}

/** Printable scan output: summary line, table, and one line per shared failure reason. */
export function formatScanTable(scan) {
  const rows = scan.rows.map((row) => ({
    pr: `#${row.number}`,
    packages: row.packages?.length ? row.packages.map(describePackage).join(', ') : '(unknown)',
    redSince: row.redSince || 'unknown',
    cls: row.class,
    keyLine: truncate(oneLine(row.keyLine), KEY_MAX) || '-',
  }));
  const columns = [
    ['pr', 'PR'],
    ['packages', 'packages'],
    ['redSince', 'red since'],
    ['cls', 'class'],
    ['keyLine', 'key error line'],
  ];
  const width = {};
  for (const [key, title] of columns) {
    width[key] = key === 'keyLine' ? 0 : Math.max(title.length, ...rows.map((row) => row[key].length));
  }
  const cells = (row, key, title, isLast) => {
    if (isLast) return row ? row[key] : title;
    return (row ? row[key] : title).padEnd(width[key]);
  };
  const heading = columns.map(([key, title], i) => cells(null, key, title, i === columns.length - 1)).join('  ').trimEnd();
  const lines = [`${scan.repo}: ${rows.length} red Dependabot ${rows.length === 1 ? 'PR' : 'PRs'} (${baseLabel(scan)})`];
  if (rows.length > 0) {
    lines.push('');
    lines.push(heading);
    for (const row of rows) {
      lines.push(columns.map(([key, title], i) => cells(row, key, title, i === columns.length - 1)).join('  ').trimEnd());
    }
  }
  const groups = groupReasons(scan.rows);
  if (groups.length > 0) {
    lines.push('');
    for (const group of groups) {
      lines.push(`${group.count} PRs fail for the same CI reason: ${oneLine(group.keyLine)}`);
    }
  }
  return lines.join('\n');
}
