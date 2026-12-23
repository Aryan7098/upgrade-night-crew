import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';

import {
  ciMinutesFrom,
  computeFacts,
  loadLogEvents,
  loadStateFiles,
  isReportOpening,
  nightDiary,
  numbersMatch,
  renderHtml,
  renderTemplate,
  report,
  visibleLines,
} from '../src/agents/reporter.mjs';
import { renderDiscordReport } from '../src/crew.mjs';
import { openMemory, rememberFix, rememberLesson } from '../src/memory.mjs';

const NIGHT = '2026-12-21';
const DATE = '2026-12-22';
const REPOS = ['barrelsby', 'passport-saml', 'leasot'];

const ledger = [
  { id: 'barrelsby#base@2026-12-21', status: 'needs-human', reason: 'drops Node 12, 14, 16, 17', prUrl: 'https://github.com/Aryan7098/barrelsby/pull/1', night: NIGHT, at: '2026-12-21T16:35:00.000Z' },
  { id: 'passport-saml#base@2026-12-21', status: 'healthy', reason: 'the base CI passes as it is', night: NIGHT, at: '2026-12-21T16:36:00.000Z' },
  { id: 'leasot#base@2026-12-21', status: 'healthy', reason: 'the base CI passes as it is', night: NIGHT, at: '2026-12-21T16:37:00.000Z' },
  { id: 'barrelsby#732@d3e1782', status: 'passed', reason: '', prUrl: 'https://github.com/Aryan7098/barrelsby/pull/2', night: NIGHT, at: '2026-12-21T17:10:00.000Z' },
  { id: 'barrelsby#733@aaaaaaa', status: 'passed', reason: '', prUrl: 'https://github.com/Aryan7098/barrelsby/pull/5', night: NIGHT, at: '2026-12-21T17:20:00.000Z' },
  { id: 'passport-saml#994@b40e467', status: 'passed', reason: '', prUrl: 'https://github.com/Aryan7098/passport-saml/pull/2', night: NIGHT, at: '2026-12-21T17:30:00.000Z' },
  { id: 'leasot#11@ccccccc', status: 'gave-up', reason: 'typedoc peer range blocks typescript 7\nno compatible release', night: NIGHT, at: '2026-12-21T18:00:00.000Z' },
  { id: 'leasot#12@ddddddd', status: 'waiting', reason: 'SonarQube quality gate is still pending', night: NIGHT, at: '2026-12-22T01:20:00.000Z' },
];

const states = {
  'barrelsby#732': { attempts: [{ attempt: 1, status: 'pushed', sha: 's1', costUsd: 0.42, summary: 'esm import' }] },
  'barrelsby#733': { attempts: [] },
  'passport-saml#994': {
    attempts: [
      { attempt: 1, status: 'pushed', sha: 's2', costUsd: 0.4, summary: 'one' },
      { attempt: 2, status: 'pushed', sha: 's3', costUsd: 0.25, summary: 'two' },
    ],
  },
  'leasot#11': {
    attempts: [
      { attempt: 1, status: 'pushed', sha: 's4', costUsd: 0.2, summary: 'x' },
      { attempt: 2, status: 'gave-up', sha: null, costUsd: 0.15, summary: 'y' },
      { attempt: 3, status: 'gave-up', sha: null, costUsd: 0.1, summary: 'z' },
    ],
  },
  'leasot#12': { attempts: [{ attempt: 1, status: 'pushed', sha: 's5', costUsd: 0.18, summary: 'pending' }] },
  'barrelsby#base': { attempts: [{ attempt: 1, status: 'pushed', sha: 's0', costUsd: 0, summary: 'ci' }] },
  'leasot#base': { attempts: [] },
};

const logEvents = [
  { ts: '2026-12-21T16:30:00.000Z', agent: 'night', message: 'night shift starting' },
  { ts: '2026-12-21T16:31:00.000Z', agent: 'scout', message: 'barrelsby#732 brace-expansion 1.1.11 → 1.1.21, red since 2026-10-02' },
  { ts: '2026-12-21T16:31:01.000Z', agent: 'scout', message: 'barrelsby#733 another package 1.0.0 → 2.0.0, red since 2026-10-03' },
  { ts: '2026-12-21T16:31:02.000Z', agent: 'scout', message: 'barrelsby#741 skipped: grouped PR' },
  { ts: '2026-12-21T16:31:05.000Z', agent: 'scout', message: 'passport-saml#994 chai 4.5.0 → 6.3.0, red since 2026-09-27' },
  { ts: '2026-12-21T16:31:06.000Z', agent: 'scout', message: 'leasot#11 typescript 6.0.0 → 7.0.0, red since 2026-11-01' },
  { ts: '2026-12-21T16:31:07.000Z', agent: 'scout', message: 'leasot#12 eslint 9.0.0 → 10.0.0, red since 2026-11-02' },
  { ts: '2026-12-21T16:40:00.000Z', agent: 'ci', message: 'Aryan7098/barrelsby@abc1234: watching runs 1' },
  { ts: '2026-12-21T16:43:00.000Z', agent: 'ci', message: 'Aryan7098/barrelsby@abc1234: all 4 jobs passed' },
  { ts: '2026-12-21T16:44:00.000Z', agent: 'ci', message: 'Aryan7098/passport-saml@d23c00f: watching runs 2' },
  { ts: '2026-12-21T16:46:00.000Z', agent: 'ci', message: 'Aryan7098/passport-saml@d23c00f: 1 of 10 jobs failed (test (ubuntu-latest, 18))' },
  { ts: '2026-12-21T16:47:00.000Z', agent: 'ci', message: 'Aryan7098/barrelsby: re-running the failed jobs of run 1' },
  { ts: '2026-12-21T16:50:00.000Z', agent: 'ci', message: 'Aryan7098/leasot@eeeeeee: watching runs 3' },
  { ts: '2026-12-21T17:00:00.000Z', agent: 'fixer', message: 'barrelsby#732 attempt 1: handing the upgrade to Tirion' },
  { ts: '2026-12-21T17:01:00.000Z', agent: 'fixer', message: 'passport-saml#994 attempt 1: handing the upgrade to Tirion' },
  { ts: '2026-12-21T17:02:00.000Z', agent: 'fixer', message: 'leasot#11 attempt 1: handing the upgrade to Tirion' },
  { ts: '2026-12-21T17:40:00.000Z', agent: 'gate', message: 'barrelsby#733: policy-rejected: deletes test file test/index.js' },
  { ts: '2026-12-21T17:50:00.000Z', agent: 'gate', message: 'leasot#11: SonarQube quality gate failed: 2 unresolved SonarQube issues' },
  { ts: '2026-12-21T18:00:00.000Z', agent: 'night', message: 'process stopped (SIGINT) while waiting on CI' },
  { ts: '2026-12-21T18:05:00.000Z', agent: 'night', message: 'picked up again from step gate on leasot#12: waiting for SonarQube' },
  { ts: '2026-12-22T01:35:00.000Z', agent: 'night', message: 'shift ended' },
];

const learned = {
  fixes: [{ repo: 'barrelsby', package: 'yargs', from: '17.7.2', to: '18.0.0', summary: 'switched to an ESM import in src/index.js' }],
  lessons: [{ repo: 'leasot', pr: 12, content: 'Keep the typedoc peer range; do not force TypeScript 7.' }],
};

describe('morning report facts', () => {
  it('computes every number from the ledger, log and job state files', () => {
    const facts = computeFacts({ night: NIGHT, date: DATE, ledger, logEvents, states, learned, repoNames: REPOS, endedAt: '2026-12-22T01:35:00.000Z' });

    assert.equal(facts.repoCount, 3);
    assert.equal(facts.redPrsTotal, 5);
    const byName = Object.fromEntries(facts.repos.map((r) => [r.name, r]));
    assert.deepEqual(byName.barrelsby.redPrs, [732, 733]);
    assert.equal(byName.barrelsby.baseFix, true);
    assert.equal(byName.barrelsby.baseNeedsHuman, 'drops Node 12, 14, 16, 17');
    assert.equal(byName.barrelsby.greenAlone, 1);
    assert.equal(byName.barrelsby.fixedByTirion, 1);
    assert.equal(byName.barrelsby.passed, 2);
    assert.deepEqual(byName['passport-saml'].redPrs, [994]);
    assert.equal(byName['passport-saml'].baseHealthy, true);
    assert.equal(byName['passport-saml'].baseFix, false);
    assert.equal(byName['passport-saml'].fixedByTirion, 1);
    assert.equal(byName['passport-saml'].greenAlone, 0);
    assert.deepEqual(byName.leasot.redPrs, [11, 12]);
    assert.equal(byName.leasot.gaveUp, 1);
    assert.equal(byName.leasot.waiting, 1);
    assert.equal(byName.leasot.needsHuman, 0);

    assert.equal(facts.baseFixes, 1);
    assert.equal(facts.greenFromBaseAlone, 1);
    assert.equal(facts.proven, 3, 'three PRs passed the gate');
    assert.equal(facts.fixedByTirion, 2, 'two passed PRs carry a Tirion commit');
    assert.equal(facts.baseFixedByTirion, 1);
    assert.deepEqual(facts.handedToTirion, { upgrades: 3, base: 0 });
    assert.equal(facts.sonarSentBack, 1);
    assert.equal(facts.policyRejected, 1);
    assert.equal(facts.stops.length, 1);
    assert.equal(facts.resumes.length, 1);
    assert.match(facts.resumes[0], /picked up again from step gate on leasot#12/);

    assert.equal(facts.tirionCostKnown, true);
    assert.equal(facts.tirionCostUsd, 1.7);
    assert.equal(facts.tirionCostText, '$1.70');
    assert.equal(facts.ciMinutes, 5);
    assert.equal(facts.shift.minutes, 545);
    assert.equal(facts.shift.text, '9h 05m');

    assert.deepEqual(facts.gaveUp, [
      { id: 'leasot#11@ccccccc', prUrl: null, reason: 'typedoc peer range blocks typescript 7 no compatible release', attempts: 3 },
    ]);
    assert.equal(facts.needsHuman.length, 1);
    assert.equal(facts.needsHuman[0].id, 'barrelsby#base@2026-12-21');
    assert.equal(facts.waiting.length, 1);
    assert.deepEqual(facts.ready.map((r) => r.id).sort(), ['barrelsby#732@d3e1782', 'barrelsby#733@aaaaaaa', 'passport-saml#994@b40e467']);
    assert.equal(facts.whatWentWrong.length, 1);
    assert.equal(facts.whatWentWrong[0], 'leasot #11: gave up after 3 Tirion attempts — typedoc peer range blocks typescript 7 no compatible release');
    assert.equal(facts.learned.fixes.length, 1);
    assert.equal(facts.learned.lessons.length, 1);

    const text = renderTemplate(facts);
    assert.match(text, /^\S+ \*\*(?:Good (?:morning|afternoon|evening)|Hello)! The night crew is clocking out\.\*\*\nWe took on 5 broken upgrades in 9h 05m \(\d\d:\d\d → \d\d:\d\d\)\./);
    assert.match(text, /- Shift \d\d:\d\d → \d\d:\d\d \(9h 05m\), 3 repos, 5 red Dependabot PRs\./);
    assert.match(text, /3 code breaks handed to Tirion: 2 fixed and proven on CI \+ SonarQube gate · 1 gave up \(see below\)/);
    assert.match(text, /1 base fix \(1 by Tirion\); 1 PR went green from the base fix alone\./);
    assert.match(text, /SonarQube sent 1 fix back; the Gatekeeper rejected 1 change by diff policy\./);
    assert.match(text, /1 stop and 1 restart \(no finished work repeated\):/);
    assert.match(text, /Tirion spend: \$1\.70 · CI minutes waited: 5 · shift length: 9h 05m/);
    assert.match(text, /^1\. \*\*barrelsby base\*\*: base CI repaired by Tirion; draft, needs a human: drops Node 12, 14, 16, 17\. \[PR 1\]\(https:\/\/github\.com\/Aryan7098\/barrelsby\/pull\/1\)$/m);
    assert.match(text, /^2\. \*\*barrelsby #732\*\* brace-expansion 1\.1\.11 → 1\.1\.21: fixed by Tirion in 1 attempt\. \[PR 2\]\(https:\/\/github\.com\/Aryan7098\/barrelsby\/pull\/2\)$/m);
    assert.match(text, /\*\*leasot #12\*\* eslint 9\.0\.0 → 10\.0\.0: waiting on SonarQube\./);
    assert.match(text, /<summary>What we learned<\/summary>\n\n- Fix hint: yargs 17\.7\.2 → 18\.0\.0 in barrelsby — switched to an ESM import in src\/index\.js\n- Lesson for leasot \(PR #12\): Keep the typedoc peer range/);
  });

  it('counts only entries of the night, takes the latest ledger entry per job, and handles no Tirion cost', () => {
    const older = [
      ...ledger.slice(0, 6),
      { id: 'leasot#11@ccccccc', status: 'waiting', reason: 'first try', night: NIGHT, at: '2026-12-21T17:55:00.000Z' },
      ...ledger.slice(6),
      { id: 'barrelsby#999@fffffff', status: 'passed', reason: '', night: '2026-12-20', at: '2026-12-20T17:00:00.000Z' },
    ];
    const facts = computeFacts({ night: NIGHT, date: DATE, ledger: older, logEvents, states: { 'leasot#12': { attempts: [] } }, repoNames: REPOS });
    const leasot = facts.repos.find((r) => r.name === 'leasot');
    assert.equal(leasot.gaveUp, 1, 'latest entry wins over the earlier waiting entry');
    assert.equal(leasot.waiting, 1, 'only leasot#12 is waiting');
    assert.equal(leasot.total, 2);
    assert.ok(!facts.ready.some((r) => r.id.includes('#999')));
    assert.equal(facts.tirionCostKnown, false);
    assert.equal(facts.tirionCostText, 'unknown');
    assert.equal(facts.shift.minutes, 545, 'last log line to first log line when no endedAt');
  });

  it('lists stops and restarts in time order even when the resume line came first in the log', () => {
    const events = [
      { ts: '2026-12-21T18:05:00.000Z', agent: 'night', message: 'picked up again from step 2 of 6 (barrelsby#732@abc): wait_ci' },
      { ts: '2026-12-21T17:00:00.000Z', agent: 'night', message: 'night shift starting' },
      { ts: '2026-12-21T18:00:00.000Z', agent: 'night', message: 'process stopped (SIGINT) while waiting on CI' },
    ];
    const facts = computeFacts({ night: NIGHT, date: DATE, ledger: [], logEvents: events, states: {}, repoNames: [] });
    assert.equal(facts.stops.length, 1);
    assert.equal(facts.resumes.length, 1);
    assert.ok(facts.timeline[0].includes('process stopped'));
    assert.ok(facts.timeline[1].includes('picked up again'));
    const details = renderTemplate(facts).split('Costs and numbers per repo')[1];
    assert.ok(details.indexOf('process stopped') < details.indexOf('picked up again'));
  });

  it('pairs CI wait intervals and ignores unclosed or label-less lines', () => {
    assert.equal(ciMinutesFrom(logEvents), 5);
    assert.equal(
      ciMinutesFrom([
        { ts: '2026-12-21T16:00:00.000Z', agent: 'ci', message: 'repo@abc1234: watching runs 1' },
        { ts: '2026-12-21T16:00:30.000Z', agent: 'ci', message: 'repo@abc1234: all 2 jobs passed' },
        { ts: '2026-12-21T16:01:00.000Z', agent: 'ci', message: 'not a ci watcher line' },
      ]),
      1,
    );
  });

  it('learnedOn only includes records from the night\'s dates', () => {
    const fix = { repo: 'leasot', package: 'typescript', from: '6.0.0', to: '7.0.0', summary: 'old' };
    const facts = computeFacts({ night: NIGHT, date: DATE, ledger, logEvents, states, learned: { fixes: [{ ...fix, from: null }], lessons: [] }, repoNames: REPOS });
    assert.equal(facts.learned.fixes[0].package, 'typescript');
    assert.equal(facts.learned.fixes[0].from, null);
  });
});

// ---------------------------------------------------------------------------
// A small copy of the 22 December night (local times).

const N22 = '2026-12-22';
const at22 = (hhmm, day = N22) => `${day}T${hhmm}:00`;
const AWE = 'https://github.com/Aryan7098/awesome-typescript-examples/pull';
const ledger22 = [
  { id: 'client_js#base@2026-12-22', status: 'gave-up', reason: 'I made no changes.', night: N22, at: at22('22:50') },
  { id: 'pino-caller#base@2026-12-22', status: 'no-ci', reason: 'no CI ran: enable Actions on the fork', night: N22, at: at22('22:56') },
  { id: 'mercurius-federation#base@2026-12-22', status: 'gave-up', reason: 'still failing after 3 Tirion attempts:', night: N22, at: at22('23:52') },
  { id: 'awesome-typescript-examples#base@2026-12-22', status: 'passed', reason: '', prUrl: `${AWE}/2`, night: N22, at: at22('23:54') },
  { id: 'awesome-typescript-examples#19@39db280', status: 'passed', reason: '', prUrl: `${AWE}/3`, night: N22, at: at22('00:25', '2026-12-23') },
  { id: 'pino-caller#204@90e0201', status: 'gave-up', reason: 'still failing after 3 Tirion attempts:', night: N22, at: at22('01:18', '2026-12-23') },
  { id: 'pino-caller#200@2abe5db', status: 'gave-up', reason: 'I made no changes.', night: N22, at: at22('02:09', '2026-12-23') },
  { id: 'pino-caller#195@e8de42b', status: 'gave-up', reason: "I didn't change anything.", night: N22, at: at22('04:57', '2026-12-23') },
];
const pushed = (n, hhmm) => ({ attempt: n, status: 'pushed', sha: `s${n}`, costUsd: 0.25, at: new Date(at22(hhmm)).toISOString() });
const states22 = {
  'client_js#base': { name: 'client_js', headSha: 'b2c4e22aaa', keyLine: '', attempts: [{ attempt: 1, status: 'gave-up', costUsd: 0.21, at: new Date(at22('22:50')).toISOString() }] },
  'mercurius-federation#base': {
    name: 'mercurius-federation',
    headSha: 'df37c1b5a2',
    keyLine: '',
    needsHuman: 'drops Node 20',
    attempts: [pushed(1, '22:58'), pushed(2, '23:20'), pushed(3, '23:37')],
    ci: { failedJobs: [{ name: 'test (22.x, macOS-latest)' }] },
  },
  'awesome-typescript-examples#base': { name: 'awesome-typescript-examples', attempts: [pushed(1, '23:53')] },
  'awesome-typescript-examples#19': { baseRef: 'night-shift/base', attempts: [] },
  'pino-caller#204': { headSha: '90e0201abc', keyLine: '', ci: { failedJobs: [{ name: 'Test (22, macos-latest)' }] }, attempts: [] },
  'pino-caller#200': { headSha: '2abe5dbabc', keyLine: '', attempts: [] },
  'pino-caller#195': { headSha: 'e8de42babc', keyLine: 'TypeError: <b>boom</b>', attempts: [] },
};
const ev = (hhmm, agent, message, day = N22) => ({ ts: new Date(at22(hhmm, day)).toISOString(), agent, message });
const log22 = [
  ev('22:30', 'night', 'shift started, ends 05:30, 4 repos, Tirion 0/60'),
  ev('22:49', 'ci', 'Aryan7098/client_js@b2c4e22: 2 cancelled of 14 jobs (Test on Node.js v24.x and OS macOS-latest, Test on Node.js v26.x and OS macOS-latest)'),
  ev('22:50', 'night', 'client_js#base@2026-12-22 gave-up: I made no changes.'),
  ev('22:50', 'night', 'client_js: base CI is not green (gave-up), skipping its upgrades tonight'),
  ev('22:58', 'fixer', 'mercurius-federation#base attempt 1: pushed cd02058 (1 files), $0.25'),
  ev('23:46', 'crew', 'end time changed from 05:30 to 08:30 at 23:46 (user 1)'),
  ev('23:52', 'ci', 'Aryan7098/mercurius-federation@df37c1b: 3 cancelled of 14 jobs (test (22.x, macOS-latest), test (24.x, macOS-latest), test (22.x, macOS-latest))'),
  ev('23:52', 'night', 'mercurius-federation#base@2026-12-22 gave-up: still failing after 3 Tirion attempts:'),
  ev('23:52', 'night', 'mercurius-federation: base CI is not green (gave-up), skipping its upgrades tonight'),
  ev('23:54', 'night', 'awesome-typescript-examples#base@2026-12-22 passed'),
  ev('23:55', 'scout', 'awesome-typescript-examples#19 brace-expansion 1.1.11 → 1.1.21, red since 2026-09-01'),
  ev('00:02', 'reviewer', 'passport-saml#1004: rejected: removes Node 18 from the test matrix', '2026-12-23'),
  ev('00:14', 'gate', 'leasot#343: policy-rejected: changes files outside src: <script>alert(1)</script>', '2026-12-23'),
  ev('00:25', 'night', 'awesome-typescript-examples#19@39db280 passed', '2026-12-23'),
  ev('01:00', 'ci', 'Aryan7098/pino-caller@90e0201: watching runs 51', '2026-12-23'),
  ev('01:17', 'ci', 'Aryan7098/pino-caller@90e0201: 1 failed, 2 cancelled of 16 jobs (Test (22, macos-latest))', '2026-12-23'),
  ev('04:57', 'night', 'pino-caller#195@e8de42b gave-up: I didn\'t change anything.', '2026-12-23'),
  ev('08:30', 'night', 'shift ended', '2026-12-23'),
  ev('09:32', 'night', 'process stopped (SIGINT)', '2026-12-23'),
];
const queue22 = [
  { id: 'client_js#7@aaaaaaa', repo: 'client_js', upstreamPr: 7, packages: [{ name: 'mocha', from: '10.0.0', to: '11.0.0' }] },
  { id: 'client_js#8@bbbbbbb', repo: 'client_js', upstreamPr: 8, packages: [] },
];
const facts22 = (extra = {}) =>
  computeFacts({
    night: N22,
    date: '2026-12-23',
    ledger: ledger22,
    logEvents: log22,
    states: states22,
    queue: queue22,
    learned: { fixes: [], lessons: [] },
    repoNames: ['client_js', 'pino-caller', 'mercurius-federation', 'awesome-typescript-examples'],
    startedAt: at22('22:30'),
    endedAt: at22('08:30', '2026-12-23'),
    ...extra,
  });

describe('the better morning report (22 December)', () => {
  it('mercurius-federation pushed fixes but its base gave up: it is not a base fix, and it is listed under What went wrong', () => {
    const facts = facts22();
    const merc = facts.repos.find((r) => r.name === 'mercurius-federation');
    assert.equal(merc.baseFix, false, 'the final ledger entry is gave-up');
    assert.equal(facts.baseFixes, 1, 'only awesome-typescript-examples');
    const text = renderTemplate(facts);
    assert.doesNotMatch(text, /mercurius-federation: [^\n]*base CI fixed/);
    assert.match(text, /mercurius-federation: [^\n]*base CI: gave up\./);
    assert.ok(
      facts.whatWentWrong.includes('mercurius-federation base: gave up after 3 Tirion attempts — the last CI run only had cancelled jobs, none failed; its upgrades were skipped tonight (how many is not known: none were queued)'),
      facts.whatWentWrong.join('\n'),
    );
    assert.ok(facts.whatWentWrong.includes('client_js base: gave up after 1 Tirion attempt — the last CI run only had cancelled jobs, none failed; 2 upgrades were skipped because of it'), facts.whatWentWrong.join('\n'));
    assert.equal(facts.stops.length, 0, 'the 09:32 stop came after the shift ended');
  });
});

// ---------------------------------------------------------------------------
// Short, fun and easy to scan: the story (markdown, HTML, Discord).

const fixedState = (n, hhmm, approved = true) => ({ baseRef: 'master', attempts: Array.from({ length: n }, (_, i) => ({ ...pushed(i + 1, hhmm), at: new Date(at22(hhmm, '2026-12-23')).toISOString() })), review: approved ? { status: 'approved' } : undefined });

describe('the morning story', () => {
  it('part 1: upgrades and base repairs are counted apart; a base that started no CI is not a failure', () => {
    const facts = facts22();
    assert.deepEqual(facts.counts, { upgrades: 4, upgradesReady: 1, upgradesFailed: 3, baseRepairs: 1, basesFailed: 2, ready: 2, beatUs: 5 });
    assert.equal(facts.view.numbers, '✅ **2 ready** (1 upgrade + 1 base repair) · 💥 **5 beat us** (3 upgrades + 2 bases) · 💸 **$1.21**');
    assert.match(renderTemplate(facts), /- Upgrades: 1 of 4 ready, 3 beat us\. Base repairs: 1 ready, 2 failed\./);
  });

  it('part 1: pino-caller base started no CI while its upgrades ran CI: never "enable Actions on the fork"', () => {
    const facts = facts22();
    assert.ok(facts.whatWentWrong.includes('pino-caller base: the base check started no CI, so its upgrades were tested on their own'), facts.whatWentWrong.join('\n'));
    const text = renderTemplate(facts);
    assert.doesNotMatch(text, /enable Actions/);
    assert.match(text, /- pino-caller: [^\n]*base check started no CI \(upgrades tested on their own\)/);
    // With no other CI run for that fork in the shift, Actions may really be off.
    const off = facts22({ logEvents: log22.filter((e) => !e.message.includes('pino-caller@')) });
    assert.ok(off.whatWentWrong.includes('pino-caller base: no CI ran — enable Actions on the fork'), off.whatWentWrong.join('\n'));
  });

  it('part 1: the diary never says "First green of the night" (healthy bases came earlier)', () => {
    const text = renderTemplate(facts22());
    assert.doesNotMatch(text, /First green/);
    assert.match(text, /- ✅ 00:25 night: awesome-typescript-examples #19 is the first upgrade ready for review\./);
  });

  it('part 2: Discord: at most 1200 characters, in order, short masked links, no raw errors, SHAs or job ids', () => {
    const facts = facts22();
    const text = renderDiscordReport(facts, { folder: N22 });
    assert.ok(text.length <= 1200, String(text.length));
    const lines = text.split('\n');
    assert.match(lines[0], /^🌅 \*\*Good morning! The night crew is clocking out\.\*\*$/);
    assert.equal(lines[1], 'We took on 4 broken upgrades in 10h 00m (22:30 → 08:30).');
    assert.equal(lines[2], facts.view.numbers);
    const order = ['☕ **Your coffee-break list**', '⭐ **Star of the night**', '🕵️ **Caught at 00:02**', '📖 **Read the full story**'].map((s) => text.indexOf(s));
    assert.ok(order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1])), order.join(' '));
    assert.match(text, new RegExp(`^1\\. \\*\\*awesome-typescript-examples base\\*\\*: base CI repaired by Tirion; merge it first, 1 ready upgrade builds on it\\. \\[PR 2\\]\\(<${AWE}/2>\\)$`, 'm'));
    assert.match(text, /⭐ \*\*Star of the night\*\*: Tirion repaired the awesome-typescript-examples base CI, and 1 upgrade went green on it\./);
    assert.match(text, /🕵️ \*\*Caught at 00:02\*\*: a fix for passport-saml #1004 that made Node 18 pass by removing the Node 18 tests\. Nice try\. Sent back\./);
    assert.ok(!text.includes('Villain'), 'only 2 failed jobs share a cause');
    assert.match(text, /📖 \*\*Read the full story\*\*: `runs\/2026-12-22\/morning-report\.md`$/);
    assert.doesNotMatch(text, /TypeError|boom|cd02058|39db280|e8de42b|\b\d{9,}\b|enable Actions/);
    assert.ok(isReportOpening(text));
    const linked = renderDiscordReport(facts, { reportUrl: 'https://github.com/me/reports/blob/night-shift/reports/runs/2026-12-22/morning-report.md' });
    assert.match(linked, /📖 \*\*Read the full story\*\*: \[morning-report\.md\]\(<https:\/\/github\.com\/me\/reports\/blob\/night-shift\/reports\/runs\/2026-12-22\/morning-report\.md>\)$/);
  });

  it('part 2: the villain needs 3 failed jobs sharing a cause', () => {
    const extra = [198, 197].map((n) => ({ id: `pino-caller#${n}@abc000${n}`, status: 'gave-up', reason: 'still failing after 3 Tirion attempts:', night: N22, at: at22('03:00', '2026-12-23') }));
    const facts = facts22({
      ledger: [...ledger22, ...extra],
      states: { ...states22, 'pino-caller#198': { headSha: 'abc0001980', keyLine: '' }, 'pino-caller#197': { headSha: 'abc0001970', keyLine: '' } },
      logEvents: [...log22, ev('02:59', 'ci', 'me/pino-caller@abc0001: 3 cancelled of 16 jobs (Test (24, macos-latest))', '2026-12-23')],
    });
    assert.equal(facts.view.villain, '4 of 7 failed jobs ended with cancelled CI jobs, not failing tests.');
    assert.match(renderDiscordReport(facts), /🦹 \*\*Villain of the night\*\*: 4 of 7 failed jobs ended with cancelled CI jobs, not failing tests\./);
  });

  it('part 2: at most 3 numbered items: a base repair, Tirion fixes, then one line for the rest', () => {
    const ups = Array.from({ length: 6 }, (_, i) => ({ id: `awesome-typescript-examples#${30 + i}@abc${i}`, status: 'passed', reason: '', prUrl: `${AWE}/${30 + i}`, night: N22, at: at22('01:00', '2026-12-23') }));
    const states = { ...states22, 'awesome-typescript-examples#30': fixedState(1, '00:50'), 'awesome-typescript-examples#31': fixedState(2, '00:55', false), 'awesome-typescript-examples#32': fixedState(1, '00:58') };
    for (let i = 3; i < 6; i++) states[`awesome-typescript-examples#${30 + i}`] = { baseRef: 'night-shift/base', attempts: [] };
    const text = renderDiscordReport(facts22({ ledger: [...ledger22, ...ups], states }));
    assert.ok(text.length <= 1200, String(text.length));
    const numbered = text.split('\n').filter((l) => /^\d+\. /.test(l));
    assert.equal(numbered.length, 3, numbered.join('\n'));
    assert.match(numbered[0], /^1\. \*\*awesome-typescript-examples base\*\*: [^\n]*4 ready upgrades build on it/);
    assert.match(numbered[1], /^2\. \*\*awesome-typescript-examples #30\*\*: fixed by Tirion in 1 attempt, Reviewer approved\. \[PR 30\]/);
    assert.equal(numbered[2], '3. 6 more PRs: 2 more fixed by Tirion, 4 green with no code change. All in the full story.');
    assert.match(text, /Star of the night\*\*: Tirion fixed awesome-typescript-examples #30 in 1 attempt, and the Reviewer approved it\./);
  });

  it('part 2 and 3: a night with nothing ready says so plainly', () => {
    const ledger = ledger22.filter((e) => e.status !== 'passed');
    const facts = facts22({ ledger });
    assert.equal(facts.counts.ready, 0);
    const discord = renderDiscordReport(facts);
    assert.match(discord, /☕ \*\*Your coffee-break list\*\*\nNothing is ready for review this time\.\n/);
    assert.ok(!discord.includes('Star of the night'), 'no fix, no base repair, no restart: no star');
    assert.match(renderTemplate(facts), /## ☕ Your coffee-break list\nNothing is ready for review this time\./);
    assert.match(renderHtml(renderTemplate(facts), facts), /<p class="sub empty">Nothing is ready for review this time\.<\/p>/);
  });

  it('part 2: a night with a restart always says so; with nothing else to praise the restart is the star', () => {
    const resumed = [...log22, ev('01:30', 'night', 'picked up again from step 4 of 7 (pino-caller#204@90e0201): fix', '2026-12-23')];
    const plain = facts22({ ledger: ledger22.filter((e) => e.status !== 'passed'), logEvents: resumed });
    assert.equal(plain.view.star, 'Someone pulled the plug at step 4, and we carried on.');
    assert.ok(!plain.view.notes.some((n) => n.includes('plug')), 'said once, as the star');
    const withBase = facts22({ logEvents: resumed });
    assert.match(withBase.view.star, /^Tirion repaired/);
    const discord = renderDiscordReport(withBase);
    assert.match(discord, /^🔌 Someone pulled the plug at step 4; we picked up again at 01:30 with nothing done twice\.$/m);
    assert.match(renderTemplate(withBase), /^- 🔌 Someone pulled the plug at step 4; we picked up again at 01:30 with nothing done twice\.$/m);
    assert.ok(withBase.diary.some((d) => d.emoji === '🔌' && d.time === '01:30'));
  });

  it('part 2: isReportOpening knows the new opening and the old ones, never progress or "Last report"', () => {
    for (const g of ['Good morning', 'Good afternoon', 'Good evening', 'Hello']) {
      const facts = computeFacts({ night: N22, date: N22, endedAt: at22({ 'Good morning': '07:00', 'Good afternoon': '13:00', 'Good evening': '18:00', Hello: '23:00' }[g]) });
      assert.ok(isReportOpening(renderDiscordReport(facts)), g);
      assert.ok(isReportOpening(`${g}. Shift 22:30 → 06:30, 1 repo.`), `old ${g}`);
    }
    assert.ok(isReportOpening('Good morning. Night shift 22:00 → 06:30, 1 repo.'));
    for (const not of ['Progress so far: shift started 22:30', 'Last report (posted 07:00):\n🌅 **Good morning! The night crew is clocking out.**', '🌙 Shift started on 1 repo (demo)', 'The night crew is clocking out.']) assert.ok(!isReportOpening(not), not);
  });

  it('part 3: markdown: sections in order, at most 45 visible lines, the rest in closed <details>', () => {
    const text = renderTemplate(facts22());
    const order = ['\n## ☕ Your coffee-break list', '\n## ⭐ Star and villain', '\n## 📓 Night diary', '\n## 💥 What beat us', '<details><summary>Raw errors', '<details><summary>What we learned', '<details><summary>Costs and numbers per repo'];
    const at = order.map((s) => text.indexOf(s));
    assert.ok(at.every((n, i) => n > 0 && (i === 0 || n > at[i - 1])), at.join(' '));
    assert.ok(visibleLines(text) <= 45, String(visibleLines(text)));
    assert.ok(!/<details open/.test(text));
    assert.match(text, /\| pino-caller \| 3 \| 1 still failed CI after Tirion's tries; 1 gave up, reason not recorded; 1 still failed|\| pino-caller \| 3 \| /);
    assert.match(text, /^\| client_js \| 1 \| the base check ended with cancelled CI jobs, no test failed, so its upgrades were skipped \|$/m);
    const diary = text.split('## 📓 Night diary\n')[1].split('\n\n')[0].split('\n');
    assert.ok(diary.length >= 6 && diary.length <= 8, diary.join('\n'));
    for (const line of diary) assert.match(line, /^- \S+ \d\d:\d\d \w+: /u, line);
    assert.match(text, /```text\n[^`]*pino-caller #195: gave up — TypeError: <b>boom<\/b>/);
  });

  it('part 3: a big night keeps the visible part to 45 lines; the other PRs go into a closed block', () => {
    const ups = Array.from({ length: 40 }, (_, i) => ({ id: `awesome-typescript-examples#${100 + i}@abc${i}`, status: 'passed', reason: '', prUrl: `${AWE}/${100 + i}`, night: N22, at: at22('02:00', '2026-12-23') }));
    const facts = facts22({ ledger: [...ledger22, ...ups] });
    const text = renderTemplate(facts);
    assert.ok(visibleLines(text) <= 45, String(visibleLines(text)));
    const more = /<details><summary>(\d+) more PRs<\/summary>/.exec(text);
    assert.ok(more, text);
    const shown = text.split('\n').filter((l) => /^\d+\. \*\*/.test(l)).length;
    assert.equal(shown, 42, 'all 42 PRs are listed, some of them inside the block');
    assert.ok(renderDiscordReport(facts).length <= 1200);
  });

  it('part 3: HTML: a punch clock with a time card, a rack of cards, a diary, no scripts or external files, all log text escaped', () => {
    const facts = facts22();
    const html = renderHtml(renderTemplate(facts), facts);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    assert.match(html, /@media\(max-width:520px\)/);
    assert.match(html, /<dt>Ready<\/dt><dd>2<\/dd><\/div><div class="no"><dt>Beat us<\/dt><dd>5<\/dd>/);
    assert.match(html, /<small>Ready: 1 upgrade \+ 1 base\.<br>Beat us: 3 upgrades \+ 2 bases\.<\/small>/);
    assert.match(html, new RegExp(`<li class="base"><article class="card"><h3><b>base</b>awesome-typescript-examples</h3><p>[^<]*</p><span class="mark">Merge first</span></article><div class="lip"><a href="${AWE}/2">PR 2</a></div></li>`));
    assert.match(html, /<section class="log"><div class="wrap"><h2 class="t">Night diary<\/h2><ol><li><time>22:30<\/time><i>night<\/i>/);
    assert.match(html, /<details><summary>Raw errors<\/summary>/);
    assert.ok(!/<script|<link|src=|@import|url\(/i.test(html), 'no scripts or external files');
    assert.match(html, /TypeError: &lt;b&gt;boom&lt;\/b&gt;/);
    assert.ok(!html.includes('<b>boom</b>'));
  });
});

describe('the older morning report checks (22 December)', () => {
  it('What went wrong: grouped by repo and cause, never blank, never Tirion saying "I made no changes"', () => {
    const facts = facts22();
    const pino = facts.wentWrong.find((g) => g.repo === 'pino-caller');
    assert.deepEqual(pino.items, [
      { targets: 'base', text: 'the base check started no CI, so its upgrades were tested on their own' },
      { targets: '#200', text: 'gave up — reason not recorded' },
      { targets: '#204', text: 'gave up — the last CI run had 1 failed, 2 cancelled of 16 jobs (Test (22, macos-latest))' },
      { targets: '#195', text: 'gave up — TypeError: <b>boom</b>' },
    ]);
    const text = renderTemplate(facts);
    assert.doesNotMatch(text, /I made no changes|I didn't change/);
    assert.doesNotMatch(text, /— *$/m, 'no blank reason');
  });

  it('the night diary: real events only, one fixed template each, emoji, time and agent', () => {
    const diary = facts22().diary;
    assert.ok(diary.length >= 6 && diary.length <= 8, String(diary.length));
    assert.deepEqual(diary.map((d) => `${d.time} ${d.agent}`), ['22:30 night', '22:58 fixer', '23:46 crew', '23:54 night', '00:02 reviewer', '00:14 gate', '00:25 night', '04:57 night']);
    assert.match(diary[1].text, /^First fix of the night pushed for mercurius-federation base\. Now the long stare at CI\.$/);
    assert.ok(diary.every((d) => d.emoji));
    assert.match(diary.at(-1).text, /^Last job of the night: pino-caller #195 \(gave up\)\./);
    // No restart, no stop in this night: no line for them.
    assert.ok(!diary.some((d) => /restart/.test(d.text)));
    const quiet = nightDiary([ev('22:30', 'night', 'shift started')], { repoCount: 1 });
    assert.equal(quiet.length, 1, 'events that did not happen are skipped');
  });

  it('the HTML links in the closed blocks stop before punctuation', () => {
    const facts = facts22();
    const html = renderHtml(renderTemplate(facts), facts);
    assert.match(html, new RegExp(`base CI fixed \\(<a href="${AWE}/2">PR #2</a>\\);`));
  });

  it('the Discord message stays short with many long failures', () => {
    const many = facts22({ ledger: [...ledger22, ...Array.from({ length: 60 }, (_, i) => ({ id: `pino-caller#${300 + i}@abc`, status: 'gave-up', reason: 'x'.repeat(500), night: N22, at: at22('03:00', '2026-12-23') }))] });
    const text = renderDiscordReport(many);
    assert.ok(text.length <= 1200, String(text.length));
    assert.ok(!text.includes('xxxxx'), 'no raw reasons');
  });
});

describe('morning report files', () => {
  let tmp;
  const quietLogs = [];
  const logger = (agent, message) => quietLogs.push(`${agent} ${message}`);

  beforeEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = mkdtempSync(path.join(os.tmpdir(), 'night-crew-report-'));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp, 'state');
    process.env.NIGHT_SHIFT_RUNS_DIR = path.join(tmp, 'runs');
    process.env.NIGHT_SHIFT_QUIET = '1';
    quietLogs.length = 0;
  });

  after(() => {
    delete process.env.NIGHT_SHIFT_STATE_DIR;
    delete process.env.NIGHT_SHIFT_RUNS_DIR;
    delete process.env.NIGHT_SHIFT_QUIET;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  function seed() {
    mkdirSync(path.join(tmp, 'state'), { recursive: true });
    writeFileSync(path.join(tmp, 'state', 'ledger.jsonl'), `${ledger.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    // The shift crosses midnight: logs live in both date folders.
    const before = logEvents.filter((e) => e.ts < '2026-12-22T00:00:00.000Z');
    const afterMidnight = logEvents.filter((e) => e.ts >= '2026-12-22T00:00:00.000Z');
    for (const [day, events, extra] of [[NIGHT, before, '{"ts":"broken'], [DATE, afterMidnight, '']]) {
      mkdirSync(path.join(tmp, 'runs', day), { recursive: true });
      writeFileSync(path.join(tmp, 'runs', day, 'night.log.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n${extra}`, 'utf8');
    }
  }

  it('loadLogEvents merges the start and end date folders in time order and skips torn lines', async () => {
    seed();
    const events = await loadLogEvents(NIGHT, DATE);
    assert.equal(events.length, logEvents.length);
    assert.equal(events[0].message, 'night shift starting');
    assert.equal(events.at(-1).message, 'shift ended');
    for (let i = 1; i < events.length; i++) assert.ok(Date.parse(events[i - 1].ts) <= Date.parse(events[i].ts));
    assert.deepEqual(await loadLogEvents('2026-01-01', '2026-01-02'), []);
  });

  it('loadStateFiles reads base-*.json and upgrade-*.json keyed by repo#pr or repo#base', async () => {
    mkdirSync(path.join(tmp, 'state'), { recursive: true });
    writeFileSync(path.join(tmp, 'state', 'base-barrelsby.json'), JSON.stringify({ name: 'barrelsby', attempts: [] }));
    writeFileSync(path.join(tmp, 'state', 'upgrade-passport-saml-994.json'), JSON.stringify({ name: 'passport-saml', upstreamPr: 994, attempts: [] }));
    writeFileSync(path.join(tmp, 'state', 'night.json'), JSON.stringify({ night: NIGHT }));
    writeFileSync(path.join(tmp, 'state', 'upgrade-broken.json'), '{nope');
    const loaded = await loadStateFiles(path.join(tmp, 'state'));
    assert.deepEqual(Object.keys(loaded).sort(), ['barrelsby#base', 'passport-saml#994']);
    assert.deepEqual(await loadStateFiles(path.join(tmp, 'missing')), {});
  });

  it('writes morning-report.md and a self-contained .html from the template when no model is available', async () => {
    seed();
    const store = openMemory();
    await rememberFix({ repo: 'barrelsby', packages: [{ name: 'yargs', from: '17.7.2', to: '18.0.0' }], summary: 'switched to an ESM import', head: 'h1', night: DATE, store, logger: () => {} });
    await rememberLesson({ repo: 'leasot', pr: 12, comment: 'Keep the typedoc peer range.', commentId: 77, night: NIGHT, store, logger: () => {} });

    const facts = await report({ date: DATE, states, logger, endedAt: '2026-12-22T01:35:00.000Z' });
    assert.equal(facts.night, NIGHT, 'the night started on 2026-12-21');
    assert.equal(facts.usedTemplate, true);
    assert.equal(facts.shift.text, '9h 05m');
    assert.equal(facts.learned.fixes.length, 1);
    assert.equal(facts.learned.fixes[0].package, 'yargs');
    assert.equal(facts.learned.lessons.length, 1);
    assert.equal(facts.learned.lessons[0].content, 'Keep the typedoc peer range.');

    const mdPath = path.join(tmp, 'runs', DATE, 'morning-report.md');
    const htmlPath = path.join(tmp, 'runs', DATE, 'morning-report.html');
    assert.ok(existsSync(mdPath) && existsSync(htmlPath));
    const md = readFileSync(mdPath, 'utf8');
    const html = readFileSync(htmlPath, 'utf8');
    assert.equal(md, `${facts.reportText}\n`);
    assert.match(md, /3 code breaks handed to Tirion/);
    assert.match(md, /Fix hint: yargs 17\.7\.2 → 18\.0\.0 in barrelsby/);
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<h2 class="t">Your coffee-break list<\/h2>/);
    assert.match(html, /<h2 class="t">What beat us<\/h2>/);
    assert.match(html, /<details><summary>What we learned<\/summary>/);
    assert.match(html, /<div class="lip"><a href="https:\/\/github\.com\/Aryan7098\/barrelsby\/pull\/2">PR 2<\/a><\/div>/);
    assert.ok(quietLogs.some((line) => line.includes('reporter morning report for 2026-12-22: model unavailable') && line.includes('using the plain template')), quietLogs.join('\n'));
    assert.ok(quietLogs.some((line) => line.includes('wrote runs/2026-12-22/morning-report.md and morning-report.html (template)')));
  });

  it('uses model prose only when every number in it appears in the facts', async () => {
    seed();
    const good = await report({
      date: DATE,
      states,
      logger,
      endedAt: '2026-12-22T01:35:00.000Z',
      learned: { fixes: [], lessons: [] },
      generate: async () => ({ text: 'Good morning. 3 fixes are ready for review across 3 repos; 1 job gave up.' }),
    });
    assert.equal(good.usedTemplate, false);
    assert.match(readFileSync(path.join(tmp, 'runs', DATE, 'morning-report.md'), 'utf8'), /^Good morning\. 3 fixes are ready/);
    assert.ok(quietLogs.some((line) => line.includes('written by the Omega model')));

    const invented = await report({
      date: DATE,
      states,
      logger,
      endedAt: '2026-12-22T01:35:00.000Z',
      learned: { fixes: [], lessons: [] },
      generate: async () => ({ text: 'Good morning. We merged 47 pull requests tonight.' }),
    });
    assert.equal(invented.usedTemplate, true);
    assert.ok(quietLogs.some((line) => line.includes('the model used numbers that are not in the facts (47)')));
    assert.doesNotMatch(readFileSync(path.join(tmp, 'runs', DATE, 'morning-report.md'), 'utf8'), /47 pull requests/);

    const broken = await report({
      date: DATE,
      states,
      logger,
      endedAt: '2026-12-22T01:35:00.000Z',
      learned: { fixes: [], lessons: [] },
      generate: async () => {
        throw new Error('provider github-copilot is not signed in');
      },
    });
    assert.equal(broken.usedTemplate, true);
    assert.ok(quietLogs.some((line) => line.includes('provider github-copilot is not signed in')));
  });

  it('numbersMatch checks every number against the facts', () => {
    const facts = { a: 3, b: 12.5, text: '3 repos' };
    assert.deepEqual(numbersMatch('All 3 fixes, 12.5 hours.', facts), { ok: true, bad: [] });
    assert.deepEqual(numbersMatch('All 4 fixes.', facts), { ok: false, bad: ['4'] });
    assert.deepEqual(numbersMatch('No numbers here.', facts), { ok: true, bad: [] });
  });

  it('renderHtml escapes markup and links URLs', () => {
    const html = renderHtml('Good morning. <script>alert(1)</script>\n\nNeeds you:\n- <b>x</b> https://example.test/a?b=1&c=2\n', { date: '2026-12-22' });
    assert.ok(!html.includes('<script>'));
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
    assert.match(html, /<a href="https:\/\/example\.test\/a\?b=1&amp;c=2">https:\/\/example\.test\/a\?b=1&amp;c=2<\/a>/);
    assert.match(html, /<footer>Upgrade Night Crew/);
  });

  it('loads job state files from disk when states are not passed', async () => {
    seed();
    writeFileSync(path.join(tmp, 'state', 'upgrade-barrelsby-732.json'), JSON.stringify({ name: 'barrelsby', upstreamPr: 732, attempts: states['barrelsby#732'].attempts }));
    writeFileSync(path.join(tmp, 'state', 'upgrade-leasot-11.json'), JSON.stringify({ name: 'leasot', upstreamPr: 11, attempts: states['leasot#11'].attempts }));
    const facts = await report({ date: DATE, logger, learned: { fixes: [], lessons: [] }, endedAt: '2026-12-22T01:35:00.000Z' });
    assert.equal(facts.tirionCostKnown, true);
    assert.equal(facts.tirionCostUsd, 0.87, '0.42 + 0.2 + 0.15 + 0.1');
  });
});
