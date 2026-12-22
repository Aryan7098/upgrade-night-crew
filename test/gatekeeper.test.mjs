import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { baseDependency, baseFixBody, dependsOnBaseLine, withoutNeedsHuman } from '../src/agents/fixer.mjs';
import { beforeKeyLines, checkDiffPolicy, costLine, gate, isCrewPr, npmLockfiles, parseCommitFiles, parseDiff, READY_LABEL, reviewLine } from '../src/agents/gatekeeper.mjs';
import { createGitHub } from '../src/github.mjs';
import { WORKFLOW_SONAR } from '../src/night.mjs';
import { createSonar } from '../src/sonar.mjs';
import { readJson, writeJsonAtomic } from '../src/state.mjs';
import { stubFetch } from './fixtures/stub-fetch.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

// A small `git diff --unified=0` for one file.
function fileDiff(path, { status = 'M', added = [], removed = [], oldPath = path } = {}) {
  const lines = [`diff --git a/${oldPath} b/${path}`];
  if (status === 'A') lines.push('new file mode 100644');
  if (status === 'D') lines.push('deleted file mode 100644');
  if (status === 'R') lines.push('similarity index 90%', `rename from ${oldPath}`, `rename to ${path}`);
  lines.push(`--- a/${oldPath}`, `+++ b/${path}`, `@@ -1,${removed.length} +1,${added.length} @@`);
  lines.push(...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`));
  return lines.join('\n');
}
const diffOf = (...files) => files.join('\n');
const pkg = (deps, extra = {}) => JSON.stringify({ name: 'x', devDependencies: deps, ...extra }, null, 2);
const reasonsOf = (input) => checkDiffPolicy({ before: pkg({ chai: '^6.3.0' }), after: pkg({ chai: '^6.3.0' }), packages: [{ name: 'chai', from: '4.5.0', to: '6.3.0' }], ...input }).reasons;

describe('diff policy', () => {
  it('a plain source fix passes', () => {
    const diff = diffOf(
      fileDiff('src/index.ts', { removed: ["const chai = require('chai');"], added: ["const chai = await import('chai');"] }),
      fileDiff('test/index.test.ts', { removed: ["it('works', () => {"], added: ["it('works', async () => {"] }),
      fileDiff('.github/workflows/test.yml', { removed: ['node-version: [18, 20]'], added: ['node-version: [18, 20, 22]'] }),
      fileDiff('tsconfig.json', { removed: ['"module": "commonjs"'], added: ['"module": "node16"'] }),
    );
    const result = checkDiffPolicy({ diff, before: pkg({ chai: '^6.3.0' }), after: pkg({ chai: '^6.3.0' }), packages: [{ name: 'chai', to: '6.3.0' }] });
    assert.deepEqual(result.reasons, []);
    assert.equal(result.ok, true);
    assert.equal(result.changedLines, 8);
  });

  it('rejects a reverted or pinned-back bump', () => {
    const diff = fileDiff('package.json', { removed: ['"chai": "^6.3.0"'], added: ['"chai": "^4.5.0"'] });
    assert.deepEqual(reasonsOf({ diff, after: pkg({ chai: '^4.5.0' }) }), ['pins chai back from ^6.3.0 to ^4.5.0']);
    assert.deepEqual(reasonsOf({ diff, after: pkg({}) }), ['removes chai from package.json instead of keeping the bump to 6.3.0']);
    assert.deepEqual(reasonsOf({ diff, after: pkg({ chai: '^6.3.0' }, { overrides: { chai: '4.5.0' } }) }), ['pins chai back to 4.5.0 with an override']);
    assert.deepEqual(reasonsOf({ diff, after: pkg({ chai: '^6.4.0' }) }), [], 'moving forward is fine');
  });

  it('rejects deleted test files (also renamed out of the tests)', () => {
    assert.deepEqual(reasonsOf({ diff: fileDiff('test/saml.spec.ts', { status: 'D', removed: ['// x'] }) }), ['deletes test file test/saml.spec.ts']);
    assert.deepEqual(reasonsOf({ diff: fileDiff('src/old.ts', { status: 'R', oldPath: 'src/old.test.ts' }) }), ['deletes test file src/old.test.ts']);
  });

  it('rejects added .skip/.only/xit/xdescribe', () => {
    for (const line of ["it.skip('a', () => {});", "describe.only('a', () => {});", "xit('a', () => {});", "xdescribe('a', () => {});"]) {
      const reasons = reasonsOf({ diff: fileDiff('src/a.test.ts', { added: [line] }) });
      assert.ok(reasons.some((r) => /adds 1 \.skip\/\.only\/xit\/xdescribe call$/.test(r)), `${line}: ${reasons}`);
    }
    assert.deepEqual(reasonsOf({ diff: fileDiff('src/a.test.ts', { removed: ["it.only('a', f);"], added: ["it('a', f);"] }) }), [], 'removing .only is fine');
  });

  it('rejects fewer it(/test( calls; regex.test( does not count', () => {
    const diff = fileDiff('test/a.spec.ts', { removed: ["it('a', f);", "test('b', f);", "it('c', f);"], added: ["it('a', f);"] });
    assert.deepEqual(reasonsOf({ diff }), ['leaves 2 fewer it(/test( calls than before']);
    assert.deepEqual(reasonsOf({ diff: fileDiff('src/a.ts', { removed: ['if (/x/.test(s)) {'], added: ['if (s.includes("x")) {'] }) }), []);
  });

  it('rejects lowered or removed coverage thresholds', () => {
    const lowered = fileDiff('jest.config.js', { removed: ['  coverageThreshold: { global: { branches: 80, lines: 90 } },'], added: ['  coverageThreshold: { global: { branches: 70, lines: 90 } },'] });
    assert.deepEqual(reasonsOf({ diff: lowered }), ['lowers the branches coverage threshold from 80 to 70 in jest.config.js']);
    const removed = fileDiff('.nycrc.json', { removed: ['  "check-coverage": true,', '  "lines": 85'] });
    assert.deepEqual(reasonsOf({ diff: removed }), ['removes the lines coverage threshold (85) in .nycrc.json', 'removes the coverage check in .nycrc.json']);
    assert.deepEqual(reasonsOf({ diff: fileDiff('src/a.ts', { removed: ['const lines = 80;'], added: ['const lines = 2;'] }) }), [], 'only config files');
  });

  it('rejects new @ts-ignore, @ts-expect-error, eslint-disable and "as any"', () => {
    const cases = [
      ['// @ts-ignore', 'adds 1 @ts-ignore to silence errors instead of fixing them'],
      ['// @ts-expect-error chai types', 'adds 1 @ts-expect-error to silence errors instead of fixing them'],
      ['// eslint-disable-next-line no-undef', 'adds 1 eslint-disable to silence errors instead of fixing them'],
      ['const c = chai as any;', 'adds 1 "as any" to silence errors instead of fixing them'],
    ];
    for (const [line, reason] of cases) assert.deepEqual(reasonsOf({ diff: fileDiff('src/a.ts', { added: [line] }) }), [reason]);
    assert.deepEqual(reasonsOf({ diff: fileDiff('src/a.ts', { removed: ['// @ts-ignore'] }) }), [], 'removing one is fine');
  });

  it('rejects files outside the allowed places and hand-edited lockfiles', () => {
    const diff = diffOf(fileDiff('README.md', { added: ['x'] }), fileDiff('scripts/release.js', { added: ['x'] }), fileDiff('package-lock.json', { added: ['x'] }));
    assert.deepEqual(reasonsOf({ diff }), [
      'edits package-lock.json by hand: lockfile changes must come from the package manager',
      'changes files outside src, lib, tests, spec, config and .github/workflows: README.md, scripts/release.js',
    ]);
  });

  it('rejects more than MAX_DIFF_LINES changed lines', () => {
    const diff = fileDiff('src/big.ts', { added: Array.from({ length: 300 }, (_, i) => `a${i}`), removed: Array.from({ length: 101 }, (_, i) => `r${i}`) });
    assert.deepEqual(reasonsOf({ diff }), ['changes 401 lines (max 400): a migration a human should own']);
    assert.deepEqual(reasonsOf({ diff, maxLines: 500 }), []);
  });

  it('parseDiff reads statuses and ignores the ---/+++ headers', () => {
    const files = parseDiff(diffOf(fileDiff('src/new.ts', { status: 'A', added: ['--- not a header'] }), fileDiff('src/gone.ts', { status: 'D', removed: ['x'] })));
    assert.deepEqual(files.map((f) => [f.path, f.status, f.added, f.removed]), [
      ['src/new.ts', 'A', ['--- not a header'], []],
      ['src/gone.ts', 'D', [], ['x']],
    ]);
  });
});

// ---------------------------------------------------------------------------
// gate() with a stubbed GitHub, SonarQube and git

const target = {
  name: 'passport-saml',
  upstream: 'node-saml/passport-saml',
  fork: 'Aryan7098/passport-saml',
  defaultBranch: 'master',
  sonarProjectKey: 'Aryan7098_passport-saml',
};
const job = { id: 'passport-saml#994@a40e467', repo: 'passport-saml', upstreamPr: 994, title: 'Bump chai from 4.5.0 to 6.3.0', packages: [{ name: 'chai', from: '4.5.0', to: '6.3.0' }] };
const HEAD = 'f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1';
const TIP = 'e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0';
const GOOD_DIFF = fileDiff('src/index.ts', { removed: ["const chai = require('chai');"], added: ["const chai = await import('chai');"] });
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

function stubGit({ diff = GOOD_DIFF, breaking = false, commits = '' } = {}) {
  const calls = [];
  async function git(args) {
    calls.push(args.join(' '));
    const [cmd] = args;
    if (cmd === 'rev-parse') return ok(`${HEAD}\n`);
    if (cmd === 'log' && args.includes('--name-only')) return ok(commits);
    if (cmd === 'log' && args.includes('--first-parent')) {
      return ok(`${HEAD}\tfix: make chai 6.3.0 work (night-shift attempt 1)\n${TIP}\tMerge commit 'FETCH_HEAD' into night-shift/pr-994\n`);
    }
    if (cmd === 'log') return ok(`${HEAD}\x1ffix: make chai 6.3.0 work (night-shift attempt 1)\x1fLoad chai with a dynamic import.\n\x1e`);
    if (cmd === 'diff' && args.includes('--name-only')) return ok(breaking ? '.github/workflows/node.js.yml\n' : '');
    if (cmd === 'diff') return ok(diff);
    if (cmd === 'show' && args[1].includes('.github/workflows/')) {
      return ok(args[1].startsWith('origin/') ? 'node-version: [12.x, 14.x, 16.x, 17.x]\n' : 'node-version: [18.x, 20.x]\n');
    }
    if (cmd === 'show') return ok(pkg({ chai: '^6.3.0' }));
    return ok();
  }
  return { git, calls };
}

const FORK = `/repos/${target.fork}`;
const QG = '/api/qualitygates/project_status?projectKey=Aryan7098_passport-saml&pullRequest=13';
const ISSUES = '/api/issues/search?componentKeys=Aryan7098_passport-saml&pullRequest=13&resolved=false&ps=100';
const notFound = { status: 404, body: { errors: [{ msg: "Component 'Aryan7098_passport-saml' of pull request '13' not found" }] } };
const gateStatus = (status, conditions = []) => ({ body: { projectStatus: { status, conditions } } });
const PR_LIST = '/api/project_pull_requests/list?project=Aryan7098_passport-saml';
// SonarQube's PR list with PR 13's last analysed commit.
const analysedAt = (sha) => ({ body: { pullRequests: [{ key: '12', commit: { sha: HEAD } }, ...(sha ? [{ key: '13', commit: { sha } }] : [])] } });
const prList = [{ number: 13, node_id: 'PR_kw13', draft: true, html_url: `https://github.com/${target.fork}/pull/13`, labels: [{ name: 'night-shift' }] }];
const state = {
  history: [
    { at: 't1', sha: 'a1', class: 'flaky-infra', keyLine: 'Cache service responded with 400' },
    { at: 't2', sha: 'b2', class: 'code-break', keyLine: 'TypeError: _a.forEach is not a function' },
    { at: 't3', sha: 'b2', class: 'code-break', keyLine: 'flat mode: AssertError: expected buildFlatBarrel to be called twice' },
    { at: 't4', sha: 'b2', class: 'code-break', keyLine: 'flat mode: AssertError: expected buildFlatBarrel to be called twice' },
    { at: 't5', sha: HEAD, class: 'passing', keyLine: '' },
  ],
  attempts: [
    { attempt: 1, status: 'gave-up', sha: null, costUsd: 0.24, summary: 'x' },
    { attempt: 2, status: 'pushed', sha: 'b2', costUsd: 0.21, summary: 'y' },
    { attempt: 3, status: 'pushed', sha: HEAD, costUsd: 0.32, summary: 'z' },
  ],
};
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'night-crew-gate-'));
after(() => rmSync(stateDir, { recursive: true, force: true }));
let stateFiles = 0;
const greenCi = { conclusion: 'success', failedJobs: [], logExcerpt: '', runIds: [555], headSha: HEAD };

function setup(sonarRoutes, { comments = [], diff, breaking, commits } = {}) {
  const stub = stubFetch({
    [`${FORK}/pulls?state=open&head=${encodeURIComponent('Aryan7098:night-shift/pr-994')}`]: { body: prList },
    [`${FORK}/pulls/13`]: { body: {} },
    '/graphql': { body: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } } },
    [`${FORK}/issues/13/labels`]: { body: [] },
    [`${FORK}/issues/13/comments?per_page=100`]: { body: comments },
    [`${FORK}/issues/13/comments`]: { status: 201, body: { id: 1 } },
    [PR_LIST]: analysedAt(HEAD),
    ...sonarRoutes,
  });
  const fakeGit = stubGit({ diff, breaking, commits });
  let t = 0;
  const waits = [];
  const logs = [];
  const options = {
    target,
    state,
    statePath: path.join(stateDir, `state-${++stateFiles}.json`),
    cloneDir: 'clone',
    gh: createGitHub({ token: 'gh-test', fetch: stub.fetch, logger: () => {} }),
    sonar: createSonar({ token: 'sonar-test', fetch: stub.fetch }),
    git: fakeGit.git,
    logger: (agent, message) => logs.push(`${agent} ${message}`),
    sleep: async (ms) => {
      waits.push(ms);
      t += ms;
    },
    now: () => t,
  };
  const posted = () => stub.calls.filter((c) => c.method === 'POST').map((c) => [c.key, JSON.parse(c.body)]);
  const comments_ = () => posted().filter(([key]) => key.endsWith('/comments')).map(([, body]) => body.body);
  const patched = () => stub.calls.filter((c) => c.method === 'PATCH').map((c) => [c.key, JSON.parse(c.body).body]);
  return { options, gitCalls: fakeGit.calls, calls: stub.calls, posted, patched, comments: comments_, waits, logs, elapsedMin: () => t / 60_000 };
}

describe('gate', () => {
  it('passes after SonarQube analyses the PR: ready, labelled, summary comment', async () => {
    const s = setup({ [QG]: [notFound, notFound, gateStatus('OK', [{ status: 'OK', metricKey: 'new_coverage' }])] });
    const result = await gate(job, greenCi, s.options);
    assert.deepEqual(result, { status: 'passed', reasons: [], issues: [], prUrl: prList[0].html_url, headSha: HEAD });
    assert.deepEqual(s.waits, [120_000, 120_000], 'polled every 2 minutes');
    const sonarCall = s.calls.find((c) => c.key === QG);
    assert.equal(sonarCall.headers.Authorization, 'Bearer sonar-test');
    const keys = s.posted().map(([key]) => key);
    assert.deepEqual(keys, ['/graphql', `${FORK}/issues/13/labels`, `${FORK}/issues/13/comments`]);
    assert.deepEqual(s.posted()[0][1].variables, { id: 'PR_kw13' });
    assert.deepEqual(s.posted()[1][1], { labels: [READY_LABEL] });
    const [comment] = s.comments();
    assert.match(comment, /^\*\*Night shift gate: ready for review\*\*/);
    assert.ok(
      comment.includes('**Before:**\n- Cache service responded with 400\n- flat mode: AssertError: expected buildFlatBarrel to be called twice\n'),
      comment,
    );
    assert.doesNotMatch(comment, /_a\.forEach/, 'a re-triage of the same commit replaces the earlier reading');
    assert.match(comment, /`f1f1f1f` Load chai with a dynamic import\./);
    assert.match(comment, /\*\*CI:\*\* all checks passed on `f1f1f1f` \(workflow runs 555\)/);
    assert.match(comment, /quality gate OK, 1 conditions met/);
    assert.match(comment, /\*\*Tirion cost:\*\* \$0\.77 over 3 attempts$/m);
    assert.deepEqual(s.patched(), [], 'the PR body already matches the branch');
    assert.match(comment, /<!-- night-shift-gate passed f1f1f1f1/);
  });

  it('a re-run edits its marker comment when the text changed, and leaves an identical one alone', async () => {
    const routes = { [QG]: gateStatus('OK'), [`${FORK}/issues/comments/9`]: { body: {} } };
    const stale = setup(routes, { comments: [{ id: 9, body: `**Before:** unknown\n\n<!-- night-shift-gate passed ${HEAD} -->` }] });
    assert.equal((await gate(job, greenCi, stale.options)).status, 'passed');
    assert.deepEqual(stale.comments(), [], 'no second comment');
    const edits = stale.calls.filter((c) => c.method === 'PATCH' && c.key === `${FORK}/issues/comments/9`);
    assert.equal(edits.length, 1);
    const body = JSON.parse(edits[0].body).body;
    assert.match(body, /\*\*Tirion cost:\*\* \$0\.77 over 3 attempts/);
    assert.ok(body.endsWith(`<!-- night-shift-gate passed ${HEAD} -->`));

    const same = setup(routes, { comments: [{ id: 9, body }] });
    await gate(job, greenCi, same.options);
    assert.ok(!same.calls.some((c) => c.key.includes('/issues/comments')), 'identical: nothing posted or edited');
  });

  it('an upgrade on a base that needs a human: still ready, but PR body and comment say it depends on the base PR', async () => {
    process.env.NIGHT_SHIFT_STATE_DIR = stateDir;
    try {
      await writeJsonAtomic(path.join(stateDir, 'base-passport-saml.json'), { pr: 1, needsHuman: 'drops Node 12, 14, 16, 17' });
      const s = setup({ [QG]: gateStatus('OK') });
      await writeJsonAtomic(s.options.statePath, { baseRef: 'night-shift/base' });
      const result = await gate(job, greenCi, { ...s.options, state: { ...state, baseRef: 'night-shift/base' } });
      assert.equal(result.status, 'passed', 'its own change passes, so it is marked ready');
      assert.ok(s.posted().some(([key]) => key === '/graphql'));

      const line = '**Depends on the base PR #1** (CI fixes, needs a human: drops Node 12, 14, 16, 17). Merge or rebase onto that first.';
      const [[, body]] = s.patched();
      assert.ok(body.startsWith(line), body);
      const [comment] = s.comments();
      assert.ok(comment.startsWith(`${line}\n\n**Night shift gate: ready for review**`), comment);
      assert.ok(!comment.includes('`#1`'), 'a same-fork PR number stays a link');
    } finally {
      delete process.env.NIGHT_SHIFT_STATE_DIR;
    }
  });

  it('withoutNeedsHuman strips the dependency line too, so a body can be rebuilt without it', () => {
    const line = dependsOnBaseLine(1, 'drops Node 12');
    const needs = '**Needs a human: drops Node 18.** x.';
    assert.equal(withoutNeedsHuman(`${line}\n\n${needs}\n\nNight-shift copy of x.`), 'Night-shift copy of x.');
    assert.equal(dependsOnBaseLine(null, 'drops Node 12').slice(0, 32), '**Depends on the base PR** (CI f');
  });

  it('an upgrade on a fixed base is measured against night-shift/base, not master', async () => {
    const s = setup({ [QG]: gateStatus('OK') }, { breaking: true });
    await writeJsonAtomic(s.options.statePath, { baseRef: 'night-shift/base' });
    await gate(job, greenCi, { ...s.options, state: { ...state, baseRef: 'night-shift/base' } });
    assert.ok(s.gitCalls.includes(`diff --name-only origin/night-shift/base ${HEAD}`), s.gitCalls.join(' | '));
    assert.ok(s.gitCalls.some((c) => c.startsWith('log --first-parent') && c.includes(`origin/night-shift/base..${HEAD}`)));
    assert.ok(!s.gitCalls.some((c) => c.includes('origin/master')), 'master is never the comparison');
  });

  it('a PR SonarQube never analyses is "waiting" after 30 min, never passed', async () => {
    const s = setup({ [QG]: notFound });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'waiting');
    assert.deepEqual(result.reasons, ['SonarQube has not analysed PR 13']);
    assert.equal(s.elapsedMin(), 30);
    assert.deepEqual(s.posted(), [], 'not marked ready, no comment');
  });

  it('a stale analysis (the commit before the fix) with OK never passes: waiting, and the gate is never read', async () => {
    const s = setup({ [PR_LIST]: analysedAt(TIP), [QG]: gateStatus('OK') });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'waiting');
    assert.deepEqual(result.reasons, ['SonarQube has not analysed the head of PR 13 (analysed e0e0e0e, head f1f1f1f)']);
    assert.ok(!s.calls.some((c) => c.key === QG), 'project_status is not asked for a stale analysis');
    assert.deepEqual(s.posted(), [], 'not marked ready, no comment');
    assert.ok(s.logs.some((l) => l.includes('analysed e0e0e0e, head f1f1f1f')), 'both short shas are logged');
  });

  it('a stale analysis with ERROR never fails the gate either; a missing PR entry is waiting too', async () => {
    const s = setup({ [PR_LIST]: analysedAt(TIP), [QG]: gateStatus('ERROR', [{ status: 'ERROR', metricKey: 'new_coverage' }]), [ISSUES]: { body: { issues: [] } } });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'waiting');
    assert.deepEqual(result.issues, []);
    assert.ok(!s.calls.some((c) => c.key === QG || c.key === ISSUES));
    assert.deepEqual(s.comments(), []);

    const missing = setup({ [PR_LIST]: analysedAt(null), [QG]: gateStatus('OK') });
    const none = await gate(job, greenCi, missing.options);
    assert.deepEqual([none.status, none.reasons], ['waiting', ['SonarQube has not analysed the head of PR 13 (analysed none, head f1f1f1f)']]);
  });

  it('once SonarQube has analysed the head sha, its gate result counts', async () => {
    const s = setup({ [PR_LIST]: [analysedAt(TIP), analysedAt(HEAD)], [QG]: gateStatus('OK') });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'passed');
    assert.deepEqual(s.waits, [120_000]);
    assert.equal(s.calls.filter((c) => c.key === QG).length, 1, 'the gate is read only for the head commit');
  });

  it("the workflow's gate polls every 30 s for at most 4 min; a re-check asks once and never sleeps", async () => {
    const s = setup({ [PR_LIST]: analysedAt(TIP) });
    const result = await gate(job, greenCi, { ...s.options, sonarPollMin: WORKFLOW_SONAR.pollMin, sonarTimeoutMin: WORKFLOW_SONAR.timeoutMin });
    assert.equal(result.status, 'waiting');
    assert.equal(s.elapsedMin(), 4);
    assert.ok(s.waits.length === 8 && s.waits.every((ms) => ms === 30_000), String(s.waits));

    const once = setup({ [PR_LIST]: analysedAt(TIP) });
    await gate(job, greenCi, { ...once.options, sonarTimeoutMin: 0 });
    assert.deepEqual(once.waits, []);
    assert.equal(once.calls.filter((c) => c.key === PR_LIST).length, 1);
  });

  // ---- a queued SonarQube analysis released by closing and reopening the crew's fork PR
  const PR13 = `${FORK}/pulls/13`;
  const OPEN_PRS = `${FORK}/pulls?state=open&head=${encodeURIComponent('Aryan7098:night-shift/pr-994')}`;
  const crewPr = { ...prList[0], state: 'open', head: { ref: 'night-shift/pr-994', sha: HEAD, repo: { full_name: target.fork } }, base: { repo: { full_name: target.fork } } };
  const workflowGate = { sonarPollMin: WORKFLOW_SONAR.pollMin, sonarTimeoutMin: WORKFLOW_SONAR.timeoutMin, sonarNudgeAfterMin: WORKFLOW_SONAR.nudgeAfterMin, sonarAfterNudgeMin: WORKFLOW_SONAR.afterNudgeMin };
  const stateChanges = (s) => s.calls.filter((c) => c.method === 'PATCH' && c.key === PR13 && 'state' in JSON.parse(c.body)).map((c) => JSON.parse(c.body));
  const stuck = Array.from({ length: 4 }, () => analysedAt(TIP));
  const nudgeLine = 'gate passport-saml#994: SonarQube has not analysed f1f1f1f after 90 s, closed and reopened PR 13 to trigger it';

  it('no analysis of the head after 90 s: closes and reopens the crew PR once, the analysis arrives and the gate passes', async () => {
    const s = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: [...stuck, analysedAt(HEAD)], [QG]: gateStatus('OK'), [PR13]: { body: {} } });
    const result = await gate(job, greenCi, { ...s.options, ...workflowGate });
    assert.equal(result.status, 'passed');
    assert.equal(result.headSha, HEAD, 'the result is for the head sha');
    assert.deepEqual(stateChanges(s), [{ state: 'closed' }, { state: 'open' }], 'only state changes: no draft, no body');
    assert.ok(s.logs.includes(nudgeLine), s.logs.join('\n'));
    assert.equal(s.elapsedMin(), 2, 'one more 30 s poll after the reopen');
    const saved = await readJson(s.options.statePath);
    assert.equal(saved.sonarTrigger.sha, HEAD);
    assert.ok(!('reopenPending' in saved), 'cleared after the reopen');
    assert.ok(!s.comments().some((c) => /closed|reopen/i.test(c)), 'no comment about it');
  });

  it('still not analysed after the reopen: waiting after 3 more minutes, never a result', async () => {
    const s = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: analysedAt(TIP), [QG]: gateStatus('OK'), [PR13]: { body: {} } });
    const result = await gate(job, greenCi, { ...s.options, ...workflowGate });
    assert.equal(result.status, 'waiting');
    assert.equal(s.elapsedMin(), 4.5, '90 s, then 3 min');
    assert.ok(!s.calls.some((c) => c.key === QG));
    assert.equal(stateChanges(s).length, 2);
  });

  it('only once per head sha, also after a restart (the trigger is saved in the job state)', async () => {
    const routes = { [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: analysedAt(TIP), [PR13]: { body: {} } };
    const first = setup(routes);
    await gate(job, greenCi, { ...first.options, ...workflowGate });
    const again = setup(routes);
    const result = await gate(job, greenCi, { ...again.options, ...workflowGate, statePath: first.options.statePath });
    assert.equal(result.status, 'waiting');
    assert.deepEqual(stateChanges(again), [], 'not closed a second time');
    assert.equal(again.elapsedMin(), 4);
  });

  it('a kill between close and reopen: the next gate reopens the PR before anything else', async () => {
    const s = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR13]: [{ body: { ...crewPr, state: 'closed' } }, { body: {} }], [QG]: gateStatus('OK') });
    await writeJsonAtomic(s.options.statePath, { reopenPending: { pr: 13, sha: HEAD }, sonarTrigger: { sha: HEAD, pr: 13 } });
    const result = await gate(job, greenCi, { ...s.options, ...workflowGate });
    assert.equal(result.status, 'passed');
    assert.deepEqual(stateChanges(s), [{ state: 'open' }]);
    assert.ok(s.calls.findIndex((c) => c.key === PR13) < s.calls.findIndex((c) => c.key === OPEN_PRS), 'reopened before looking for open PRs');
    assert.ok(!('reopenPending' in (await readJson(s.options.statePath))));
    assert.ok(s.logs.includes('gate passport-saml#994: reopened PR 13, left closed after closing it to trigger SonarQube'), s.logs.join('\n'));
  });

  it('a failed reopen is retried at once, and after three failures by the next gate', async () => {
    const once = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: [...stuck, analysedAt(HEAD)], [QG]: gateStatus('OK'), [PR13]: [{ body: {} }, { status: 422, body: { message: 'boom' } }, { body: {} }] });
    assert.equal((await gate(job, greenCi, { ...once.options, ...workflowGate })).status, 'passed');
    assert.deepEqual(stateChanges(once), [{ state: 'closed' }, { state: 'open' }, { state: 'open' }]);

    const fail = { status: 422, body: { message: 'boom' } };
    const broken = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: analysedAt(TIP), [PR13]: [{ body: {} }, fail, fail, fail] });
    assert.equal((await gate(job, greenCi, { ...broken.options, ...workflowGate })).status, 'waiting');
    assert.deepEqual((await readJson(broken.options.statePath)).reopenPending, { pr: 13, sha: HEAD, at: (await readJson(broken.options.statePath)).reopenPending.at });

    const next = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR13]: [{ body: { ...crewPr, state: 'closed' } }, { body: {} }], [QG]: gateStatus('OK') });
    assert.equal((await gate(job, greenCi, { ...next.options, ...workflowGate, statePath: broken.options.statePath })).status, 'passed');
    assert.deepEqual(stateChanges(next), [{ state: 'open' }]);
  });

  it('the close threw but the PR was closed anyway: reopened at once, the flag cleared, no second close', async () => {
    const lost = { status: 502, body: { message: 'Bad Gateway' } };
    const s = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: analysedAt(TIP), [PR13]: [lost, { body: { ...crewPr, state: 'closed' } }, { body: {} }] });
    const result = await gate(job, greenCi, { ...s.options, ...workflowGate });
    assert.equal(result.status, 'waiting');
    assert.deepEqual(stateChanges(s), [{ state: 'closed' }, { state: 'open' }]);
    const saved = await readJson(s.options.statePath);
    assert.ok(!('reopenPending' in saved), 'cleared only after the reopen');
    assert.equal(saved.sonarTrigger.sha, HEAD, 'counts as the one trigger for this sha');
    assert.ok(s.logs.some((l) => l.includes('closing PR 13 to trigger SonarQube failed')), s.logs.join('\n'));
    assert.ok(s.logs.includes('gate passport-saml#994: reopened PR 13, left closed after closing it to trigger SonarQube'));
    assert.equal(s.elapsedMin(), 4, 'no extra polling: the trigger did not happen');
  });

  it('the close threw and the PR is still open: nothing reopened, the flag cleared; if the check fails too, the flag stays', async () => {
    const lost = { status: 502, body: { message: 'Bad Gateway' } };
    const s = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: analysedAt(TIP), [PR13]: [lost, { body: crewPr }] });
    assert.equal((await gate(job, greenCi, { ...s.options, ...workflowGate })).status, 'waiting');
    assert.deepEqual(stateChanges(s), [{ state: 'closed' }]);
    assert.ok(!('reopenPending' in (await readJson(s.options.statePath))));

    const down = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: analysedAt(TIP), [PR13]: [lost, lost] });
    assert.equal((await gate(job, greenCi, { ...down.options, ...workflowGate })).status, 'waiting');
    assert.equal((await readJson(down.options.statePath)).reopenPending.pr, 13, 'kept for the next start or re-check');
  });

  it('an upstream PR or a PR not on a night-shift/ branch is never closed', async () => {
    const notOurs = [
      { ...crewPr, base: { repo: { full_name: target.upstream } } },
      { ...crewPr, head: { ...crewPr.head, ref: 'main' } },
    ];
    for (const pr of notOurs) {
      assert.equal(isCrewPr(pr, target), false);
      const s = setup({ [OPEN_PRS]: { body: [pr] }, [PR_LIST]: analysedAt(TIP), [PR13]: { body: {} } });
      assert.equal((await gate(job, greenCi, { ...s.options, ...workflowGate })).status, 'waiting');
      assert.deepEqual(stateChanges(s), []);
      assert.ok(s.logs.some((l) => l.includes("is not the crew's open fork PR")), s.logs.join('\n'));
    }
    assert.equal(isCrewPr(crewPr, target), true);
  });

  it('a PR whose head is already analysed (at once, or within 90 s) is never closed', async () => {
    for (const list of [analysedAt(HEAD), [analysedAt(TIP), analysedAt(TIP), analysedAt(HEAD)]]) {
      const s = setup({ [OPEN_PRS]: { body: [crewPr] }, [PR_LIST]: list, [QG]: gateStatus('OK'), [PR13]: { body: {} } });
      assert.equal((await gate(job, greenCi, { ...s.options, ...workflowGate })).status, 'passed');
      assert.deepEqual(stateChanges(s), []);
    }
  });

  it('a failed quality gate returns the issues and comments them (no cross-references)', async () => {
    const s = setup({
      [QG]: gateStatus('ERROR', [
        { status: 'ERROR', metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', actualValue: '52.1' },
        { status: 'OK', metricKey: 'new_bugs' },
      ]),
      [ISSUES]: {
        body: {
          issues: [
            { rule: 'typescript:S1128', severity: 'MINOR', type: 'CODE_SMELL', message: 'Remove this unused import of "chai".', component: 'Aryan7098_passport-saml:src/index.ts', line: 3 },
            { rule: 'typescript:S1135', severity: 'INFO', type: 'CODE_SMELL', message: 'Complete the task in #12.', component: 'Aryan7098_passport-saml:test/a.spec.ts', line: 9 },
          ],
        },
      },
    });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'gate-failed');
    assert.deepEqual(result.reasons, ['new_coverage is 52.1, the gate wants at least 80', '2 unresolved SonarQube issues']);
    assert.deepEqual(result.issues[0], { rule: 'typescript:S1128', severity: 'MINOR', type: 'CODE_SMELL', message: 'Remove this unused import of "chai".', file: 'src/index.ts', line: 3 });
    assert.ok(!s.posted().some(([key]) => key === '/graphql' || key.endsWith('/labels')));
    const [comment] = s.comments();
    assert.match(comment, /quality gate failed/);
    assert.match(comment, /- src\/index\.ts:3 Remove this unused import of "chai"\. \(typescript:S1128\)/);
    assert.ok(comment.includes('Complete the task in `#12`.'), 'bare #N goes through noCrossRefs');
  });

  it('needsHuman: everything passes, but it stays a draft with the reason', async () => {
    // needsHuman comes from the branch vs the default branch, not from what state said.
    const s = setup({ [QG]: gateStatus('OK') }, { breaking: true });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'needs-human');
    assert.deepEqual(result.reasons, ['drops Node 12, 14, 16, 17: CI matrix no longer tests Node 12, 14, 16, 17']);
    assert.deepEqual(s.posted().map(([key]) => key), [`${FORK}/issues/13/comments`], 'no ready, no label');
    const [comment] = s.comments();
    assert.match(comment, /^\*\*Night shift gate: needs a human, this change drops Node 12, 14, 16, 17\.\*\* CI matrix no longer tests/);
    assert.match(comment, /\*\*What Tirion changed:\*\*/);
    const [[key, body]] = s.patched();
    assert.equal(key, `${FORK}/pulls/13`);
    assert.match(body, /^\*\*Needs a human: drops Node 12, 14, 16, 17\.\*\*/, 'the PR body gets the line too');
  });

  it('refreshes the base PR body from the fix commits, even when CI is red', async () => {
    const baseRoutes = {
      [`${FORK}/pulls?state=open&head=${encodeURIComponent('Aryan7098:night-shift/base')}`]: {
        body: [{ ...prList[0], number: 1, body: 'An empty commit on top of `master`, so this fork\'s CI shows whether the base is healthy.' }],
      },
      [`${FORK}/pulls/1`]: { body: {} },
      [`${FORK}/issues/1/comments?per_page=100`]: { body: [] },
      [`${FORK}/issues/1/comments`]: { status: 201, body: { id: 2 } },
    };
    const s = setup(baseRoutes);
    const baseJob = { id: 'passport-saml#base', repo: 'passport-saml', base: true };
    const result = await gate(baseJob, { conclusion: 'failure', logExcerpt: '##[error]x', headSha: HEAD }, s.options);
    assert.equal(result.status, 'ci-failed');
    assert.deepEqual(s.patched(), [[`${FORK}/pulls/1`, baseFixBody('master', [{ sha: HEAD, summary: 'Load chai with a dynamic import.' }])]]);
    assert.doesNotMatch(s.patched()[0][1], /An empty commit/);
  });

  it('baseDependency: only for an upgrade on night-shift/base whose base needs a human', async () => {
    process.env.NIGHT_SHIFT_STATE_DIR = stateDir;
    try {
      await writeJsonAtomic(path.join(stateDir, 'base-passport-saml.json'), { pr: 1, needsHuman: 'drops Node 12' });
      assert.match(await baseDependency(target, job, { baseRef: 'night-shift/base' }), /^\*\*Depends on the base PR #1\*\*/);
      assert.equal(await baseDependency(target, job, { baseRef: 'master' }), '');
      assert.equal(await baseDependency(target, { ...job, base: true }, { baseRef: 'night-shift/base' }), '');
      await writeJsonAtomic(path.join(stateDir, 'base-passport-saml.json'), { pr: 1 });
      assert.equal(await baseDependency(target, job, { baseRef: 'night-shift/base' }), '', 'cleared once the base no longer needs a human');
    } finally {
      delete process.env.NIGHT_SHIFT_STATE_DIR;
    }
  });

  it('beforeKeyLines and costLine', () => {
    assert.deepEqual(beforeKeyLines(state.history), ['Cache service responded with 400', 'flat mode: AssertError: expected buildFlatBarrel to be called twice']);
    assert.deepEqual(beforeKeyLines([]), []);
    assert.equal(costLine(state.attempts), '$0.77 over 3 attempts');
    assert.equal(costLine([{ costUsd: 0.5 }, { costUsd: null }]), '$0.50 over 2 attempts (partly unknown)');
    assert.equal(costLine([{ costUsd: null }]), 'unknown over 1 attempt');
    assert.equal(costLine([]), 'none (no Tirion attempts recorded)');
  });

  it('a diff-policy rejection comments the reasons and never asks SonarQube', async () => {
    const s = setup({}, { diff: fileDiff('test/a.spec.ts', { removed: ["it('a', f);"], added: ["it.only('a', f);"] }) });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'policy-rejected');
    assert.deepEqual(result.reasons, ['adds 1 .skip/.only/xit/xdescribe call', 'leaves 1 fewer it(/test( call than before']);
    assert.ok(!s.calls.some((c) => c.key.startsWith('/api/')));
    assert.match(s.comments()[0], /the change breaks the diff policy[\s\S]*- adds 1 \.skip/);
  });

  // `git log --format=%x1e%H%x1f%B%x1f --name-only` for the Fixer's commits.
  const commitLog = (...commits) => commits.map(({ sha, message, files }) => `\x1e${sha}\x1f${message}\n\x1f\n\n${files.join('\n')}\n`).join('');
  const FIX_COMMIT = { sha: 'a'.repeat(40), message: 'fix: make chai 6.3.0 work (night-shift attempt 1)\n\nUse left-pad.\n\nNight-Shift-Job: passport-saml#994', files: ['package.json', 'src/index.ts'] };
  const NPM_COMMIT = {
    sha: HEAD,
    message: 'chore: update package-lock.json (night-shift attempt 1)\n\nRegenerated with npm.\n\nNight-Shift-Job: passport-saml#994\nNight-Shift-Lockfile: npm',
    files: ['package-lock.json'],
  };
  // A big lockfile diff: 600 lines, more than MAX_DIFF_LINES on its own.
  const LOCK_DIFF = diffOf(GOOD_DIFF, fileDiff('package-lock.json', { added: Array.from({ length: 600 }, (_, i) => `"x${i}": 1,`) }));

  it('accepts a lockfile change from the npm commit, and its lines do not count toward the max diff size', async () => {
    const s = setup({ [QG]: gateStatus('OK') }, { diff: LOCK_DIFF, commits: commitLog(NPM_COMMIT, FIX_COMMIT) });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'passed', result.reasons.join('; '));
    assert.ok(s.gitCalls.some((c) => c.startsWith('log --no-merges') && c.endsWith(`${TIP}..${HEAD}`)), s.gitCalls.join('\n'));
  });

  it('rejects a hand-edited lockfile: no trailer, or the npm trailer on a commit that touches more than the lockfile', async () => {
    const hand = { ...FIX_COMMIT, files: ['package.json', 'package-lock.json', 'src/index.ts'] };
    const s = setup({ [QG]: gateStatus('OK') }, { diff: LOCK_DIFF, commits: commitLog(hand) });
    const result = await gate(job, greenCi, s.options);
    assert.equal(result.status, 'policy-rejected');
    assert.deepEqual(result.reasons, ['edits package-lock.json by hand: lockfile changes must come from the package manager', 'changes 602 lines (max 400): a migration a human should own']);
    assert.ok(!s.calls.some((c) => c.key.startsWith('/api/')));

    const mixed = { ...NPM_COMMIT, files: ['package-lock.json', 'src/index.ts'] };
    const t = setup({ [QG]: gateStatus('OK') }, { diff: LOCK_DIFF, commits: commitLog(mixed) });
    const again = await gate(job, greenCi, t.options);
    assert.equal(again.status, 'policy-rejected');
    assert.match(again.reasons[0], /^edits package-lock\.json by hand/);
  });

  it('npmLockfiles: only npm commits of this job that touch only the lockfile, never one a hand edit also touched', () => {
    const tag = 'Night-Shift-Job: passport-saml#994';
    const parsed = parseCommitFiles(commitLog(NPM_COMMIT, FIX_COMMIT));
    assert.deepEqual(parsed.map((c) => [c.sha, c.files]), [
      [HEAD, ['package-lock.json']],
      ['a'.repeat(40), ['package.json', 'src/index.ts']],
    ]);
    assert.deepEqual(npmLockfiles(parsed, tag), ['package-lock.json']);
    assert.deepEqual(npmLockfiles(parsed, 'Night-Shift-Job: barrelsby#727'), [], "another job's trailer does not count");
    const noTrailer = { ...NPM_COMMIT, message: NPM_COMMIT.message.replace('Night-Shift-Lockfile: npm', '') };
    assert.deepEqual(npmLockfiles([noTrailer], tag), []);
    const handAfter = { sha: 'b'.repeat(40), message: 'fix: tweak (night-shift attempt 2)\n\nNight-Shift-Job: passport-saml#994', files: ['package-lock.json'] };
    assert.deepEqual(npmLockfiles([handAfter, ...parsed], tag), [], 'a later hand edit of the same lockfile');
    assert.deepEqual(checkDiffPolicy({ diff: LOCK_DIFF, npmLockfiles: ['package-lock.json'] }).changedLines, 2);
  });

  it('the summary comment says whether a second Tirion session reviewed the change', async () => {
    const s = setup({ [QG]: gateStatus('OK') });
    s.options.state = { ...state, review: { sha: HEAD, status: 'approved', reasons: [], summary: 'Fixes the import; see node-saml/passport-saml#12.' } };
    await gate(job, greenCi, s.options);
    const [comment] = s.comments();
    assert.match(comment, /^Reviewed by a second Tirion session: approved, Fixes the import; see `node-saml\/passport-saml#12`\.$/m, comment);

    const t = setup({ [QG]: gateStatus('OK') });
    t.options.state = { ...state, review: { sha: HEAD, status: 'skipped', reasons: ['Tirion ran out of time'], summary: '' } };
    await gate(job, greenCi, t.options);
    assert.match(t.comments()[0], /^Not reviewed: Tirion ran out of time$/m);
  });

  it('reviewLine: none when Tirion changed nothing; a stale review does not count', () => {
    const fixes = [{ sha: HEAD, summary: 'x' }];
    assert.equal(reviewLine({ state: {}, fixes: [], head: HEAD }), null);
    assert.equal(reviewLine({ state: { review: { sha: TIP, status: 'approved', summary: 'old' } }, fixes, head: HEAD }), 'Not reviewed: no review was saved for `f1f1f1f`');
    assert.match(reviewLine({ state: {}, fixes, head: HEAD, base: true }), /^Not reviewed: the base check/);
  });

  it('red CI is ci-failed with its key line', async () => {
    const s = setup({});
    const red = { conclusion: 'failure', logExcerpt: '    AssertionError: expected 1 to equal 2\n##[error]Process completed with exit code 1.', runIds: [556], headSha: HEAD };
    const result = await gate(job, red, s.options);
    assert.equal(result.status, 'ci-failed');
    assert.deepEqual(result.reasons, ['CI failure on `f1f1f1f`: AssertionError: expected 1 to equal 2']);
    assert.ok(!s.calls.some((c) => c.key.startsWith('/api/')));
    const stale = await gate(job, { ...greenCi, headSha: TIP }, setup({}).options);
    assert.equal(stale.status, 'ci-failed', 'a CI result for an older head does not count');
  });
});

describe('gatekeeper CLI', () => {
  it('prints usage without arguments', () => {
    assert.throws(
      () => execFileSync(process.execPath, ['src/agents/gatekeeper.mjs'], { cwd: root, stdio: 'pipe' }),
      (err) => err.status === 1 && /usage: node src\/agents\/gatekeeper\.mjs/.test(String(err.stderr)),
    );
  });
});
