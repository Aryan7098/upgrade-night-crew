// A repo the user owns directly (upstream = fork in targets.json): a full job
// through the real agents (Scout, Prep, CI Watcher, Triage, Fixer, Reviewer,
// Gatekeeper) with real git on a local repo, a fake GitHub API and SonarQube,
// and a stand-in Tirion. The bot's PR, its branch and the default branch are
// never written to.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { syncFork } from '../src/agents/prep.mjs';
import { createGit } from '../src/git.mjs';
import { createGitHub } from '../src/github.mjs';
import { realOps, runNight } from '../src/night.mjs';
import { createSonar } from '../src/sonar.mjs';
import { readLedger } from '../src/state.mjs';
import { CrewGuardError, guardCrewWrites, guardGitPush, isOwnRepo } from '../src/targets.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const fakeTirion = fileURLToPath(new URL('./fixtures/fake-tirion.mjs', import.meta.url));
const REPO = 'me/my-app';
const TARGET = { name: 'my-app', upstream: REPO, fork: REPO, defaultBranch: 'main', sonarProjectKey: 'me_my-app' };
const BOT_BRANCH = 'dependabot/npm_and_yarn/greet-lib-2.0.0';
const BOT_TITLE = 'Bump greet-lib from 1.0.0 to 2.0.0';

let dir;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-own-'));
  process.env.NIGHT_SHIFT_STATE_DIR = path.join(dir, 'state');
  process.env.NIGHT_SHIFT_RUNS_DIR = path.join(dir, 'runs');
  process.env.NIGHT_SHIFT_WORK_DIR = path.join(dir, 'work');
  process.env.NIGHT_SHIFT_QUIET = '1';
});
afterEach(async () => {
  for (const key of ['NIGHT_SHIFT_STATE_DIR', 'NIGHT_SHIFT_RUNS_DIR', 'NIGHT_SHIFT_WORK_DIR', 'NIGHT_SHIFT_QUIET']) delete process.env[key];
  await fs.rm(dir, { recursive: true, force: true });
});

const sh = (args, cwd) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' },
  }).trim();

/** The "GitHub" repo as a local bare repo: main, the bot's branch, and refs/pull/1/head. */
function makeRepo() {
  const bare = path.join(dir, 'my-app.git');
  const seed = path.join(dir, 'seed');
  sh(['init', '--quiet', '--bare', bare], dir);
  cpSync(path.join(fixtures, 'demo-repo'), seed, { recursive: true });
  sh(['init', '--quiet', '-b', 'main'], seed);
  sh(['add', '-A'], seed);
  sh(['commit', '--quiet', '-m', 'Initial commit'], seed);
  sh(['remote', 'add', 'origin', bare], seed);
  sh(['push', '--quiet', 'origin', 'main'], seed);
  sh(['checkout', '--quiet', '-b', BOT_BRANCH], seed);
  const pkgFile = path.join(seed, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  pkg.dependencies = { ...pkg.dependencies, 'greet-lib': 'file:../greet-lib-2' };
  writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  sh(['commit', '--quiet', '-am', BOT_TITLE], seed);
  sh(['push', '--quiet', 'origin', BOT_BRANCH], seed);
  sh(['push', '--quiet', 'origin', 'HEAD:refs/pull/1/head'], seed);
  // The crew's clone in work/<name> (prep reuses it and fetches origin).
  sh(['clone', '--quiet', bare, path.join(dir, 'work', TARGET.name)], dir);
  return bare;
}

const refsOf = (bare) =>
  Object.fromEntries(
    sh(['for-each-ref', '--format=%(refname) %(objectname)'], bare)
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ')),
  );

/** A fake GitHub REST API for one repo. CI is red when greet-lib 2 meets the old `greet` call. */
function fakeGitHub(bare) {
  const calls = [];
  const botSha = sh(['rev-parse', `refs/heads/${BOT_BRANCH}`], bare);
  const prs = [
    { number: 1, node_id: 'PR_bot', user: { login: 'dependabot[bot]' }, title: BOT_TITLE, body: 'Bumps greet-lib from 1.0.0 to 2.0.0.', head: { ref: BOT_BRANCH, sha: botSha }, base: { ref: 'main', repo: { full_name: REPO } }, state: 'open', draft: false, labels: [], created_at: '2026-12-20T00:00:00Z', html_url: `https://github.com/${REPO}/pull/1` },
  ];
  const show = (sha, file) => {
    try {
      return sh(['show', `${sha}:${file}`], bare);
    } catch {
      return '';
    }
  };
  const red = (sha) => show(sha, 'package.json').includes('greet-lib-2') && show(sha, 'src/welcome.js').includes('greet(');
  const runIdOf = (sha) => Number.parseInt(sha.slice(0, 6), 16);
  const refresh = (pr) => {
    try {
      pr.head.sha = sh(['rev-parse', `refs/heads/${pr.head.ref}`], bare);
    } catch {
      // branch gone
    }
    return pr;
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  async function fetch(href, init = {}) {
    const url = new URL(href);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, search: url.search, body });
    const p = url.pathname.slice(`/repos/${REPO}`.length);
    if (url.pathname === '/graphql') return json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    if (!url.pathname.startsWith(`/repos/${REPO}`)) return json({ message: 'Not Found' }, 404);
    let m;
    if (p === '/pulls' && method === 'GET') {
      const head = url.searchParams.get('head');
      const open = prs.filter((pr) => pr.state === 'open').map(refresh);
      return json(head ? open.filter((pr) => `me:${pr.head.ref}` === head) : open);
    }
    if (p === '/pulls' && method === 'POST') {
      const pr = { number: prs.length + 1, node_id: `PR_${prs.length + 1}`, user: { login: 'me' }, title: body.title, body: body.body, head: { ref: body.head, sha: '' }, base: { ref: body.base, repo: { full_name: REPO } }, state: 'open', draft: body.draft, labels: [], html_url: `https://github.com/${REPO}/pull/${prs.length + 1}` };
      prs.push(refresh(pr));
      return json(pr, 201);
    }
    if ((m = /^\/pulls\/(\d+)$/.exec(p))) {
      const pr = prs.find((x) => x.number === Number(m[1]));
      if (method === 'PATCH') Object.assign(pr, body);
      return json(refresh(pr));
    }
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(p))) {
      const pr = prs.find((x) => x.number === Number(m[1]));
      pr.labels.push(...body.labels.map((name) => ({ name })));
      return json(pr.labels);
    }
    if (/^\/issues\/\d+\/comments$/.test(p)) return method === 'POST' ? json({ id: 77, body: body.body }, 201) : json([]);
    if ((m = /^\/commits\/([0-9a-f]+)\/check-runs$/.exec(p))) {
      const sha = m[1];
      const runId = runIdOf(sha);
      return json({ total_count: 1, check_runs: [{ id: runId + 1, name: 'test', status: 'completed', conclusion: red(sha) ? 'failure' : 'success', details_url: `https://github.com/${REPO}/actions/runs/${runId}/job/${runId + 1}`, html_url: 'h', app: { slug: 'github-actions' } }] });
    }
    if ((m = /^\/commits\/([0-9a-f]+)\/status$/.exec(p))) return json({ state: red(m[1]) ? 'failure' : 'success' });
    if (/^\/actions\/jobs\/\d+\/logs$/.test(p)) {
      return new Response(
        "2026-12-22T00:00:00Z > node --test\n2026-12-22T00:00:01Z SyntaxError: The requested module 'greet-lib' does not provide an export named 'greet'\n##[error]Process completed with exit code 1.\n",
        { status: 200 },
      );
    }
    return json({ message: `fake GitHub has no ${method} ${p}` }, 404);
  }
  return { fetch, calls, prs };
}

/** SonarQube Cloud: every PR is analysed at its current head, and the gate is OK. */
function fakeSonar(github) {
  return async (href) => {
    const url = new URL(href);
    if (url.pathname === '/api/project_pull_requests/list') {
      return new Response(JSON.stringify({ pullRequests: github.prs.map((pr) => ({ key: String(pr.number), commit: { sha: pr.head.sha } })) }), { status: 200 });
    }
    if (url.pathname === '/api/qualitygates/project_status') return new Response(JSON.stringify({ projectStatus: { status: 'OK', conditions: [] } }), { status: 200 });
    return new Response(JSON.stringify({ issues: [] }), { status: 200 });
  };
}

describe('own repo (upstream = fork)', () => {
  it('a full job: fixed on night-shift/pr-1 only; the bot\'s PR, its branch and main are never written to', { timeout: 120_000 }, async () => {
    const bare = makeRepo();
    const before = refsOf(bare);
    const github = fakeGitHub(bare);
    const gh = createGitHub({ token: 'test-token', fetch: github.fetch, logger: () => {}, sleep: async () => {} });
    const logs = [];
    const ops = realOps([TARGET], {
      gh,
      git: createGit({ token: '' }),
      sonar: createSonar({ token: 'sonar', fetch: fakeSonar(github) }),
      tirion: { command: process.execPath, args: [fakeTirion, 'demo-fix'] },
    });
    const code = await runNight({
      targets: [TARGET],
      ops,
      maxFixes: 25,
      shiftEnd: { hour: 6, minute: 30 },
      shiftEndAt: Date.now(),
      retry: { maxAttempts: 1 },
      reporter: async () => {},
      logger: (agent, message) => logs.push(`${agent} ${message}`),
    });
    assert.equal(code, 0, logs.join('\n'));

    // The job went all the way: red, Tirion's fix, the Reviewer, the gate.
    const ledger = await readLedger();
    assert.deepEqual(ledger.map((e) => [e.id.replace(/@.*/, ''), e.status]), [['my-app#base', 'healthy'], ['my-app#1', 'passed']], logs.join('\n'));
    // The agents themselves log to runs/<date>/night.log.
    const days = await fs.readdir(process.env.NIGHT_SHIFT_RUNS_DIR);
    const nightLog = (await Promise.all(days.map((d) => fs.readFile(path.join(process.env.NIGHT_SHIFT_RUNS_DIR, d, 'night.log'), 'utf8').catch(() => '')))).join('\n');
    assert.match(nightLog, /prep\s+my-app: your own repo \(me\/my-app\), no fork to sync/);
    assert.match(nightLog, /gate\s+my-app#1: passed, PR 3 is ready for review/);
    assert.ok(logs.some((l) => /reviewer my-app#1: approved/.test(l)));

    // git: only night-shift/ branches were created or moved.
    const after = refsOf(bare);
    for (const [ref, sha] of Object.entries(before)) assert.equal(after[ref], sha, `${ref} was changed`);
    const added = Object.keys(after).filter((ref) => !(ref in before));
    assert.deepEqual(added.toSorted(), ['refs/heads/night-shift/base', 'refs/heads/night-shift/pr-1']);
    const fixed = after['refs/heads/night-shift/pr-1'];
    assert.match(sh(['show', `${fixed}:src/welcome.js`], bare), /sayHello/);
    assert.notEqual(sh(['rev-parse', `${fixed}~1`], bare), before[`refs/heads/${BOT_BRANCH}`], 'the fix sits on a merge commit of its own');
    assert.equal(sh(['show', '-s', '--format=%P', `${fixed}~1`], bare).split(' ').length, 2, 'night-shift/pr-1 is a --no-ff merge, never the bot\'s commit');

    // GitHub: no write touched PR #1 (the bot's); everything went to the crew's PRs 2 and 3.
    const writes = github.calls.filter((c) => c.method !== 'GET');
    assert.ok(writes.length > 0);
    for (const w of writes) {
      assert.ok(!/\/(pulls|issues)\/1(\/|$)/.test(w.path), `wrote to the bot's PR: ${w.method} ${w.path}`);
      assert.ok(!w.path.endsWith('/merge-upstream'), 'no fork sync on an own repo');
      if (w.path === '/graphql') assert.equal(w.body.variables.id, 'PR_3');
      if (w.path.endsWith('/pulls')) assert.match(w.body.head, /^night-shift\//);
    }
    assert.deepEqual(github.prs[0], { ...github.prs[0], state: 'open', draft: false, labels: [], title: BOT_TITLE, body: 'Bumps greet-lib from 1.0.0 to 2.0.0.' });
    assert.deepEqual(github.prs.slice(1).map((pr) => pr.head.ref), ['night-shift/base', 'night-shift/pr-1']);
    assert.ok(github.prs.slice(1).every((pr) => pr.base.ref === 'main'), 'PRs into main, never a push to it');
    assert.match(github.prs[2].body, /The original PR and its branch are left exactly as they are\./);
    // Outside code spans there is no "#1" that would link back to the bot's PR.
    assert.ok(!/#1\b/.test(github.prs[2].body.replace(/`[^`\n]*`/g, '')), 'no cross-reference to the bot\'s PR');
  });

  it('syncFork skips an own repo without calling GitHub; a fork is still synced', async () => {
    const calls = [];
    const gh = { post: async (p) => calls.push(p) };
    const own = await syncFork(TARGET, { gh, logger: () => {} });
    assert.equal(own.ownRepo, true);
    assert.deepEqual(calls, []);
    assert.equal(isOwnRepo(TARGET), true);
    assert.equal(isOwnRepo({ ...TARGET, upstream: 'ME/My-App' }), true);
    const fork = { ...TARGET, upstream: 'them/my-app' };
    assert.equal(isOwnRepo(fork), false);
    await syncFork(fork, { gh: { post: async (p) => (calls.push(p), { merge_type: 'none' }) }, logger: () => {} });
    assert.deepEqual(calls, [`/repos/${REPO}/merge-upstream`]);
  });

  it('the guards refuse a push outside night-shift/ and any write to the bot\'s PR', async () => {
    const pushed = [];
    const git = guardGitPush(async (args) => (pushed.push(args.join(' ')), { code: 0, stdout: '', stderr: '' }));
    await git(['push', '--quiet', 'origin', 'night-shift/pr-1']);
    await git(['push', 'origin', 'HEAD:refs/heads/night-shift/base']);
    for (const bad of [['push', 'origin', 'main'], ['push', 'origin', 'night-shift/pr-1:main'], ['push', 'origin', BOT_BRANCH], ['push', 'origin'], ['push', '--all', 'origin'], ['push', 'origin', 'HEAD:refs/heads/main']]) {
      await assert.rejects(git(bad), CrewGuardError, bad.join(' '));
    }
    assert.equal(pushed.length, 2);
    await git(['fetch', 'origin']);

    const sent = [];
    const pulls = {
      1: { number: 1, node_id: 'PR_bot', head: { ref: BOT_BRANCH }, base: { repo: { full_name: REPO } } },
      2: { number: 2, node_id: 'PR_2', head: { ref: 'night-shift/pr-1' }, base: { repo: { full_name: REPO } } },
    };
    const raw = {
      get: async (p) => (p.includes('/pulls?') ? Object.values(pulls) : pulls[Number(p.split('/').pop())]),
      getAll: async () => [{ id: 5 }],
      post: async (p, b) => (sent.push(['POST', p, b]), {}),
      patch: async (p, b) => (sent.push(['PATCH', p, b]), {}),
      request: async () => ({}),
    };
    const gh = guardCrewWrites(raw, [TARGET]);
    for (const [method, p, b] of [
      ['patch', `/repos/${REPO}/pulls/1`, { state: 'closed' }],
      ['patch', `/repos/${REPO}/pulls/1`, { body: 'x' }],
      ['post', `/repos/${REPO}/issues/1/comments`, { body: 'x' }],
      ['post', `/repos/${REPO}/issues/1/labels`, { labels: ['x'] }],
      ['post', `/repos/${REPO}/merge-upstream`, { branch: 'main' }],
      ['post', `/repos/${REPO}/pulls`, { head: BOT_BRANCH, base: 'main' }],
      ['post', '/repos/someone/else/issues/2/comments', { body: 'x' }],
      ['post', `/repos/${REPO}/git/refs`, { ref: 'refs/heads/main' }],
      ['patch', `/repos/${REPO}/issues/comments/5`, { body: 'x' }],
      ['post', '/graphql', { variables: { id: 'PR_bot' } }],
    ]) {
      await assert.rejects(gh[method](p, b), CrewGuardError, `${method} ${p}`);
    }
    assert.deepEqual(sent, []);
    await gh.get(`/repos/${REPO}/pulls?state=open&head=me%3Anight-shift%2Fpr-1`);
    await gh.patch(`/repos/${REPO}/pulls/2`, { body: 'ok' });
    await gh.post(`/repos/${REPO}/issues/2/labels`, { labels: ['night-shift'] });
    await gh.getAll(`/repos/${REPO}/issues/2/comments?per_page=100`);
    await gh.patch(`/repos/${REPO}/issues/comments/5`, { body: 'ok' });
    await gh.post('/graphql', { variables: { id: 'PR_2' } });
    await gh.post(`/repos/${REPO}/pulls`, { head: 'night-shift/pr-2', base: 'main' });
    assert.equal(sent.length, 5, 'the five crew writes went through');
  });
});
