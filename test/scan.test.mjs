import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { main, USAGE } from '../src/cli.mjs';
import { GitHubError } from '../src/github.mjs';
import { failureResult, formatScanTable, groupReasons, NO_TOKEN_HELP, parseRepoSlug, scanRepo } from '../src/scan.mjs';

const REPO = 'acme/widgets';
const BASE_ERROR = 'Cache service responded with 400';
const CHAI_ERROR = 'ERR_UNKNOWN_FILE_EXTENSION: Unknown file extension ".ts"';
const FLAKY_ERROR = 'The operation was canceled.';

const WORKFLOW = { slug: 'github-actions' };
const failed = (id, name = 'test') => [{ id, name, status: 'completed', conclusion: 'failure', app: WORKFLOW }];
const log = (line) => `2026-12-20T00:00:00Z ${line}\n`;

function fakeGitHub({ baseBroken = true } = {}) {
  const pulls = [
    { number: 101, title: 'Bump chai from 4.5.0 to 6.3.0', user: { login: 'dependabot[bot]' }, head: { sha: 'aaaaaaa' }, created_at: '2026-09-01T00:00:00Z', body: '' },
    { number: 103, title: 'Bump jest from 29.7.0 to 30.0.0', user: { login: 'dependabot[bot]' }, head: { sha: 'ccccccc' }, created_at: '2026-09-03T00:00:00Z', body: '' },
    { number: 104, title: 'Bump left-pad from 1.0.0 to 1.1.0', user: { login: 'rename-bot' }, head: { sha: 'ggggggg' }, created_at: '2026-09-04T00:00:00Z', body: '' },
    { number: 105, title: 'Bump the lint group with 2 updates', user: { login: 'dependabot[bot]' }, head: { sha: 'hhhhhhh' }, created_at: '2026-09-05T00:00:00Z', body: '' },
    { number: 106, title: 'Fix the flaky test', user: { login: 'human' }, head: { sha: 'iiiiiii' }, created_at: '2026-09-06T00:00:00Z', body: '' },
    { number: 107, title: 'Bump eslint from 9.0.0 to 10.0.0', user: { login: 'dependabot[bot]' }, head: { sha: 'eeeeeee' }, created_at: '2026-09-07T00:00:00Z', body: '' },
    { number: 109, title: 'Bump next from 15.0.0 to 16.0.0', user: { login: 'dependabot[bot]' }, head: { sha: 'fffffff' }, created_at: '2026-11-09T00:00:00Z', body: '' },
  ];
  const checkRuns = {
    base111: baseBroken ? failed(900) : [{ id: 900, name: 'test', status: 'completed', conclusion: 'success', app: WORKFLOW }],
    aaaaaaa: failed(901),
    ccccccc: failed(903),
    eeeeeee: failed(907),
    fffffff: failed(909),
    ddddddd: [{ id: 910, name: 'test', status: 'completed', conclusion: 'success', app: WORKFLOW }],
  };
  const logs = {
    900: log(`##[error]${BASE_ERROR}`),
    901: log(`##[error]${CHAI_ERROR}`),
    903: log(`##[error]${BASE_ERROR}`),
    907: log(`##[error]${FLAKY_ERROR}`),
    909: log(`##[error]${BASE_ERROR}`),
  };
  return {
    pulls,
    checkRuns,
    logs,
    async get(url) {
      if (url === `/repos/${REPO}`) return { default_branch: 'main' };
      if (url === `/repos/${REPO}/commits/main`) return { sha: 'base111' };
      const status = /\/commits\/[^/]+\/status$/.exec(url);
      if (status) return { state: 'success', statuses: [] };
      throw new Error(`unexpected GET ${url}`);
    },
    async getAll(url, { key } = {}) {
      if (url === `/repos/${REPO}/pulls?state=open&per_page=100` && key === undefined) return pulls;
      const checks = /\/commits\/([^/]+)\/check-runs\?per_page=100$/.exec(url);
      if (checks && key === 'check_runs') return checkRuns[checks[1]] ?? [];
      throw new Error(`unexpected getAll ${url}`);
    },
    async getText(url) {
      const job = /\/actions\/jobs\/(\d+)\/logs$/.exec(url);
      if (job && logs[job[1]]) return logs[job[1]];
      throw new GitHubError('GET', url, 404, 'Not Found');
    },
  };
}

describe('parseRepoSlug', () => {
  it('accepts owner/repo and rejects anything else', () => {
    assert.equal(parseRepoSlug(' immutable-js/immutable-js '), 'immutable-js/immutable-js');
    assert.equal(parseRepoSlug('acme/my.repo_1-x'), 'acme/my.repo_1-x');
    assert.throws(() => parseRepoSlug('just-a-name'), /expected <owner\/repo>/);
    assert.throws(() => parseRepoSlug('acme/widgets/extra'), /expected <owner\/repo>/);
    assert.throws(() => parseRepoSlug(''), /expected <owner\/repo>/);
    assert.throws(() => parseRepoSlug('acme/widgets?state=all'), /expected <owner\/repo>/);
  });
});

describe('scanRepo', () => {
  it('triages each red bot PR against the base CI result', async () => {
    const gh = fakeGitHub();
    const scan = await scanRepo(REPO, { gh });
    assert.equal(scan.repo, REPO);
    assert.equal(scan.defaultBranch, 'main');
    assert.equal(scan.base.conclusion, 'failure');
    assert.deepEqual(
      scan.rows.map((r) => [r.number, r.class, r.keyLine]),
      [
        [109, 'base-broken', BASE_ERROR],
        [107, 'flaky-infra', FLAKY_ERROR],
        [103, 'base-broken', BASE_ERROR],
        [101, 'code-break', CHAI_ERROR],
      ],
    );
    assert.deepEqual(scan.rows.at(-1).packages, [{ name: 'chai', from: '4.5.0', to: '6.3.0' }]);
    assert.equal(scan.rows.at(-1).redSince, '2026-09-01');
  });

  it('a green base turns the cache failure into a flaky-infra one', async () => {
    const scan = await scanRepo(REPO, { gh: fakeGitHub({ baseBroken: false }) });
    assert.equal(scan.base.conclusion, 'success');
    assert.deepEqual(
      scan.rows.map((r) => [r.number, r.class]),
      [
        [109, 'flaky-infra'],
        [107, 'flaky-infra'],
        [103, 'flaky-infra'],
        [101, 'code-break'],
      ],
    );
  });
});

describe('formatScanTable', () => {
  it('prints a table with PR, packages, red since, class and key error line, then the shared-cause line', async () => {
    const scan = await scanRepo(REPO, { gh: fakeGitHub() });
    const text = formatScanTable(scan);
    const lines = text.split('\n');
    assert.equal(lines[0], `${REPO}: 4 red Dependabot PRs (base main is broken)`);
    assert.match(lines[2], /^PR\s+packages\s+red since\s+class\s+key error line$/);
    const row101 = lines.find((l) => l.includes('#101'));
    assert.match(row101, /chai 4\.5\.0 → 6\.3\.0/);
    assert.match(row101, /2026-09-01/);
    assert.match(row101, /code-break/);
    assert.ok(row101.endsWith(CHAI_ERROR));
    assert.ok(lines.find((l) => l.includes('#103')).includes('base-broken'));
    assert.ok(lines.find((l) => l.includes('#107')).includes('flaky-infra'));
    // The rows keep the grouped cause, and one summary line states it.
    assert.equal(lines.filter((l) => l.startsWith('2 PRs fail for the same CI reason:')).length, 1);
    assert.ok(text.endsWith(`2 PRs fail for the same CI reason: ${BASE_ERROR}`));
    assert.ok(!text.includes('#104'), 'green PR not listed');
    assert.ok(!text.includes('#105'), 'grouped PR skipped by Scout');
    assert.ok(!text.includes('#106'), 'human PR ignored');
  });

  it('does not print a grouping line when every failure is different', () => {
    const text = formatScanTable({
      repo: REPO,
      defaultBranch: 'main',
      base: { conclusion: 'success', logExcerpt: '' },
      rows: [
        { number: 1, packages: [{ name: 'a', from: '1', to: '2' }], redSince: '2026-01-01', class: 'code-break', keyLine: 'Error one' },
        { number: 2, packages: [], redSince: '2026-01-02', class: 'flaky-infra', keyLine: 'Error two' },
      ],
    });
    assert.match(text, /2 red Dependabot PRs \(base main is green\)/);
    assert.match(text, /#2\s+\(unknown\)\s+2026-01-02\s+flaky-infra\s+Error two/);
    assert.ok(!text.includes('fail for the same CI reason'));
  });

  it('handles a repo with no red bot PRs', () => {
    const text = formatScanTable({
      repo: REPO,
      defaultBranch: 'main',
      base: { conclusion: 'success', logExcerpt: '' },
      rows: [],
    });
    assert.equal(text, `${REPO}: 0 red Dependabot PRs (base main is green)`);
  });

  it('truncates very long key lines in the table but keeps the shared cause line readable', () => {
    const long = `Error: ${'x'.repeat(200)}`;
    const text = formatScanTable({
      repo: REPO,
      defaultBranch: 'main',
      base: { conclusion: 'success', logExcerpt: '' },
      rows: [
        { number: 1, packages: [], redSince: '2026-01-01', class: 'code-break', keyLine: long },
        { number: 2, packages: [], redSince: '2026-01-02', class: 'code-break', keyLine: long },
      ],
    });
    const row = text.split('\n').find((l) => l.includes('#1'));
    assert.ok(row.length < 180);
    assert.ok(row.includes('...'));
    assert.ok(text.endsWith(`2 PRs fail for the same CI reason: ${long}`));
  });
});

describe('groupReasons', () => {
  it('groups case- and whitespace-insensitively, ignores empty lines and singletons', () => {
    const groups = groupReasons([
      { number: 1, keyLine: 'Same  error' },
      { number: 2, keyLine: 'same error' },
      { number: 3, keyLine: '' },
      { number: 4, keyLine: '   ' },
      { number: 5, keyLine: 'unique' },
    ]);
    assert.deepEqual(groups, [{ keyLine: 'Same  error', count: 2, numbers: [1, 2] }]);
  });
});

describe('failureResult', () => {
  it('uses a failed combined status when there is no failed check run', async () => {
    const gh = {
      async getAll() {
        return [];
      },
      async get(url) {
        if (url.endsWith('/status')) {
          return {
            state: 'failure',
            statuses: [
              { context: 'ci/buildkite', state: 'failure', description: 'Build failed on main' },
              { context: 'ci/ok', state: 'success', description: 'ok' },
            ],
          };
        }
        throw new Error(`unexpected ${url}`);
      },
    };
    const result = await failureResult(gh, REPO, 'abc1234');
    assert.equal(result.conclusion, 'failure');
    assert.match(result.logExcerpt, /ci\/buildkite: Build failed on main/);
    assert.ok(!result.logExcerpt.includes('ci/ok'));
  });

  it('uses a check run summary when the app has no job log, and reports success / no-ci otherwise', async () => {
    const gh = {
      async getAll() {
        return [
          {
            id: 5,
            name: 'SonarCloud',
            status: 'completed',
            conclusion: 'failure',
            app: { slug: 'sonarcloud' },
            output: { title: 'Quality Gate failed', summary: '2 new issues' },
          },
        ];
      },
      async get() {
        throw new Error('no status call needed');
      },
    };
    const result = await failureResult(gh, REPO, 'abc1234');
    assert.equal(result.conclusion, 'failure');
    assert.match(result.logExcerpt, /Quality Gate failed/);
    assert.match(result.logExcerpt, /2 new issues/);

    const noCi = await failureResult({ getAll: async () => [], get: async () => ({ state: 'pending', statuses: [] }) }, REPO, 'abc1234');
    assert.equal(noCi.conclusion, 'no-ci');
  });

  it('falls back to the check summary when the job log cannot be read', async () => {
    const gh = {
      async getAll() {
        return [
          {
            id: 7,
            name: 'test',
            status: 'completed',
            conclusion: 'failure',
            app: WORKFLOW,
            output: { title: 'test failed', summary: 'see logs' },
          },
        ];
      },
      async getText() {
        throw new GitHubError('GET', '/logs', 500, 'Server Error');
      },
    };
    const messages = [];
    const result = await failureResult(gh, REPO, 'abc1234', { logger: (agent, message) => messages.push(`${agent}: ${message}`) });
    assert.equal(result.conclusion, 'failure');
    assert.match(result.logExcerpt, /test: test failed\nsee logs/);
    assert.match(messages[0], /no log for test \(500\)/);
  });

  it('uses failure annotations when GitHub has dropped an old job log (410 Gone)', async () => {
    const requests = [];
    const gh = {
      async getAll(url) {
        requests.push(url);
        if (url.includes('/annotations')) {
          return [{ path: '.github', start_line: 84, title: '', message: 'Process completed with exit code 1.' }];
        }
        return [
          {
            id: 7,
            name: 'Build Website',
            status: 'completed',
            conclusion: 'failure',
            app: WORKFLOW,
            output: {
              title: null,
              summary: null,
              annotations_count: 1,
              annotations_url: `https://api.github.com/repos/${REPO}/check-runs/7/annotations`,
            },
          },
        ];
      },
      async getText() {
        throw new GitHubError('GET', '/logs', 410, 'Gone');
      },
    };
    const messages = [];
    const result = await failureResult(gh, REPO, 'abc1234', { logger: (agent, message) => messages.push(`${agent}: ${message}`) });
    assert.equal(result.conclusion, 'failure');
    assert.equal(result.logExcerpt, 'Build Website: .github:84 Process completed with exit code 1.');
    assert.ok(requests.some((url) => url.endsWith('/check-runs/7/annotations')));
    assert.deepEqual(messages, [], 'a 410 is expected for old runs, not logged as an error');
  });

  it('says so when there is neither a log, a summary nor annotations', async () => {
    const gh = {
      async getAll() {
        return [{ id: 7, name: 'Lint', status: 'completed', conclusion: 'failure', app: WORKFLOW, output: {} }];
      },
      async getText() {
        throw new GitHubError('GET', '/logs', 410, 'Gone');
      },
    };
    const result = await failureResult(gh, REPO, 'abc1234');
    assert.equal(result.logExcerpt, 'Lint: failed (GitHub no longer keeps the job log)');
  });
});

describe('night-shift scan CLI', () => {
  it('without GITHUB_TOKEN prints how to set one and exits 1', async () => {
    const out = [];
    const err = [];
    const code = await main(['scan', REPO], {
      env: {},
      print: (line) => out.push(line),
      printErr: (line) => err.push(line),
    });
    assert.equal(code, 1);
    const text = out.join('\n');
    assert.equal(text, NO_TOKEN_HELP);
    assert.match(text, /GITHUB_TOKEN/);
    assert.match(text, /\$env:GITHUB_TOKEN/);
    assert.match(text, /export GITHUB_TOKEN/);
    assert.match(text, /\.env/);
    assert.match(text, /github\.com\/settings\/tokens/);
    assert.deepEqual(err, []);
  });

  it('scans with a token, prints the table and exits 0', async () => {
    const out = [];
    const err = [];
    const code = await main(['scan', REPO], {
      env: { GITHUB_TOKEN: 'test-token' },
      gh: fakeGitHub(),
      print: (line) => out.push(line),
      printErr: (line) => err.push(line),
    });
    assert.equal(code, 0, err.join('\n'));
    assert.deepEqual(err, []);
    assert.match(out[0], /Scanning acme\/widgets \(read-only; no fork, no pushes\)/);
    const text = out.join('\n');
    assert.match(text, /4 red Dependabot PRs \(base main is broken\)/);
    assert.match(text, /2 PRs fail for the same CI reason: Cache service responded with 400/);
  });

  it('rejects a bad repo argument and missing subcommand usage', async () => {
    const out = [];
    const err = [];
    const bad = await main(['scan', 'not-a-repo'], { env: {}, print: (l) => out.push(l), printErr: (l) => err.push(l) });
    assert.equal(bad, 1);
    assert.match(err[0], /expected <owner\/repo>/);
    const missing = await main(['scan'], { env: {}, print: (l) => out.push(l), printErr: (l) => err.push(l) });
    assert.equal(missing, 1);
    assert.match(err.at(-1), /usage: night-shift scan <owner\/repo>/);
  });

  it('--help prints usage and exits 0; unknown commands exit 1', async () => {
    const out = [];
    const err = [];
    assert.equal(await main(['--help'], { print: (l) => out.push(l), printErr: (l) => err.push(l) }), 0);
    assert.equal(out.join('\n'), USAGE);
    assert.match(USAGE, /scan <owner\/repo>/);
    assert.match(USAGE, /demo/);
    const unknown = await main(['frobnicate'], { print: (l) => out.push(l), printErr: (l) => err.push(l) });
    assert.equal(unknown, 1);
    assert.match(err[0], /unknown command "frobnicate"/);
  });
});
