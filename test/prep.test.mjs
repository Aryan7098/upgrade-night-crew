import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BASE_BRANCH,
  baseRefFor,
  baseStatePath,
  checkBase,
  prepUpgrade,
  runBase,
  saveTriage,
  syncFork,
  watchAndTriage,
} from '../src/agents/prep.mjs';
import { readJson, writeJsonAtomic } from '../src/state.mjs';
import { createGit, gitEnv } from '../src/git.mjs';
import { createGitHub } from '../src/github.mjs';
import { fakeGit } from './fixtures/fake-git.mjs';
import { stubFetch } from './fixtures/stub-fetch.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = 'ghp_preptesttoken123';
const target = {
  name: 'passport-saml',
  upstream: 'node-saml/passport-saml',
  fork: 'Aryan7098/passport-saml',
  defaultBranch: 'master',
  sonarProjectKey: 'Aryan7098_passport-saml',
};
const job = {
  id: 'passport-saml#994@a40e467',
  repo: 'passport-saml',
  upstreamPr: 994,
  title: 'Bump chai from 4.5.0 to 6.3.0',
  packages: [{ name: 'chai', from: '4.5.0', to: '6.3.0' }],
  headSha: 'a40e467000000000000000000000000000000000',
  body: '',
  createdAt: '2026-09-27T11:47:30Z',
};
const FORK_API = `/repos/${target.fork}`;
const openPrs = (branch) => `${FORK_API}/pulls?state=open&head=${encodeURIComponent(`Aryan7098:${branch}`)}`;
const pr = (number, labels) => ({ number, html_url: `https://github.com/${target.fork}/pull/${number}`, labels });

let workRoot;
let logs;

beforeEach(async () => {
  workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-prep-'));
  logs = [];
});

afterEach(async () => {
  await fs.rm(workRoot, { recursive: true, force: true });
});

function setup(routes, gitOptions) {
  const stub = stubFetch(routes);
  const fake = fakeGit(gitOptions);
  const options = {
    gh: createGitHub({ token: TOKEN, fetch: stub.fetch, logger: () => {} }),
    git: createGit({ token: TOKEN, run: fake.run }),
    logger: (agent, message) => logs.push(`${agent} ${message}`),
    workRoot,
    target,
  };
  return { options, fake, calls: stub.calls };
}

// Outside code spans: no upstream URL, no owner/repo#N, no bare #N.
function assertNoUpstreamReference(text) {
  const outsideCode = text.replaceAll(/`[^`\n]*`/g, '');
  assert.doesNotMatch(outsideCode, /github\.com\/node-saml/i, text);
  assert.doesNotMatch(outsideCode, /node-saml\//i, text);
  assert.doesNotMatch(outsideCode, /[\w.-]+\/[\w.-]+#\d+/, text);
  assert.doesNotMatch(outsideCode, /(?:^|[^\w])#\d+/, text);
}

const writes = (calls) => calls.filter((call) => call.method !== 'GET').map((call) => [call.method, call.key, call.body]);

describe('syncFork', () => {
  it('asks GitHub to merge upstream into the default branch', async () => {
    const { options, calls } = setup({
      [`${FORK_API}/merge-upstream`]: { body: { message: 'Successfully fetched and fast-forwarded', merge_type: 'fast-forward' } },
    });
    assert.deepEqual(await syncFork(target, options), {
      synced: true,
      mergeType: 'fast-forward',
      message: 'Successfully fetched and fast-forwarded',
    });
    assert.deepEqual(writes(calls), [['POST', `${FORK_API}/merge-upstream`, '{"branch":"master"}']]);
    assert.match(logs[0], /fork master synced with upstream \(fast-forward\)/);
  });

  it('carries on when GitHub cannot sync (conflict)', async () => {
    const { options } = setup({ [`${FORK_API}/merge-upstream`]: { status: 409, body: { message: 'merge conflict' } } });
    assert.equal((await syncFork(target, options)).synced, false);
  });
});

describe('checkBase', () => {
  it('pushes an empty commit and a labelled draft PR, then reuses both', async () => {
    const { options, fake, calls } = setup({
      [openPrs(BASE_BRANCH)]: [{ body: [] }, { body: [pr(12, [{ name: 'night-shift' }])] }],
      [`${FORK_API}/pulls`]: { status: 201, body: pr(12, []) },
      [`${FORK_API}/issues/12/labels`]: { body: [{ name: 'night-shift' }] },
    });
    const first = await checkBase(target, options);
    assert.equal(first.branch, BASE_BRANCH);
    assert.equal(first.headSha, fake.remote.get(BASE_BRANCH));
    assert.deepEqual(first.pr, { number: 12, url: `https://github.com/${target.fork}/pull/12`, reused: false });
    assert.ok(fake.commands().includes('commit --quiet --allow-empty -m chore: night-shift CI health check'));
    assert.ok(fake.commands().includes(`checkout --quiet -B ${BASE_BRANCH} origin/master`));
    const created = JSON.parse(writes(calls)[0][2]);
    assert.equal(created.title, '[night-shift] CI health check');
    assert.equal(created.draft, true);

    const before = { git: fake.calls.length, http: calls.length };
    const second = await checkBase(target, options);
    assert.equal(second.headSha, first.headSha);
    assert.equal(second.pr.reused, true);
    const again = fake.commands().slice(before.git);
    assert.ok(!again.some((c) => /^(clone|commit|push|checkout)/.test(c)), again.join(' | '));
    assert.equal(writes(calls.slice(before.http)).length, 0, 'no new PR or label');
  });
});

describe('prepUpgrade', () => {
  it('builds night-shift/pr-<n> from the base ref + the bot PR, then re-prep reuses everything', async () => {
    const branch = 'night-shift/pr-994';
    const { options, fake, calls } = setup({
      [openPrs(branch)]: [{ body: [] }, { body: [pr(13, [{ name: 'night-shift' }])] }],
      [`${FORK_API}/pulls`]: { status: 201, body: pr(13, []) },
      [`${FORK_API}/issues/13/labels`]: { body: [] },
    });
    const first = await prepUpgrade(job, BASE_BRANCH, options);
    assert.equal(first.status, 'ready');
    assert.equal(first.baseRef, BASE_BRANCH);
    assert.equal(first.headSha, fake.remote.get(branch));
    const commands = fake.commands();
    const order = [
      'clone --filter=blob:none https://github.com/Aryan7098/passport-saml.git',
      'remote add upstream https://github.com/node-saml/passport-saml.git',
      'fetch --quiet upstream pull/994/head',
      `checkout --quiet -B ${branch} origin/${BASE_BRANCH}`,
      'merge --no-edit FETCH_HEAD',
      `push --quiet origin ${branch}`,
    ].map((prefix) => commands.findIndex((c) => c.startsWith(prefix)));
    assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), commands.join(' | '));
    const created = JSON.parse(writes(calls)[0][2]);
    assert.deepEqual(
      { title: created.title, head: created.head, base: created.base, draft: created.draft },
      { title: '[night-shift] Bump chai from 4.5.0 to 6.3.0', head: branch, base: 'master', draft: true },
    );
    assert.match(created.body, /^Night-shift copy of `node-saml\/passport-saml#994` \(/);
    assert.match(created.body, /Built on `night-shift\/base` \(see the base PR, which fixes this fork's CI\)/);
    assertNoUpstreamReference(created.body);
    assertNoUpstreamReference(created.title);
    assert.deepEqual(writes(calls)[1], ['POST', `${FORK_API}/issues/13/labels`, '{"labels":["night-shift"]}']);

    const before = { git: fake.calls.length, http: calls.length };
    const second = await prepUpgrade(job, BASE_BRANCH, options);
    assert.deepEqual({ ...second, pr: { ...second.pr, reused: false } }, first);
    const again = fake.commands().slice(before.git);
    assert.ok(again[0].startsWith('fetch --prune origin'), 'the clone is reused');
    assert.ok(!again.some((c) => /^(clone|fetch --quiet upstream|merge|push)/.test(c)), again.join(' | '));
    assert.equal(writes(calls.slice(before.http)).length, 0);
  });

  it('a merge conflict aborts the merge and needs a human; nothing is pushed or opened', async () => {
    const { options, fake, calls } = setup({}, { conflict: true });
    const result = await prepUpgrade(job, 'master', options);
    assert.deepEqual(result, {
      status: 'needs-human',
      reason: 'merge conflict',
      branch: 'night-shift/pr-994',
      baseRef: 'master',
    });
    assert.ok(fake.commands().includes('merge --abort'));
    assert.ok(!fake.commands().some((c) => c.startsWith('push')));
    assert.equal(calls.length, 0);
    assert.match(logs.at(-1), /merge conflict on master, needs a human/);
  });

  it('baseRefFor picks night-shift/base only when the base needed a fix', () => {
    assert.equal(baseRefFor(target, null), 'master');
    assert.equal(baseRefFor(target, { needsFix: false }), 'master');
    assert.equal(baseRefFor(target, { needsFix: true }), BASE_BRANCH);
  });
});

describe('prep base CLI (runBase)', () => {
  it('after a fix, a green base check keeps needsFix and baseRef and only adds to history', async () => {
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(workRoot, 'state');
    try {
      const sha = 'f'.repeat(40);
      const { options, fake } = setup({
        [openPrs(BASE_BRANCH)]: { body: [pr(12, [{ name: 'night-shift' }])] },
        [`${FORK_API}/commits/${sha}/check-runs?per_page=100`]: {
          body: {
            check_runs: [
              {
                id: 9,
                name: 'build (20.x)',
                status: 'completed',
                conclusion: 'success',
                html_url: 'u',
                details_url: `https://github.com/${target.fork}/actions/runs/111/job/9`,
                app: { slug: 'github-actions' },
              },
            ],
          },
        },
      });
      fake.remote.set(BASE_BRANCH, sha); // night-shift/base already carries the fix
      const attempts = [{ attempt: 1, status: 'pushed', sha, costUsd: 0.32, summary: 'Fix CI.' }];
      const history = [{ at: 't0', sha: 'a'.repeat(40), class: 'flaky-infra', keyLine: 'Cache service responded with 400' }];
      const file = baseStatePath(target.name);
      await writeJsonAtomic(file, { needsFix: true, baseRef: BASE_BRANCH, attempts, history, needsHuman: 'drops Node 12' });

      const result = await runBase(target, options);
      assert.equal(result.class, 'passing');
      const state = await readJson(file);
      assert.equal(state.needsFix, true, 'still "has Tirion fix commits"');
      assert.equal(state.baseRef, BASE_BRANCH);
      assert.deepEqual(state.attempts, attempts);
      assert.equal(state.needsHuman, 'drops Node 12');
      assert.equal(state.ci.conclusion, 'success');
      assert.deepEqual(
        state.history.map((h) => [h.sha, h.class]),
        [
          ['a'.repeat(40), 'flaky-infra'],
          [sha, 'passing'],
        ],
      );
    } finally {
      delete process.env.NIGHT_SHIFT_STATE_DIR;
    }
  });
});

describe('saveTriage', () => {
  it('a newer result replaces the fields, appends to history and keeps attempts and needsHuman', async () => {
    const file = path.join(workRoot, 'base-barrelsby.json');
    const attempts = [{ attempt: 1, at: 't', status: 'pushed', sha: 'b2', costUsd: 0.21, summary: 'Fix CI.' }];
    await writeJsonAtomic(file, {
      class: 'base-broken',
      keyLine: 'Cache service responded with 400',
      needsHuman: 'drops Node 12',
      attempts,
      history: [{ at: 't0', sha: 'a1', class: 'flaky-infra', keyLine: 'Cache service responded with 400' }],
    });
    await saveTriage(file, { class: 'passing', keyLine: '' }, 'c3', { class: 'passing', keyLine: '', needsFix: false });
    const state = await readJson(file);
    assert.equal(state.class, 'passing');
    assert.equal(state.needsHuman, 'drops Node 12');
    assert.deepEqual(state.attempts, attempts);
    assert.deepEqual(
      state.history.map(({ sha, class: cls, keyLine }) => [sha, cls, keyLine]),
      [
        ['a1', 'flaky-infra', 'Cache service responded with 400'],
        ['c3', 'passing', ''],
      ],
    );
    await saveTriage(path.join(workRoot, 'new.json'), { class: 'code-break', keyLine: 'x' }, 'd4', {});
    assert.equal((await readJson(path.join(workRoot, 'new.json'))).history.length, 1, 'a fresh file starts its history');
  });
});

describe('watchAndTriage', () => {
  it('a 403 on rerun-failed-jobs is logged, skips the re-run and is treated as not flaky', async () => {
    const sha = 'abcdef0123456789abcdef0123456789abcdef01';
    const rerunKey = `${FORK_API}/actions/runs/111/rerun-failed-jobs`;
    const { options, calls } = setup({
      [`${FORK_API}/commits/${sha}/check-runs?per_page=100`]: {
        body: {
          check_runs: [
            {
              id: 9,
              name: 'build (14.x)',
              status: 'completed',
              conclusion: 'failure',
              html_url: `https://github.com/${target.fork}/actions/runs/111/job/9`,
              details_url: `https://github.com/${target.fork}/actions/runs/111/job/9`,
              app: { slug: 'github-actions' },
            },
          ],
        },
      },
      [`${FORK_API}/actions/jobs/9/logs`]: { body: 'setup\n##[error]Cache service responded with 400\n' },
      [`${FORK_API}/actions/runs/111`]: { body: { id: 111, status: 'completed', run_attempt: 1 } },
      [rerunKey]: { status: 403, body: { message: 'Resource not accessible by personal access token' } },
    });
    const result = await watchAndTriage(target.fork, sha, null, { ...options, wait: { sleep: async () => {} } });

    assert.equal(result.class, 'code-break');
    assert.equal(result.keyLine, 'Cache service responded with 400');
    assert.equal(result.rerun, false);
    assert.equal(result.ci.conclusion, 'failure', 'for the base this means base-broken with needsFix: true');
    assert.equal(calls.filter((call) => call.key === rerunKey).length, 1);
    const checkPolls = calls.filter((call) => call.key.includes('/check-runs'));
    assert.equal(checkPolls.length, 1, 'no second wait for a re-run that never started');
    assert.ok(
      logs.includes(
        'triage Aryan7098/passport-saml@abcdef0 could not re-run: 403 Resource not accessible by personal access token, treating as not flaky',
      ),
      logs.join('\n'),
    );
  });
});

describe('git token handling', () => {
  it('passes the token as an extraheader in the environment, never in args or URLs', async () => {
    const { options, fake } = setup({}, { conflict: true });
    await prepUpgrade(job, 'master', options);
    for (const call of fake.calls) {
      assert.ok(!call.args.join(' ').includes(TOKEN));
      assert.equal(call.env.GIT_CONFIG_KEY_1, 'http.https://github.com/.extraheader');
      const basic = call.env.GIT_CONFIG_VALUE_1.split(' ').pop();
      assert.equal(Buffer.from(basic, 'base64').toString(), `x-access-token:${TOKEN}`);
      assert.equal(call.env.GIT_TERMINAL_PROMPT, '0');
    }
    assert.ok(logs.every((line) => !line.includes(TOKEN)));
    assert.equal(gitEnv('').GIT_CONFIG_COUNT, '1', 'no header without a token');
  });

  it('redacts the token from git errors', async () => {
    const git = createGit({ token: TOKEN, run: async () => ({ code: 128, stdout: '', stderr: `fatal: bad ${TOKEN}` }) });
    await assert.rejects(git(['push', 'origin', 'x']), (err) => !err.message.includes(TOKEN) && /exit 128/.test(err.message));
  });
});

describe('prep CLI', () => {
  it('prints usage without arguments', () => {
    assert.throws(
      () => execFileSync(process.execPath, ['src/agents/prep.mjs'], { cwd: root, stdio: 'pipe' }),
      (err) => err.status === 1 && /usage: node src\/agents\/prep\.mjs/.test(String(err.stderr)),
    );
  });
});
