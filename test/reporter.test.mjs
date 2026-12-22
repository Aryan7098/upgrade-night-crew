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
  numbersMatch,
  renderHtml,
  renderTemplate,
  report,
} from '../src/agents/reporter.mjs';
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
    assert.match(facts.whatWentWrong[0], /leasot#11@ccccccc: gave up after 3 attempts — typedoc peer range blocks typescript 7 no compatible release/);
    assert.equal(facts.learned.fixes.length, 1);
    assert.equal(facts.learned.lessons.length, 1);

    const text = renderTemplate(facts);
    assert.match(text, /^(?:Good (?:morning|afternoon|evening)|Hello)\. Shift \d\d:\d\d → \d\d:\d\d \(9h 05m\), 3 repos, 5 red Dependabot PRs\./);
    assert.match(text, /3 code breaks handed to Tirion: 2 fixed and proven on CI \+ SonarQube gate · 1 gave up \(see below\)/);
    assert.match(text, /1 base fix \(1 by Tirion\); 1 PR went green from the base fix alone\./);
    assert.match(text, /SonarQube sent 1 fix back; the Gatekeeper rejected 1 change by diff policy\./);
    assert.match(text, /1 stop and 1 restart \(no finished work repeated\):/);
    assert.match(text, /Tirion spend: \$1\.70 · CI minutes waited: 5 · shift length: 9h 05m/);
    assert.match(text, /- Ready for review: barrelsby#732@d3e1782 — https:\/\/github\.com\/Aryan7098\/barrelsby\/pull\/2/);
    assert.match(text, /- Draft, needs a human: barrelsby#base@2026-12-21/);
    assert.match(text, /- Still waiting: leasot#12@ddddddd/);
    assert.match(text, /Learned tonight:\n- Fix hint: yargs 17\.7\.2 → 18\.0\.0 in barrelsby — switched to an ESM import in src\/index\.js\n- Lesson for leasot \(PR #12\): Keep the typedoc peer range/);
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
    const text = renderTemplate(facts);
    assert.ok(text.indexOf('process stopped') < text.indexOf('picked up again'));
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
    assert.match(html, /<h2>Needs you:<\/h2>/);
    assert.match(html, /<h2>What went wrong:<\/h2>/);
    assert.match(html, /<h2>Learned tonight:<\/h2>/);
    assert.match(html, /<a href="https:\/\/github\.com\/Aryan7098\/barrelsby\/pull\/2">/);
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
