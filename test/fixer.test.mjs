import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildTask,
  commitMessage,
  droppedNodeVersions,
  enginesMinMajor,
  fix,
  interpretRun,
  nodeVersionsInWorkflow,
  trimBytes,
} from '../src/agents/fixer.mjs';
import { upgradeStatePath } from '../src/agents/prep.mjs';
import { createGit, gitEnv } from '../src/git.mjs';
import { createGitHub } from '../src/github.mjs';
import { readJson } from '../src/state.mjs';
import { stubFetch } from './fixtures/stub-fetch.mjs';

const fakeTirion = fileURLToPath(new URL('./fixtures/fake-tirion.mjs', import.meta.url));
const BRANCH = 'night-shift/pr-994';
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
  body: 'Bumps chai from 4.5.0 to 6.3.0. chai 6 is ESM-only.',
  createdAt: '2026-09-27T11:47:30Z',
};
const ci = { conclusion: 'failure', logExcerpt: "Error [ERR_REQUIRE_ESM]: require() of ES Module .../chai/index.js\n##[error]Process completed with exit code 1." };
const WORKFLOW = [
  'name: test',
  'on: [push]',
  'jobs:',
  '  test:',
  '    strategy:',
  '      matrix:',
  '        node-version: [18, 20, 22]',
  '    steps:',
  '      - uses: actions/setup-node@v4',
  '        with:',
  '          node-version: ${{ matrix.node-version }}',
  '',
].join('\n');

const gitSync = (args, cwd) => execFileSync('git', args, { cwd, env: gitEnv(''), stdio: 'pipe' }).toString().trim();

describe('fix (stub tirion, real git on a local origin)', () => {
  let tmp;
  let origin;
  let cloneDir;
  let workRoot;
  let logs;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-fixer-'));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp, 'state');
    process.env.GITHUB_TOKEN = 'ghp_must_not_reach_tirion';
    process.env.SONAR_TOKEN = 'sonar_must_not_reach_tirion';
    const seed = path.join(tmp, 'seed');
    await fs.mkdir(path.join(seed, 'src'), { recursive: true });
    await fs.mkdir(path.join(seed, '.github', 'workflows'), { recursive: true });
    await fs.writeFile(path.join(seed, 'package.json'), `${JSON.stringify({ name: 'x', engines: { node: '>= 18' } }, null, 2)}\n`);
    await fs.writeFile(path.join(seed, 'src', 'index.js'), "const chai = require('chai');\n");
    await fs.writeFile(path.join(seed, '.github', 'workflows', 'test.yml'), WORKFLOW);
    gitSync(['init', '--quiet', '-b', 'master'], seed);
    gitSync(['add', '-A'], seed);
    gitSync(['commit', '--quiet', '-m', 'init'], seed);
    gitSync(['checkout', '--quiet', '-b', BRANCH], seed);
    gitSync(['commit', '--quiet', '--allow-empty', '-m', 'Bump chai from 4.5.0 to 6.3.0'], seed);
    gitSync(['checkout', '--quiet', 'master'], seed);
    origin = path.join(tmp, 'origin.git');
    gitSync(['clone', '--quiet', '--bare', seed, origin], tmp);
    workRoot = path.join(tmp, 'work');
    cloneDir = path.join(workRoot, 'passport-saml');
    gitSync(['clone', '--quiet', origin, cloneDir], tmp);
    // Like Prep, leave the upgrade branch checked out in the clone.
    gitSync(['checkout', '--quiet', '-b', BRANCH, `origin/${BRANCH}`], cloneDir);
  });

  after(async () => {
    delete process.env.NIGHT_SHIFT_STATE_DIR;
    delete process.env.GITHUB_TOKEN;
    delete process.env.SONAR_TOKEN;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  function options(mode, routes = {}) {
    logs = [];
    const stub = stubFetch(routes);
    return {
      opts: {
        target,
        cloneDir,
        workRoot,
        gh: createGitHub({ token: 'test', fetch: stub.fetch, logger: () => {} }),
        git: createGit({ token: '' }),
        logger: (agent, message) => logs.push(`${agent} ${message}`),
        tirion: { command: process.execPath, args: [fakeTirion, mode] },
        timeoutMin: 2,
      },
      calls: stub.calls,
    };
  }

  const seen = (attempt) => path.join(workRoot, 'fixer', `passport-saml-994-attempt-${attempt}.md.seen.json`);
  const originLog = (format) => gitSync(['log', '-1', `--format=${format}`, BRANCH], origin);

  it('runs Tirion without tokens, commits with the attempt message and pushes', async () => {
    const { opts, calls } = options('fix');
    const result = await fix(job, ci, 1, ['chai 4->5 in another repo: switch to import()'], opts);

    assert.equal(result.status, 'pushed');
    assert.equal(result.costUsd, 0.42);
    assert.deepEqual(result.filesChanged, ['src/index.js']);
    assert.equal(result.summary, 'Load chai with a dynamic import: chai 6 is ESM-only.');
    assert.equal(result.needsHuman, undefined);
    assert.equal(originLog('%H'), result.sha, 'pushed to the fork');
    assert.equal(originLog('%s'), 'fix: make chai 6.3.0 work (night-shift attempt 1)');
    assert.match(originLog('%b'), /dynamic import/);
    assert.equal(calls.length, 0, 'a plain fix touches no PR');

    const record = JSON.parse(await fs.readFile(seen(1), 'utf8'));
    assert.equal(record.hasGithubToken, false);
    assert.equal(record.hasSonarToken, false);
    const wt = path.join(workRoot, 'wt', 'passport-saml-994');
    for (const flag of ['--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask', '--allow-network=deny', '--output-schema']) {
      assert.ok(record.args.includes(flag), flag);
    }
    assert.equal(record.args[record.args.indexOf('-C') + 1], wt);
    assert.equal(await fs.realpath(record.cwd), await fs.realpath(wt));
    const prompt = await fs.readFile(path.join(workRoot, 'fixer', 'passport-saml-994-attempt-1.md'), 'utf8');
    assert.match(prompt, /^This repo's CI fails after upgrading chai from 4\.5\.0 to 6\.3\.0\./);
    assert.match(prompt, /ERR_REQUIRE_ESM/);
    assert.match(prompt, /Past fixes and reviewer feedback to follow:\n- chai 4->5/);
    assert.ok(logs.some((line) => /pushed [0-9a-f]{7} \(1 files\), \$0\.42$/.test(line)), logs.join('\n'));
  });

  it('skips Tirion when the attempt is already committed (restart)', async () => {
    const pushed = originLog('%H');
    const { opts } = options('exit-2');
    const result = await fix(job, ci, 1, [], opts);
    assert.equal(result.status, 'pushed');
    assert.equal(result.sha, pushed);
    assert.equal(result.costUsd, null);
    assert.match(result.summary, /dynamic import/);
    assert.ok(logs.some((line) => line.includes('already committed')));
  });

  it('pushes a commit a killed run made but never pushed', async () => {
    const wt = path.join(workRoot, 'wt', 'passport-saml-994');
    await fs.writeFile(path.join(wt, 'src', 'extra.js'), 'export {};\n');
    gitSync(['add', '-A'], wt);
    gitSync(['commit', '--quiet', '-m', 'fix: make chai 6.3.0 work (night-shift attempt 2)'], wt);
    const local = gitSync(['rev-parse', 'HEAD'], wt);
    const { opts } = options('exit-2');
    const result = await fix(job, ci, 2, [], opts);
    assert.equal(result.status, 'pushed');
    assert.equal(result.sha, local);
    assert.equal(originLog('%H'), local);
    assert.ok(!existsSync(seen(2)), 'Tirion did not run');
  });

  it('maps exit codes and changed:false', async () => {
    const cases = [
      ['exit-75', 'retry-later', /tirion exited 75/],
      ['exit-130', 'retry-later', /tirion exited 130/],
      ['exit-143', 'retry-later', /tirion exited 143/],
      ['exit-1', 'gave-up', /^Could not find a fix that keeps the new version\.$/],
      ['no-change', 'gave-up', /^No compatible typedoc release exists yet\.$/],
    ];
    const head = originLog('%H');
    let attempt = 3;
    for (const [mode, status, reason] of cases) {
      const { opts } = options(mode);
      const result = await fix(job, ci, attempt++, [], opts);
      assert.equal(result.status, status, mode);
      assert.match(result.reason, reason, mode);
      assert.equal(result.costUsd, 0.42, mode);
    }
    assert.equal(originLog('%H'), head, 'nothing was pushed');
  });

  it('flags a fix that drops a Node version: state, PR body line, log', async () => {
    const prs = `/repos/${target.fork}/pulls?state=open&head=${encodeURIComponent(`Aryan7098:${BRANCH}`)}`;
    const oldBody = 'Night-shift copy of `node-saml/passport-saml#994` (Bump chai from 4.5.0 to 6.3.0).';
    const { opts, calls } = options('drop-node', {
      [prs]: { body: [{ number: 13, draft: true, body: oldBody }] },
      [`/repos/${target.fork}/pulls/13`]: { body: {} },
    });
    const result = await fix(job, ci, 9, [], opts);
    assert.equal(result.status, 'pushed');
    assert.equal(result.needsHuman, 'drops Node 18');

    const state = await readJson(upgradeStatePath('passport-saml', 994));
    assert.equal(state.needsHuman, 'drops Node 18');
    const patch = calls.find((call) => call.method === 'PATCH');
    const body = JSON.parse(patch.body).body;
    assert.match(body, /^\*\*Needs a human: drops Node 18\.\*\* CI matrix no longer tests Node 18\./);
    assert.ok(body.endsWith(oldBody), 'the old body stays below the line');
    assert.ok(!/"draft"/.test(patch.body), 'the PR is not marked ready');
    assert.ok(logs.some((line) => line.includes('needs a human, the fix drops Node 18')));
  });
});

describe('fixer pieces', () => {
  it('commit messages', () => {
    assert.equal(commitMessage(job, 2), 'fix: make chai 6.3.0 work (night-shift attempt 2)');
    const multi = { ...job, packages: [{ name: 'serialize-javascript', to: '7.1.4' }, { name: 'mocha', to: '12.0.3' }] };
    assert.equal(commitMessage(multi, 1), 'fix: make serialize-javascript 7.1.4 and mocha 12.0.3 work (night-shift attempt 1)');
    assert.equal(commitMessage({ repo: 'barrelsby', base: true }, 1), 'ci: fix workflow (night-shift attempt 1)');
  });

  it('interpretRun maps exit codes', () => {
    const json = (o) => JSON.stringify(o);
    const ok = json({ outcome: { status: 'success' }, final_text: 'done', structured_output: { changed: true, summary: 's' }, usage: { session: { cost_usd: 1.5 } } });
    assert.equal(interpretRun({ exitCode: 0, stdout: ok }).status, 'changed');
    assert.equal(interpretRun({ exitCode: 0, stdout: ok }).costUsd, 1.5);
    for (const code of [75, 130, 143]) assert.equal(interpretRun({ exitCode: code, stdout: '' }).status, 'retry-later');
    assert.deepEqual(interpretRun({ exitCode: 1, stdout: json({ final_text: '  nope \n' }) }).reason, 'nope');
    assert.match(interpretRun({ exitCode: 2, stdout: '', stderr: 'bad flag' }).reason, /^tirion exited 2: bad flag$/);
    assert.equal(interpretRun({ exitCode: 0, stdout: json({ structured_output: { changed: false, summary: 'x' } }) }).status, 'gave-up');
    assert.equal(interpretRun({ exitCode: 143, timedOut: true, stdout: '' }).status, 'retry-later');
  });

  it('finds Node versions in workflows and engines', () => {
    assert.deepEqual([...nodeVersionsInWorkflow(WORKFLOW)], [18, 20, 22]);
    const list = 'jobs:\n  t:\n    strategy:\n      matrix:\n        node:\n          - 16.x\n          - "18"\n        os: [ubuntu-22.04]\n';
    assert.deepEqual([...nodeVersionsInWorkflow(list)], [16, 18]);
    assert.deepEqual([...nodeVersionsInWorkflow("      - uses: actions/setup-node@v4\n        with:\n          node-version: '20.x'\n")], [20]);
    assert.equal(enginesMinMajor('>= 18'), 18);
    assert.equal(enginesMinMajor('^18.12 || >=20'), 18);
    assert.equal(enginesMinMajor('*'), null);
  });

  it('droppedNodeVersions spots a removed matrix entry or raised engines, and nothing else', () => {
    const pkg = (node) => JSON.stringify({ engines: { node } });
    assert.deepEqual(droppedNodeVersions({ 'package.json': pkg('>=18') }, { 'package.json': pkg('>=20') }), {
      dropped: [18],
      needsHuman: 'drops Node 18',
      reason: 'package.json engines.node ">=18" -> ">=20"',
    });
    const wf = '.github/workflows/ci.yml';
    assert.equal(droppedNodeVersions({ [wf]: 'node-version: [18, 20]' }, { [wf]: 'node-version: [18, 20, 22]' }), null);
    assert.equal(droppedNodeVersions({ 'package.json': pkg('>=18') }, { 'package.json': pkg('>=18') }), null);
    assert.equal(droppedNodeVersions({ [wf]: 'node-version: [12, 14]' }, { [wf]: 'node-version: [20, 22]' }).needsHuman, 'drops Node 12, 14');
  });

  it('buildTask: upgrade rules, trimmed body, later attempts, base fix', () => {
    const big = { ...job, body: 'x'.repeat(10_000) };
    const task = buildTask({ job: big, ci, attempt: 1 });
    assert.ok(task.includes('x'.repeat(6 * 1024)) && !task.includes('x'.repeat(6 * 1024 + 1)));
    assert.match(task, /\[trimmed\]/);
    assert.match(task, /never revert or pin back the bump/);
    assert.match(task, /Never add @ts-ignore, @ts-expect-error, eslint-disable or any-casts/);
    assert.match(task, /You cannot run commands: CI will test your change\./);
    assert.doesNotMatch(task, /previous attempt/);

    const second = buildTask({ job, ci: { logExcerpt: 'TypeError: new failure' }, attempt: 2, originalCi: ci });
    assert.match(second, /ERR_REQUIRE_ESM[\s\S]*Your previous attempt still failed with:\n```text\nTypeError: new failure/);
    const sonar = buildTask({ job, ci: { sonarIssues: ['Remove this unused import (S1128)'] }, attempt: 2, originalCi: ci });
    assert.match(sonar, /SonarQube rejected it:\n- Remove this unused import \(S1128\)/);

    const base = buildTask({ job: { repo: 'barrelsby', base: true }, ci: { logExcerpt: '##[error]Cache service responded with 400' } });
    assert.match(base, /^This repo's CI fails before any upgrade\. Fix the CI so it runs on supported runners: here's the log:/);
    assert.match(base, /Prefer updating \.github\/workflows/);
    assert.equal(trimBytes('abc', 10), 'abc');
  });
});
