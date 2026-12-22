import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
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
  FixerConfigError,
  baseFixBody,
  costFrom,
  interpretRun,
  needsHumanLine,
  permissionLines,
  TIRION_ALLOWED_TOOLS,
  LOCKFILE_TRAILER,
  NO_LOCKFILE_RULE,
  NO_PROTECTED_RULE,
  NO_SHELL_RULE,
  NPM_LOCK_ARGS,
  npmEnv,
  STAY_INSIDE_RULE,
  nodeVersionsInWorkflow,
  parseReply,
  REPLY_INSTRUCTION,
  runAttempt,
  shortSummary,
  trimBytes,
} from '../src/agents/fixer.mjs';
import { BASE_BRANCH, baseStatePath, upgradeStatePath } from '../src/agents/prep.mjs';
import { createGit, gitEnv } from '../src/git.mjs';
import { createGitHub } from '../src/github.mjs';
import { openMemory, rememberFix, rememberLesson } from '../src/memory.mjs';
import { queuePath, readJson, writeJsonAtomic } from '../src/state.mjs';
import { stubFetch } from './fixtures/stub-fetch.mjs';

const fakeTirion = fileURLToPath(new URL('./fixtures/fake-tirion.mjs', import.meta.url));
const fakeNpm = fileURLToPath(new URL('./fixtures/fake-npm.mjs', import.meta.url));
// The exact refusal that stopped the night at 01:08 on barrelsby#727.
const GREP_REFUSAL = 'permission: grep, denied under fail-on-ask: reads outside this workspace';
// What fake-tirion's no-json mode replies.
const NO_JSON_PROSE = `Switched chai to a dynamic import. ${'y'.repeat(400)}`;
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
    await fs.writeFile(path.join(seed, 'package-lock.json'), `${JSON.stringify({ name: 'x', lockfileVersion: 3, requires: true, packages: { '': { name: 'x' } } }, null, 2)}\n`);
    await fs.writeFile(path.join(seed, 'src', 'index.js'), "const chai = require('chai');\n");
    await fs.writeFile(path.join(seed, '.github', 'workflows', 'test.yml'), WORKFLOW);
    gitSync(['init', '--quiet', '-b', 'master'], seed);
    gitSync(['add', '-A'], seed);
    gitSync(['commit', '--quiet', '-m', 'init'], seed);
    gitSync(['checkout', '--quiet', '-b', BRANCH], seed);
    gitSync(['commit', '--quiet', '--allow-empty', '-m', 'Bump chai from 4.5.0 to 6.3.0'], seed);
    gitSync(['checkout', '--quiet', 'master'], seed);
    gitSync(['checkout', '--quiet', '-b', BASE_BRANCH], seed);
    gitSync(['commit', '--quiet', '--allow-empty', '-m', 'chore: night-shift CI health check'], seed);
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

  // Default PRs: the upgrade's (#13) and the base's (#1), bodies without a needs-human line.
  const prsOf = (branch) => `/repos/${target.fork}/pulls?state=open&head=${encodeURIComponent(`Aryan7098:${branch}`)}`;
  const oldBody = 'Night-shift copy of `node-saml/passport-saml#994` (Bump chai from 4.5.0 to 6.3.0).';
  const emptyBaseBody = 'An empty commit on top of `master`, so this fork\'s CI shows whether the base is healthy.';
  const prRoutes = (upgradeBody = oldBody, baseBody = emptyBaseBody) => ({
    [prsOf(BRANCH)]: { body: [{ number: 13, draft: true, body: upgradeBody }] },
    [`/repos/${target.fork}/pulls/13`]: { body: {} },
    [prsOf(BASE_BRANCH)]: { body: [{ number: 1, draft: true, body: baseBody }] },
    [`/repos/${target.fork}/pulls/1`]: { body: {} },
  });
  const patches = (calls) => calls.filter((call) => call.method === 'PATCH').map((call) => JSON.parse(call.body).body);

  function options(mode, routes = {}) {
    logs = [];
    const stub = stubFetch({ ...prRoutes(), ...routes });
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

  const prompt0 = () => readFileSync(path.join(workRoot, 'fixer', 'passport-saml-994-attempt-1.md'), 'utf8');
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
    assert.deepEqual(patches(calls), [], 'a plain fix leaves the PR body alone');

    const record = JSON.parse(await fs.readFile(seen(1), 'utf8'));
    assert.equal(record.hasGithubToken, false);
    assert.equal(record.hasSonarToken, false);
    const wt = path.join(workRoot, 'wt', 'passport-saml-994');
    for (const flag of ['--format', 'result-json', '--allow-network=deny']) {
      assert.ok(record.args.includes(flag), flag);
    }
    assert.equal(record.args[record.args.indexOf('--access') + 1], 'workspace');
    assert.equal(record.args[record.args.indexOf('--prompt-permission-mode') + 1], 'fail-on-ask');
    assert.ok(!record.args.includes('allow-and-record') && !record.args.includes('--deny-tool'));
    const allowed = record.args.flatMap((arg, i) => (arg === '--allow-tool' ? [record.args[i + 1]] : []));
    assert.deepEqual(allowed, [...TIRION_ALLOWED_TOOLS]);
    assert.ok(allowed.includes('apply_patch') && !allowed.includes('shell'));
    assert.deepEqual(
      logs.filter((line) => line.startsWith('tirion ')),
      [
        'tirion passport-saml#994 attempt 1: permission: read_slice, allowed and recorded: src/index.js',
        'tirion passport-saml#994 attempt 1: permission: apply_patch, allowed and recorded: Edit src/index.js',
      ],
      'every permission line reaches the night log',
    );
    assert.ok(!record.args.includes('--output-schema'), 'the Claude plan provider has no --output-schema');
    assert.match(prompt0(), new RegExp(NO_SHELL_RULE.replaceAll('.', '\\.')));
    assert.ok(!existsSync(path.join(workRoot, 'fixer', 'output-schema.json')));
    assert.equal(record.args[record.args.indexOf('-C') + 1], wt);
    assert.equal(await fs.realpath(record.cwd), await fs.realpath(wt));
    const prompt = await fs.readFile(path.join(workRoot, 'fixer', 'passport-saml-994-attempt-1.md'), 'utf8');
    assert.match(prompt, /^This repo's CI fails after upgrading chai from 4\.5\.0 to 6\.3\.0\./);
    assert.match(prompt, /ERR_REQUIRE_ESM/);
    assert.match(prompt, /Past fixes and reviewer feedback to follow:\n- chai 4->5/);
    assert.ok(prompt.endsWith(REPLY_INSTRUCTION));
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
    gitSync(['commit', '--quiet', '-m', 'fix: make chai 6.3.0 work (night-shift attempt 2)', '-m', 'Night-Shift-Job: passport-saml#994'], wt);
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
    const { opts, calls } = options('drop-node');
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
    assert.ok(logs.some((line) => line.includes('needs a human, the branch drops Node 18')));
  });

  const line18 = needsHumanLine('drops Node 18', 'CI matrix no longer tests Node 18');

  it('a later attempt is compared with the default branch, not the previous attempt', async () => {
    // The previous attempt already dropped 18; this one only touches src/. Still flagged.
    const { opts, calls } = options('cost-line', prRoutes(`${line18}\n\n${oldBody}`));
    const result = await fix(job, ci, 30, [], opts);
    assert.equal(result.status, 'pushed');
    assert.equal(result.needsHuman, 'drops Node 18');
    assert.equal((await readJson(upgradeStatePath('passport-saml', 994))).needsHuman, 'drops Node 18');
    assert.deepEqual(patches(calls), [], 'the PR body already has the right line');

    // State lost the flag (e.g. rewritten) and the PR lost its line: both come back.
    const statePath = upgradeStatePath('passport-saml', 994);
    const { needsHuman: _n, needsHumanReason: _r, ...rest } = await readJson(statePath);
    await writeJsonAtomic(statePath, rest);
    const again = options('cost-line');
    await fix(job, ci, 31, [], again.opts);
    assert.equal((await readJson(statePath)).needsHuman, 'drops Node 18');
    assert.deepEqual(patches(again.calls), [`${line18}\n\n${oldBody}`]);
  });

  it('an attempt that brings Node 18 back clears needsHuman in state and the PR body', async () => {
    const { opts, calls } = options('restore-node', prRoutes(`${line18}\n\n${oldBody}`));
    const result = await fix(job, ci, 32, [], opts);
    assert.equal(result.status, 'pushed');
    assert.equal(result.needsHuman, undefined);
    const state = await readJson(upgradeStatePath('passport-saml', 994));
    assert.ok(!('needsHuman' in state) && !('needsHumanReason' in state), JSON.stringify(state));
    assert.deepEqual(patches(calls), [oldBody]);
    assert.ok(logs.some((line) => line.includes('needs-human cleared')));
  });

  it('base PR body: lists the fix commits, with the needs-human line on top when set', async () => {
    const baseJob = { id: 'passport-saml#base', repo: 'passport-saml', base: true };
    const baseCi = { conclusion: 'failure', logExcerpt: '##[error]Cache service responded with 400' };
    const first = options('base-fix');
    const one = await fix(baseJob, baseCi, 1, [], first.opts);
    assert.equal(one.status, 'pushed');
    assert.equal(gitSync(['log', '-1', '--format=%s', BASE_BRANCH], origin), 'ci: fix workflow (night-shift attempt 1)');
    const [body1] = patches(first.calls);
    assert.equal(body1, baseFixBody('master', [{ sha: one.sha, summary: 'Update actions/setup-node to v5.' }]));
    assert.match(body1, /^This branch carries CI fixes on top of `master`/);
    assert.ok(body1.includes(`- \`${one.sha.slice(0, 7)}\` Update actions/setup-node to v5.`));
    assert.doesNotMatch(body1, /An empty commit/);

    const second = options('drop-node', prRoutes(oldBody, body1));
    const two = await fix(baseJob, baseCi, 2, [], second.opts);
    assert.equal(two.needsHuman, 'drops Node 18');
    assert.equal((await readJson(baseStatePath('passport-saml'))).needsHuman, 'drops Node 18');
    const [body2] = patches(second.calls);
    assert.ok(body2.startsWith(`${line18}\n\nThis branch carries CI fixes`), body2);
    assert.ok(body2.includes(`- \`${one.sha.slice(0, 7)}\` Update actions/setup-node to v5.`));
    assert.ok(body2.includes(`- \`${two.sha.slice(0, 7)}\` chai 6 needs Node 20: dropped 18 from the matrix.`));
  });

  it('without a json block, the git diff decides and the summary is the first 300 chars', async () => {
    const { opts } = options('no-json');
    const result = await fix(job, ci, 10, [], opts);
    assert.equal(result.status, 'pushed');
    assert.equal(result.summary, NO_JSON_PROSE.slice(0, 300));
    assert.deepEqual(result.filesChanged, ['src/index.js']);
    assert.equal(originLog('%s'), 'fix: make chai 6.3.0 work (night-shift attempt 10)');
    assert.ok(logs.some((line) => line.includes('no valid json block') && line.includes('changed: true')));
  });

  it('an invalid json block and no diff is gave-up, not a failure', async () => {
    const head = originLog('%H');
    const { opts } = options('bad-json');
    const result = await fix(job, ci, 11, [], opts);
    assert.deepEqual(result, { status: 'gave-up', reason: 'Nothing to change.', costUsd: 0.42 });
    assert.equal(originLog('%H'), head);
  });

  it('a CLI usage error or a missing tirion is config-error', async () => {
    const head = originLog('%H');
    const { opts } = options('cli-error');
    const result = await fix(job, ci, 12, [], opts);
    assert.equal(result.status, 'config-error');
    assert.match(result.reason, /^error: cli: --output-schema is not supported/);
    assert.ok(logs.some((line) => line.includes('CONFIG ERROR, stopping the night')), logs.join('\n'));

    const missing = options('fix').opts;
    missing.tirion = { command: path.join(tmp, 'missing', 'tirion.exe'), args: [] };
    const notFound = await fix(job, ci, 13, [], missing);
    assert.equal(notFound.status, 'config-error', notFound.reason);
    assert.equal(originLog('%H'), head, 'nothing was pushed');
  });

  it('a permission ask ended by fail-on-ask is refused, with the refusal line as reason, not a config-error', async () => {
    const head = originLog('%H');
    const { opts } = options('permission');
    const result = await fix(job, ci, 14, [], opts);
    assert.equal(result.status, 'refused');
    assert.equal(result.reason, 'permission: shell, denied under fail-on-ask: Using Git needs your approval');
    assert.ok(!logs.some((line) => line.includes('CONFIG ERROR')), logs.join('\n'));
    assert.ok(logs.some((line) => line.startsWith('tirion ') && line.includes('permission: shell, denied')), 'a refused permission is logged too');
    assert.equal(originLog('%H'), head, 'nothing was pushed');
  });

  it('the barrelsby#727 grep refusal is refused: its edits are dropped, nothing is committed or pushed', async () => {
    const head = originLog('%H');
    const wt = path.join(workRoot, 'wt', 'passport-saml-994');
    const { opts } = options('grep-refused');
    const result = await fix(job, ci, 60, [], opts);
    assert.deepEqual([result.status, result.reason], ['refused', GREP_REFUSAL]);
    assert.equal(originLog('%H'), head, 'nothing was pushed');
    assert.equal(gitSync(['rev-parse', 'HEAD'], wt), head, 'nothing was committed');
    assert.equal(gitSync(['status', '--porcelain'], wt), '', 'the half-done edit is gone');
    assert.ok(logs.some((line) => line.includes('attempt 60: refused, dropping its edits')), logs.join('\n'));
    assert.match(readFileSync(path.join(workRoot, 'fixer', 'passport-saml-994-attempt-60.md'), 'utf8'), new RegExp(STAY_INSIDE_RULE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  // ---- lockfiles: never Tirion's; npm regenerates package-lock.json as its own commit
  const npmRecord = () => path.join(tmp, 'npm-record.jsonl');
  const npmRuns = () => (existsSync(npmRecord()) ? readFileSync(npmRecord(), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const withNpm = (opts, mode = 'ok') => ({ ...opts, npm: { command: process.execPath, args: [fakeNpm, mode, npmRecord()] } });

  it('a lockfile Tirion edited is restored, npm regenerates it, and it is pushed as a second commit', async () => {
    const { opts } = options('lockfile');
    const before = npmRuns().length;
    const result = await fix(job, ci, 61, [], withNpm(opts));
    assert.equal(result.status, 'pushed', result.reason);
    assert.ok(logs.some((l) => l.includes('restored package-lock.json: Tirion edited a lockfile')), logs.join('\n'));

    const runs = npmRuns().slice(before);
    assert.equal(runs.length, 1, 'npm ran once');
    assert.deepEqual(runs[0].args, [...NPM_LOCK_ARGS]);
    assert.deepEqual(runs[0].args, ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']);
    assert.equal(runs[0].hasGithubToken, false);
    assert.equal(runs[0].hasSonarToken, false);
    assert.equal(runs[0].userconfigText, '', 'an empty npm user config');
    assert.ok(!path.resolve(runs[0].userconfig).startsWith(path.resolve(workRoot, 'wt')), 'the user config is not in the worktree');
    assert.deepEqual(runs[0].npmConfigKeys.map((k) => k.toLowerCase()), ['npm_config_userconfig']);

    // Two commits, pushed together: the fix (no lockfile), then npm's lockfile.
    assert.equal(originLog('%H'), result.sha, 'the pushed sha is the last commit');
    assert.equal(originLog('%s'), 'chore: update package-lock.json (night-shift attempt 61)');
    const body = originLog('%B');
    assert.match(body, /^Night-Shift-Job: passport-saml#994$/m);
    assert.match(body, new RegExp(`^${LOCKFILE_TRAILER}$`, 'm'));
    assert.equal(gitSync(['diff', '--name-only', `${result.sha}^`, result.sha], origin), 'package-lock.json');
    const fixSha = gitSync(['rev-parse', `${result.sha}^`], origin);
    assert.equal(gitSync(['log', '-1', '--format=%s', fixSha], origin), 'fix: make chai 6.3.0 work (night-shift attempt 61)');
    assert.deepEqual(gitSync(['diff', '--name-only', `${fixSha}^`, fixSha], origin).split('\n'), ['package.json', 'src/index.js']);
    const lock = JSON.parse(gitSync(['show', `${result.sha}:package-lock.json`], origin));
    assert.equal(lock.generatedBy, 'fake-npm');
    assert.equal(lock.handEdited, undefined, "Tirion's hand edit is gone");
    assert.deepEqual(lock.packages[''].dependencies, { 'left-pad': '^1.3.0' });
    assert.deepEqual(result.filesChanged, ['package-lock.json', 'package.json', 'src/index.js']);
    assert.equal(result.summary, 'Use left-pad for the padding.');
  });

  it('a kill between the fix commit and the lockfile commit: the restart adds the lockfile commit without Tirion', async () => {
    const wt = path.join(workRoot, 'wt', 'passport-saml-994');
    const pkgFile = path.join(wt, 'package.json');
    const pkg = JSON.parse(await fs.readFile(pkgFile, 'utf8'));
    await fs.writeFile(pkgFile, `${JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, 'is-odd': '^3.0.1' } }, null, 2)}\n`);
    gitSync(['add', '-A'], wt);
    gitSync(['commit', '--quiet', '-m', 'fix: make chai 6.3.0 work (night-shift attempt 62)', '-m', 'Add is-odd.', '-m', 'Night-Shift-Job: passport-saml#994'], wt);
    const fixSha = gitSync(['rev-parse', 'HEAD'], wt);
    const before = npmRuns().length;

    const { opts } = options('exit-2');
    const result = await fix(job, ci, 62, [], withNpm(opts));
    assert.equal(result.status, 'pushed', result.reason);
    assert.ok(!existsSync(seen(62)), 'Tirion did not run');
    assert.equal(npmRuns().length, before + 1, 'npm ran for the missing lockfile commit');
    assert.equal(gitSync(['rev-parse', `${result.sha}^`], origin), fixSha);
    assert.equal(originLog('%H'), result.sha);
    assert.equal(originLog('%s'), 'chore: update package-lock.json (night-shift attempt 62)');
    assert.equal(result.summary, 'Add is-odd.');

    // Killed after both commits (before or after the push): no npm, the same sha.
    const again = await fix(job, ci, 62, [], withNpm(options('exit-2').opts));
    assert.equal(again.sha, result.sha);
    assert.equal(npmRuns().length, before + 1, 'npm did not run again');
  });

  it('npm failing pushes nothing: npm-failed with npm\'s error', async () => {
    const head = originLog('%H');
    const wt = path.join(workRoot, 'wt', 'passport-saml-994');
    const { opts } = options('lockfile');
    const result = await fix(job, ci, 63, [], withNpm(opts, 'fail'));
    assert.equal(result.status, 'npm-failed');
    assert.match(result.reason, /^npm install --package-lock-only failed: npm error code ETARGET\nnpm error notarget No matching version found for left-pad@\^1\.3\.0\.$/);
    assert.equal(result.costUsd, 0.42);
    assert.equal(originLog('%H'), head, 'nothing was pushed');
    assert.equal(gitSync(['rev-parse', 'HEAD'], wt), head, 'nothing was committed');
    assert.equal(gitSync(['status', '--porcelain'], wt), '');
  });

  it('npmEnv drops the tokens and inherited npm settings and points at the empty user config', () => {
    const env = npmEnv('/tmp/empty-npmrc', { PATH: '/bin', GITHUB_TOKEN: 'g', SONAR_TOKEN: 's', npm_config_registry: 'https://evil.test', NPM_CONFIG_USERCONFIG: '/home/me/.npmrc' });
    assert.deepEqual(env, { PATH: '/bin', NPM_CONFIG_USERCONFIG: '/tmp/empty-npmrc' });
  });

  it('reads the cost from the summary line when result-json has none', async () => {
    const { opts } = options('cost-line');
    const result = await fix(job, ci, 15, [], opts);
    assert.equal(result.status, 'pushed');
    assert.equal(result.costUsd, 0.19);
    assert.ok(logs.some((line) => line.endsWith('$0.19')), logs.join('\n'));
  });

  it('gives Tirion the crew memory: repo lessons first, then package hints from other repos', async () => {
    const store = openMemory();
    const quiet = () => {};
    await rememberLesson({ repo: 'passport-saml', pr: 3, comment: 'Keep CommonJS consumers working: use dynamic import().', commentId: 501, night: '2026-12-21', store, logger: quiet });
    await rememberFix({ repo: 'barrelsby', packages: [{ name: 'chai', from: '4.5.0', to: '6.3.0' }], summary: 'await import in src/index.js', filesChanged: ['src/index.js'], prUrl: 'https://example.test/pull/9', head: 'abc1234', night: '2026-12-21', store, logger: quiet });
    const { opts } = options('fix');
    const result = await fix(job, ci, 16, [], opts);
    const prompt = await fs.readFile(path.join(workRoot, 'fixer', 'passport-saml-994-attempt-16.md'), 'utf8');
    assert.match(prompt, /Past fixes and reviewer feedback to follow:/);
    const lessonAt = prompt.indexOf('Keep CommonJS consumers working');
    const hintAt = prompt.indexOf('Proven fix in barrelsby for chai 4.5.0 → 6.3.0: await import in src/index.js');
    assert.ok(lessonAt > 0 && hintAt > lessonAt, 'repo lesson comes before the cross-repo package hint');
    assert.ok(logs.some((line) => line.includes('memory gave 2 past fixes/lessons for passport-saml')), logs.join('\n'));
    assert.ok(logs.some((line) => line.includes('memory hint: Keep CommonJS consumers working')));
    assert.ok(['pushed', 'gave-up'].includes(result.status), result.status);
  });

  it('runAttempt: a refused permission is a counted attempt, and the next prompt lists it under "Earlier attempts"', async () => {
    const statePath = upgradeStatePath('passport-saml', 994);
    // Attempt 21: earlier tests already committed lower attempt numbers on the branch.
    await writeJsonAtomic(queuePath(), [job]);
    await writeJsonAtomic(statePath, { ci, fixAttempts: 20 });
    const refused = await runAttempt(target, '994', options('grep-refused').opts);
    assert.deepEqual([refused.status, refused.reason], ['refused', GREP_REFUSAL]);
    const state = await readJson(statePath);
    assert.equal(state.fixAttempts, 21, 'counted as an attempt');
    assert.deepEqual([state.attempts.at(-1).status, state.attempts.at(-1).summary], ['refused', GREP_REFUSAL]);

    await runAttempt(target, '994', options('no-change').opts);
    const next = readFileSync(path.join(workRoot, 'fixer', 'passport-saml-994-attempt-22.md'), 'utf8');
    assert.ok(next.includes(`Earlier attempts (do not repeat what they tried):\n- attempt 21 was refused a permission: ${GREP_REFUSAL}`), next);
    assert.ok(next.includes(`- ${STAY_INSIDE_RULE}`));
  });

  it('runAttempt: a refused protected-file edit is refused too (counted), and the next attempt is told why', async () => {
    const statePath = upgradeStatePath('passport-saml', 994);
    const head = originLog('%H');
    await writeJsonAtomic(queuePath(), [job]);
    await writeJsonAtomic(statePath, { ci, fixAttempts: 70 });
    const refused = await runAttempt(target, '994', options('protected').opts);
    const reason = 'permission: apply_patch, denied under fail-on-ask: Editing this protected content needs approval for this exact edit and its destinations.';
    assert.deepEqual([refused.status, refused.reason], ['refused', reason]);
    assert.ok(logs.some((line) => line.startsWith('fixer passport-saml#994 attempt 71: refused, dropping its edits (permission: apply_patch')), logs.join('\n'));
    assert.ok(!logs.some((line) => line.includes('CONFIG ERROR')), logs.join('\n'));
    assert.ok(logs.some((line) => line.startsWith('tirion ') && line.includes('protected content')), 'the refusal is logged');
    assert.equal(originLog('%H'), head, 'nothing was pushed');
    const state = await readJson(statePath);
    assert.equal(state.fixAttempts, 71, 'counted as an attempt');
    assert.equal(state.attempts.at(-1).status, 'refused');

    await runAttempt(target, '994', options('no-change').opts);
    const next = readFileSync(path.join(workRoot, 'fixer', 'passport-saml-994-attempt-72.md'), 'utf8');
    assert.ok(next.includes(`Earlier attempts (do not repeat what they tried):\n- attempt 71 was refused a permission: ${reason}`), next);
    assert.ok(next.includes(`- ${NO_PROTECTED_RULE}`));
  });

  it('runAttempt appends every counted attempt to state.attempts and keeps history', async () => {
    const statePath = upgradeStatePath('passport-saml', 994);
    const history = [{ at: 't1', sha: 'abc', class: 'code-break', keyLine: 'ERR_REQUIRE_ESM' }];
    const earlier = { attempt: 40, at: 't0', status: 'gave-up', sha: null, costUsd: null, summary: 'old' };
    await writeJsonAtomic(queuePath(), [job]);
    await writeJsonAtomic(statePath, { ci, fixAttempts: 40, history, attempts: [earlier] });

    const pushed = await runAttempt(target, '994', options('cost-line').opts);
    const gaveUp = await runAttempt(target, '994', options('exit-1').opts);
    await runAttempt(target, '994', options('exit-75').opts);
    const state = await readJson(statePath);
    assert.deepEqual(state.history, history);
    assert.equal(state.fixAttempts, 42, 'retry-later is not counted');
    assert.deepEqual(
      state.attempts.map(({ at: _at, ...rest }) => rest),
      [
        { attempt: 40, status: 'gave-up', sha: null, costUsd: null, summary: 'old' },
        { attempt: 41, status: 'pushed', sha: pushed.sha, costUsd: 0.19, summary: 'Small fix.' },
        { attempt: 42, status: 'gave-up', sha: null, costUsd: 0.42, summary: gaveUp.reason },
      ],
    );
    assert.ok(state.attempts.slice(1).every((a) => !Number.isNaN(Date.parse(a.at))));
  });

  // An upgrade branch on a fixed base inherits the base's "(night-shift attempt N)" commits.
  async function upgradeOnFixedBase() {
    const side = path.join(tmp, 'side');
    gitSync(['clone', '--quiet', origin, side], tmp);
    gitSync(['checkout', '--quiet', '-b', 'night-shift/base-2', 'origin/master'], side);
    gitSync(['commit', '--quiet', '--allow-empty', '-m', 'ci: fix workflow (night-shift attempt 1)', '-m', 'Update setup-node.', '-m', 'Night-Shift-Job: passport-saml#base'], side);
    gitSync(['commit', '--quiet', '--allow-empty', '-m', 'ci: fix workflow (night-shift attempt 2)', '-m', 'Old commit without a trailer.'], side);
    const baseTip = gitSync(['rev-parse', 'HEAD'], side);
    gitSync(['checkout', '--quiet', '-b', 'night-shift/pr-995'], side);
    gitSync(['commit', '--quiet', '--allow-empty', '-m', 'Bump mocha from 11.8.0 to 12.0.3'], side);
    gitSync(['push', '--quiet', 'origin', 'night-shift/base-2', 'night-shift/pr-995'], side);
    await writeJsonAtomic(upgradeStatePath('passport-saml', 995), { baseRef: 'night-shift/base-2' });
    return { baseTip, job995: { ...job, id: 'passport-saml#995@abcdef0', upstreamPr: 995, title: 'Bump mocha', packages: [{ name: 'mocha', to: '12.0.3' }] } };
  }
  const noPr = { [prsOf('night-shift/pr-995')]: { body: [] } };
  const head995 = (format) => gitSync(['log', '-1', `--format=${format}`, 'night-shift/pr-995'], origin);

  it('regression: inherited base attempt commits do not count; attempt 1 of the upgrade still runs Tirion', async () => {
    const { baseTip, job995 } = await upgradeOnFixedBase();
    const { opts } = options('fix', noPr);
    const result = await fix(job995, ci, 1, [], opts);
    assert.equal(result.status, 'pushed', result.reason);
    assert.ok(existsSync(path.join(workRoot, 'fixer', 'passport-saml-995-attempt-1.md.seen.json')), 'Tirion ran');
    assert.ok(!logs.some((l) => l.includes('already committed')), logs.join('\n'));
    assert.notEqual(result.sha, baseTip);
    assert.equal(head995('%H'), result.sha, 'origin is at the pushed sha');
    assert.equal(head995('%s'), 'fix: make mocha 12.0.3 work (night-shift attempt 1)');
    assert.match(head995('%B'), /^Night-Shift-Job: passport-saml#995$/m);

    // A rerun of attempt 1 now finds this job's own commit.
    const again = options('exit-2', noPr);
    const rerun = await fix(job995, ci, 1, [], again.opts);
    assert.equal(rerun.sha, result.sha);
    assert.equal(rerun.summary, 'Load chai with a dynamic import: chai 6 is ESM-only.', 'the trailer is not part of the summary');
  });

  it('"pushed <sha>" with the remote branch elsewhere is an error for the job', async () => {
    const { opts } = options('cost-line', noPr);
    const real = opts.git;
    opts.git = async (args, o) => (args[0] === 'ls-remote' ? { code: 0, stdout: `${'e'.repeat(40)}\trefs/heads/night-shift/pr-995\n`, stderr: '' } : real(args, o));
    const result = await fix({ ...job, id: 'passport-saml#995@abcdef0', upstreamPr: 995, packages: [{ name: 'mocha', to: '12.0.3' }] }, ci, 2, [], opts);
    assert.equal(result.status, 'error');
    assert.match(result.reason, /^pushed [0-9a-f]{7}, but origin night-shift\/pr-995 is at eeeeeee$/);
    assert.ok(logs.some((l) => l.includes('error: pushed')));
  });

  it('runAttempt: a config error throws, is not counted and writes nothing to state', async () => {
    const statePath = upgradeStatePath('passport-saml', 994);
    const state = { ci, fixAttempts: 4, lastFix: { attempt: 4, status: 'gave-up' } };
    await writeJsonAtomic(queuePath(), [job]);
    await writeJsonAtomic(statePath, state);
    const { opts } = options('cli-error');
    await assert.rejects(runAttempt(target, '994', opts), (err) => err instanceof FixerConfigError && /not counted/.test(err.message));
    assert.deepEqual(await readJson(statePath), state);
  });
});

describe('fixer pieces', () => {
  it('commit messages', () => {
    assert.equal(commitMessage(job, 2), 'fix: make chai 6.3.0 work (night-shift attempt 2)');
    const multi = { ...job, packages: [{ name: 'serialize-javascript', to: '7.1.4' }, { name: 'mocha', to: '12.0.3' }] };
    assert.equal(commitMessage(multi, 1), 'fix: make serialize-javascript 7.1.4 and mocha 12.0.3 work (night-shift attempt 1)');
    assert.equal(commitMessage({ repo: 'barrelsby', base: true }, 1), 'ci: fix workflow (night-shift attempt 1)');
  });

  it('interpretRun maps exit codes and spots config errors', () => {
    const json = (o) => JSON.stringify(o);
    const block = (o) => `Done.\n\n\`\`\`json\n${JSON.stringify(o)}\n\`\`\``;
    const ok = json({ outcome: { status: 'success' }, final_text: block({ changed: true, summary: 's', confidence: 'high' }), usage: { session: { cost_usd: 1.5 } } });
    const done = interpretRun({ exitCode: 0, stdout: ok });
    assert.equal(done.status, 'finished');
    assert.deepEqual(done.reply, { changed: true, summary: 's', confidence: 'high' });
    assert.equal(done.prose, 'Done.');
    assert.equal(done.costUsd, 1.5);
    for (const code of [75, 130, 143]) assert.equal(interpretRun({ exitCode: code, stdout: '' }).status, 'retry-later');
    assert.deepEqual(interpretRun({ exitCode: 1, stdout: json({ final_text: '  nope \n' }) }).reason, 'nope');
    assert.match(interpretRun({ exitCode: 2, stdout: '', stderr: 'bad flag' }).reason, /^tirion exited 2: bad flag$/);
    assert.equal(interpretRun({ exitCode: 143, timedOut: true, stdout: '' }).status, 'retry-later');

    const cli = 'error: cli: --output-schema is not supported for provider `claude_code` model `claude-opus-5-5`';
    const fromStderr = interpretRun({ exitCode: 2, stdout: '', stderr: `${cli}\n` });
    assert.deepEqual([fromStderr.status, fromStderr.reason], ['config-error', cli]);
    assert.equal(interpretRun({ exitCode: 1, stdout: json({ final_text: cli }) }).status, 'config-error');
    assert.equal(interpretRun({ exitCode: 1, stdout: '', stderr: 'spawn tirion ENOENT' }).status, 'config-error');
    assert.equal(interpretRun({ exitCode: 1, stdout: json({ final_text: 'ENOENT in the test log' }) }).status, 'gave-up');
  });

  it('permissionLines collects every permission line, and a denial under any mode is refused', () => {
    assert.deepEqual(permissionLines('x\npermission: apply_patch, allowed and recorded: Edit a\n', '  permission: grep, allowed\n'), [
      'permission: apply_patch, allowed and recorded: Edit a',
      'permission: grep, allowed',
    ]);
    const denied = interpretRun({ exitCode: 1, stdout: '', stderr: 'permission: webfetch, denied: network is off\n' });
    assert.deepEqual([denied.status, denied.reason], ['refused', 'permission: webfetch, denied: network is off']);
    const person = interpretRun({ exitCode: 1, stdout: '', stderr: 'apply_patch ../../../.env: This permission needs a person to choose\n' });
    assert.deepEqual([person.status, person.reason], ['refused', 'apply_patch ../../../.env: This permission needs a person to choose']);
    const allowed = interpretRun({ exitCode: 1, stdout: JSON.stringify({ final_text: 'gave up' }), stderr: 'permission: apply_patch, allowed and recorded: x\n' });
    assert.equal(allowed.status, 'gave-up', 'an allowed permission is not a config error');
  });

  it('every refused permission is refused with its line as reason; only cli errors and a missing binary are config-error', () => {
    // The exact line that stopped the night at 01:08 on barrelsby#727.
    const grep = interpretRun({ exitCode: 1, stdout: JSON.stringify({ final_text: 'Let me look in the npm cache.' }), stderr: `${GREP_REFUSAL}\n` });
    assert.deepEqual([grep.status, grep.reason], ['refused', GREP_REFUSAL]);

    const denied = 'permission: apply_patch, denied under fail-on-ask: Editing this protected content needs approval for this exact edit and its destinations.';
    const once = 'permission: denied once: the selected --prompt-permission-mode denied this request; choose allow-and-record or auto-approve-ask to allow eligible requests; the permission was applied';
    const prose = JSON.stringify({ final_text: 'The fix needs a registry setting in .npmrc.' });
    const refused = interpretRun({ exitCode: 1, stdout: prose, stderr: `${denied}\n${once}\n` });
    assert.deepEqual([refused.status, refused.reason], ['refused', denied], 'the line that names the tool, not the generic follow-up');

    const shell = interpretRun({
      exitCode: 1,
      stdout: JSON.stringify({ final_text: 'I need to check git status first.' }),
      stderr: 'permission: shell, denied under fail-on-ask: Using Git needs your approval\nerror: non-interactive prompt requested permission\n',
    });
    assert.deepEqual([shell.status, shell.reason], ['refused', 'permission: shell, denied under fail-on-ask: Using Git needs your approval']);
    const both = interpretRun({ exitCode: 1, stdout: '', stderr: `${denied}\npermission: webfetch, denied: network is off\n` });
    assert.deepEqual([both.status, both.reason], ['refused', denied], 'the first refusal');
    // Only the generic follow-up line, no tool named: refused with that line.
    const generic = interpretRun({ exitCode: 1, stdout: '', stderr: `${once}\n` });
    assert.deepEqual([generic.status, generic.reason], ['refused', once]);
    // A refusal wins over exit 0 and over a retry-later exit.
    assert.equal(interpretRun({ exitCode: 0, stdout: '', stderr: `${GREP_REFUSAL}\n` }).status, 'refused');
    assert.equal(interpretRun({ exitCode: 75, stdout: '', stderr: `${GREP_REFUSAL}\n` }).status, 'refused');
    // Real setup problems stay config-error, even next to a refusal.
    assert.equal(interpretRun({ exitCode: 2, stdout: '', stderr: `error: cli: unknown flag --nope\n${GREP_REFUSAL}\n` }).status, 'config-error');
  });

  it('shortSummary: first sentence, else a cut at a word boundary with an ellipsis', () => {
    const body =
      'Updated the GitHub Actions workflows to actions/checkout@v4 and actions/setup-node@v4; the old setup-node@v2 npm cache was what failed with the 400 error. CI Node versions changed from 12/14/16/17 to 18.x/20.x.';
    assert.equal(
      shortSummary(body),
      'Updated the GitHub Actions workflows to actions/checkout@v4 and actions/setup-node@v4; the old setup-node@v2 npm cache was what failed with the 400 error.',
    );
    const long = `Pinned the Node.js CI matrix ${'and the publish workflow '.repeat(12)}to 18.x`;
    const cut = shortSummary(long);
    assert.ok(cut.length <= 200 && cut.endsWith('…'), cut);
    assert.ok(long.startsWith(cut.slice(0, -1)) && long[cut.length - 1] === ' ', 'cut at a word boundary');
    assert.equal(shortSummary('  Short.\nSecond line.'), 'Short.');
    assert.equal(shortSummary('no full stop'), 'no full stop');
    assert.equal(shortSummary(undefined), '');
  });

  it('costFrom: usage first, then the "tirion: ... $N.NN, session" line', () => {
    assert.equal(costFrom({ usage: { session: { cost_usd: 1.25 } } }, 'tirion: x $0.19, session'), 1.25);
    assert.equal(costFrom({ usage: { cost_usd: 0.5 } }), 0.5);
    assert.equal(costFrom({ usage: {} }, 'noise\ntirion: done · 3 turns · $0.19, session $0.19\n'), 0.19);
    assert.equal(costFrom(null, '', 'tirion: done · $2, session'), 2);
    assert.equal(costFrom(null, 'paid $5, session but not a tirion line'), null);
  });

  it('parseReply reads the last json block and rejects bad ones', () => {
    const fence = '```';
    const two = `${fence}json\n{"changed": false, "summary": "a", "confidence": "low"}\n${fence}\nthen\n${fence}json\n{"changed": true, "summary": " b ", "confidence": "high"}\n${fence}`;
    assert.deepEqual(parseReply(two), { changed: true, summary: 'b', confidence: 'high' });
    assert.equal(parseReply(`${fence}json\n{"changed": tru\n${fence}`), null);
    assert.equal(parseReply(`${fence}json\n{"summary": "x"}\n${fence}`), null);
    assert.equal(parseReply('no block here'), null);
    assert.equal(parseReply(`${fence}json\n{"changed": true, "confidence": "very"}\n${fence}`).confidence, 'low');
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
    assert.ok(task.includes(NO_SHELL_RULE));
    assert.ok(task.includes('- Never edit .npmrc, .yarnrc*, CI secrets or other files that make npm run code or grant access; if the fix needs that, stop and say so.'));
    assert.ok(task.includes('- Never edit package-lock.json or any lockfile. Change package.json only; npm regenerates the lockfile after you finish.'));
    assert.ok(task.includes('- Only read and search inside this folder. Never look in the npm cache, home folder or any other path outside it: that ends your run.'));
    assert.doesNotMatch(task, /previous attempt|Earlier attempts/);

    const second = buildTask({ job, ci: { logExcerpt: 'TypeError: new failure' }, attempt: 2, originalCi: ci });
    assert.match(second, /ERR_REQUIRE_ESM[\s\S]*Your previous attempt still failed with:\n```text\nTypeError: new failure/);
    // Attempt 1 after a gate rejection: CI passed, so no "CI fails" and no empty log.
    const issue = { rule: 'S1128', message: 'Remove this unused import', file: 'src/a.js', line: 1 };
    const sonarFirst = buildTask({ job, ci: { conclusion: 'success', logExcerpt: '', sonarIssues: [issue] }, attempt: 1 });
    assert.match(sonarFirst, /^This repo's CI passes after upgrading chai from 4\.5\.0 to 6\.3\.0, but SonarQube rejected the upgrade\. Fix what it found and keep the new version\.\n\nWhat SonarQube found:\n- src\/a\.js:1 Remove this unused import \(S1128\)\n/);
    assert.doesNotMatch(sonarFirst, /CI fails|failing CI log|no log excerpt/);
    assert.ok(sonarFirst.includes('never revert or pin back the bump') && sonarFirst.endsWith(REPLY_INSTRUCTION));
    const gateFirst = buildTask({ job, ci: { conclusion: 'success', gateReasons: ['edits package-lock.json by hand'] }, attempt: 1 });
    assert.match(gateFirst, /^This repo's CI passes after upgrading .*, but the Gatekeeper rejected the upgrade\.[\s\S]*Why the Gatekeeper rejected it:\n- edits package-lock\.json by hand\n/);
    const conditionOnly = buildTask({ job, ci: { conclusion: 'success', sonarIssues: [] }, attempt: 1 });
    assert.match(conditionOnly, /but SonarQube rejected the upgrade[\s\S]*a quality-gate condition \(such as coverage on new code\) failed/);
    const baseFirst = buildTask({ job: { repo: 'barrelsby', base: true }, ci: { conclusion: 'success', sonarIssues: [issue] }, attempt: 1 });
    assert.match(baseFirst, /^This repo's CI passes on the base branch, but SonarQube rejected the base check\.[\s\S]*What SonarQube found:\n- src\/a\.js:1/);
    assert.doesNotMatch(baseFirst, /CI fails/);
    // A real CI failure on attempt 1 is unchanged: the same task as before, with its log.
    assert.match(buildTask({ job, ci, attempt: 1 }), /^This repo's CI fails after upgrading chai from 4\.5\.0 to 6\.3\.0\. Make the code work with the new version\.\n\nHere is the failing CI log:\n```text\nError \[ERR_REQUIRE_ESM\]/);
    const reviewed = buildTask({ job, ci: { conclusion: 'success', reviewReasons: ['src/index.js: hides the error'] }, attempt: 2, originalCi: ci });
    assert.match(reviewed, /A reviewer rejected the previous attempt:\n- src\/index\.js: hides the error\n/);
    const sonar = buildTask({ job, ci: { sonarIssues: ['Remove this unused import (S1128)'] }, attempt: 2, originalCi: ci });
    assert.match(sonar, /SonarQube rejected it:\n- Remove this unused import \(S1128\)/);

    const base = buildTask({ job: { repo: 'barrelsby', base: true }, ci: { logExcerpt: '##[error]Cache service responded with 400' } });
    assert.match(base, /^This repo's CI fails before any upgrade\. Fix the CI so it runs on supported runners: here's the log:/);
    assert.match(base, /Prefer updating \.github\/workflows/);
    assert.ok(base.endsWith(REPLY_INSTRUCTION) && task.endsWith(REPLY_INSTRUCTION));
    assert.ok(base.includes(NO_SHELL_RULE));
    assert.ok(base.includes(STAY_INSIDE_RULE) && base.includes(NO_LOCKFILE_RULE), 'both prompts carry the folder and lockfile rules');
    const later = buildTask({
      job,
      ci,
      attempt: 3,
      earlierAttempts: [
        { attempt: 1, status: 'refused', summary: GREP_REFUSAL },
        { attempt: 2, status: 'npm-failed', summary: 'npm install --package-lock-only failed: npm error notarget' },
        { attempt: 0, status: 'pushed', summary: 'not listed' },
      ],
    });
    assert.ok(
      later.includes(`Earlier attempts (do not repeat what they tried):\n- attempt 1 was refused a permission: ${GREP_REFUSAL}\n- attempt 2 npm could not update package-lock.json: npm install --package-lock-only failed: npm error notarget\n`),
      later,
    );
    assert.equal(trimBytes('abc', 10), 'abc');
  });
});
