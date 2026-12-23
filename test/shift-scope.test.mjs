// The end-of-shift report covers one shift only (night.json startedAt and
// repos), not everything logged on the same date.
import assert from 'node:assert/strict';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { computeFacts, renderTemplate, report } from '../src/agents/reporter.mjs';
import { shiftFacts } from '../src/crew.mjs';
import { localDate } from '../src/log.mjs';
import { nightPath, runNight } from '../src/night.mjs';
import { appendLedger, queuePath, readJson, writeJsonAtomic } from '../src/state.mjs';
import { pause, useTempDirs } from './helpers/crew.mjs';

const tmp = useTempDirs('night-crew-scope-');

const at = (text) => Date.parse(text);
const iso = (text) => new Date(at(text)).toISOString();
const target = (name) => ({ name, upstream: `up/${name}`, fork: `me/${name}`, defaultBranch: 'main', sonarProjectKey: `me_${name}` });

/** Stub agents: one red PR per scouted repo, green CI, the gate passes. */
function stubOps() {
  return {
    syncFork: async () => {},
    scout: async (t) => {
      const queue = (await readJson(queuePath(), [])).filter((j) => j.repo !== t.name);
      await writeJsonAtomic(queuePath(), [...queue, { id: `${t.name}#7@aaaaaaa`, repo: t.name, upstreamPr: 7, title: `bump in ${t.name}`, packages: [], headSha: 'a'.repeat(40) }]);
    },
    prep: async (job) => ({ status: 'ready', branch: 'b', headSha: (job.base ? 'b' : 'd').repeat(40), pr: { number: 1, url: `https://github.com/me/${job.repo}/pull/1` } }),
    waitForCi: async () => ({ conclusion: 'success', failedJobs: [], logExcerpt: '', runIds: [1] }),
    rerun: async () => ({ ok: true }),
    fix: async () => ({ status: 'gave-up' }),
    gate: async (job) => ({ status: 'passed', reasons: [], issues: [], prUrl: `https://github.com/me/${job.repo}/pull/2` }),
  };
}

const shift = (targets) =>
  runNight({ targets, ops: stubOps(), maxFixes: 25, shiftEnd: { hour: 6, minute: 30 }, shiftEndAt: Date.now(), retry: { maxAttempts: 1 }, reporter: (args) => report({ ...args, generate: null }) });

describe('one report per shift', () => {
  it('two shifts on the same date: the second report contains nothing from the first, and only its one repo', async () => {
    assert.equal(await shift([target('barrelsby')]), 0);
    const first = await readJson(nightPath());
    assert.ok(Number.isFinite(first.startedAt));
    await pause(20);
    assert.equal(await shift([target('leasot')]), 0);
    const second = await readJson(nightPath());
    assert.ok(second.startedAt > first.startedAt, 'a fresh shift gets its own start');

    const md = await fs.readFile(path.join(tmp.dir, 'runs', localDate(new Date(second.startedAt)), 'morning-report.md'), 'utf8');
    assert.ok(!md.includes('barrelsby'), md);
    assert.match(md, /, 1 repo, 1 red Dependabot PR\./);
    assert.match(md, /^- leasot: 1 red PR; base CI healthy; 1 went green with no code change\.$/m);
    assert.match(md, /^1\. \*\*leasot #7\*\*[^\n]*: green with no code change\./m);
    const start = new Date(second.startedAt).toTimeString().slice(0, 5);
    assert.match(md, new RegExp(`Shift ${start} → `));
  });

  it('a later shift ignores the earlier shift\'s jobs, end-time changes, CI minutes, sessions, cost and learned items', () => {
    const night = '2026-12-22';
    const ledger = [
      { id: 'barrelsby#1@aaa', status: 'passed', night, at: iso('2026-12-22T14:56:00') },
      { id: 'barrelsby#2@bbb', status: 'passed', night, at: iso('2026-12-22T16:30:00') },
    ];
    const logEvents = [
      { ts: iso('2026-12-22T14:54:00'), agent: 'night', message: 'shift started' },
      { ts: iso('2026-12-22T14:55:00'), agent: 'scout', message: 'leasot#9 eslint 9.0.0 → 10.0.0, red since 2026-11-02' },
      { ts: iso('2026-12-22T14:55:30'), agent: 'crew', message: 'end time changed from 15:00 to 15:30 at 14:55 (user 1)' },
      { ts: iso('2026-12-22T15:00:00'), agent: 'ci', message: 'me/barrelsby@abc1234: watching runs 1' },
      { ts: iso('2026-12-22T15:40:00'), agent: 'ci', message: 'me/barrelsby@abc1234: all 1 jobs passed' },
      { ts: iso('2026-12-22T16:19:00'), agent: 'night', message: 'shift started' },
      { ts: iso('2026-12-22T16:20:00'), agent: 'scout', message: 'barrelsby#2 chai 4.0.0 → 6.0.0, red since 2026-11-01' },
      { ts: iso('2026-12-22T16:21:00'), agent: 'ci', message: 'me/barrelsby@def5678: watching runs 2' },
      { ts: iso('2026-12-22T16:26:00'), agent: 'ci', message: 'me/barrelsby@def5678: all 1 jobs passed' },
    ];
    const states = {
      'barrelsby#1': { attempts: [{ status: 'pushed', costUsd: 1.0, at: iso('2026-12-22T14:56:00') }] },
      'barrelsby#2': {
        attempts: [
          { status: 'pushed', costUsd: 2.0, at: iso('2026-12-22T15:10:00') },
          { status: 'pushed', costUsd: 0.25, at: iso('2026-12-22T16:22:00') },
        ],
        reviews: [{ status: 'approved', costUsd: 0.25, at: iso('2026-12-22T16:23:00') }],
      },
    };
    const fix = (pkg, to, when) => ({ repo: 'barrelsby', package: pkg, from: '1.0.0', to, summary: `${pkg} fix`, at: iso(when) });
    const learned = { fixes: [fix('old-pkg', '2.0.0', '2026-12-22T14:58:00'), fix('chai', '6.0.0', '2026-12-22T16:24:00'), fix('chai', '6.0.0', '2026-12-22T16:25:00')], lessons: [{ repo: 'leasot', pr: 9, content: 'early lesson', at: iso('2026-12-22T15:00:00') }] };
    const facts = computeFacts({ night, date: night, ledger, logEvents, states, learned, repoNames: ['barrelsby'], endedAt: at('2026-12-22T17:45:00'), startedAt: at('2026-12-22T16:19:00') });
    const md = renderTemplate(facts);
    assert.match(md, /Shift 16:19 → 17:45 \(1h 26m\), 1 repo, 1 red Dependabot PR\./);
    assert.ok(!md.includes('barrelsby#1') && !md.includes('leasot') && !md.includes('15:30') && !md.includes('old-pkg') && !md.includes('early lesson'), md);
    assert.equal(facts.ciMinutes, 5);
    assert.equal(facts.tirionSessions, 2);
    assert.equal(facts.tirionCostText, '$0.50');
    assert.deepEqual(facts.endTimeChanges, []);
    assert.equal(facts.learned.fixes.length, 1, 'chai 1.0.0 → 6.0.0 in barrelsby once');
    assert.equal(facts.learned.fixes[0].package, 'chai');
  });

  it('without startedAt (an old night.json) the whole date counts, as before', () => {
    const logEvents = [
      { ts: iso('2026-12-22T14:54:00'), agent: 'night', message: 'shift started' },
      { ts: iso('2026-12-22T16:19:00'), agent: 'night', message: 'shift started' },
    ];
    const facts = computeFacts({ night: '2026-12-22', date: '2026-12-22', logEvents, endedAt: at('2026-12-22T17:45:00') });
    assert.equal(facts.shift.startTime, '14:54');
    assert.equal(facts.shift.text, '2h 51m');
  });

  it('a repo never scouted this shift says "not checked this shift", never "0 red PRs"', () => {
    const night = '2026-12-22';
    const logEvents = [
      { ts: iso('2026-12-22T16:20:00'), agent: 'scout', message: 'barrelsby: 0 red bot PRs queued' },
      { ts: iso('2026-12-22T16:20:01'), agent: 'scout', message: 'passport-saml#994 chai 4.5.0 → 6.3.0, red since 2026-09-27' },
    ];
    const ledger = [{ id: `leasot#base@${night}`, status: 'base-broken', night, at: iso('2026-12-22T16:21:00') }];
    const md = renderTemplate(computeFacts({ night, date: night, ledger, logEvents, repoNames: ['barrelsby', 'passport-saml', 'leasot', 'pino-caller'], startedAt: at('2026-12-22T16:19:00'), endedAt: at('2026-12-22T17:00:00') }));
    assert.match(md, /^- barrelsby: 0 red PRs\.$/m);
    assert.match(md, /^- passport-saml: 1 red PR\.$/m);
    assert.match(md, /^- leasot: not checked this shift; base CI: the base is broken\.$/m);
    assert.match(md, /^- pino-caller: not checked this shift\.$/m);
  });

  it('a shift crossing midnight starts at startedAt and keeps both days', () => {
    const logEvents = [
      { ts: iso('2026-12-21T20:00:00'), agent: 'night', message: 'an earlier shift that evening' },
      { ts: iso('2026-12-21T23:50:00'), agent: 'scout', message: 'leasot#12 eslint 9.0.0 → 10.0.0, red since 2026-11-02' },
      { ts: iso('2026-12-22T00:30:00'), agent: 'crew', message: 'end time changed from 06:00 to 05:00 at 00:30 (user 1)' },
    ];
    const facts = computeFacts({ night: '2026-12-21', date: '2026-12-22', logEvents, repoNames: ['leasot'], startedAt: at('2026-12-21T23:45:00'), endedAt: at('2026-12-22T05:00:00') });
    assert.equal(facts.shift.startTime, '23:45');
    assert.equal(facts.shift.text, '5h 15m');
    assert.equal(facts.redPrsTotal, 1);
    assert.deepEqual(facts.endTimeChanges, [{ from: '06:00', to: '05:00', at: '00:30' }]);
  });
});

describe('startedAt in night.json', () => {
  const run = (now, shiftEndAt) =>
    runNight({ targets: [target('leasot')], ops: { ...stubOps(), scout: async () => writeJsonAtomic(queuePath(), []) }, now: () => now, shiftEndAt, stopWhenIdle: true, maxFixes: 25, retry: { maxAttempts: 1 }, reporter: async () => {}, logger: () => {} });

  it('is saved before the first log line; a resume after a kill keeps it, also past midnight', async () => {
    const t0 = at('2026-12-21T23:50:00');
    const end = at('2026-12-22T06:00:00');
    const lines = [];
    await runNight({
      targets: [target('leasot')],
      ops: { ...stubOps(), scout: async () => writeJsonAtomic(queuePath(), []) },
      now: () => t0,
      shiftEndAt: end,
      stopWhenIdle: true,
      maxFixes: 25,
      retry: { maxAttempts: 1 },
      reporter: async () => {},
      logger: (agent, message) => {
        // Read at the moment of the first log line, synchronously.
        if (lines.length === 0) lines.push(JSON.parse(readFileSync(nightPath(), 'utf8')).startedAt);
        lines.push(message);
      },
    });
    assert.equal(lines[0], t0, 'night.json had startedAt when the first line was logged');
    // Killed and started again after midnight, before the end: the same shift.
    await run(at('2026-12-22T00:20:00'), end);
    const meta = await readJson(nightPath());
    assert.equal(meta.startedAt, t0);
    assert.equal(meta.night, '2026-12-21');
  });

  it('"Progress so far" (crew shiftFacts) uses it too', async () => {
    const night = localDate();
    const startedAt = Date.now() - 60_000;
    await writeJsonAtomic(nightPath(), { night, shiftId: 'crew-1', startedAt, shiftEndAt: Date.now() + 3_600_000, repos: ['leasot'] });
    await appendLedger({ id: 'barrelsby#1@aaa', status: 'passed', night, at: new Date(startedAt - 3_600_000).toISOString() });
    await appendLedger({ id: 'leasot#2@bbb', status: 'passed', night, at: new Date().toISOString() });
    const facts = await shiftFacts({ id: 'crew-1', repos: ['leasot'] }, { at: Date.now() });
    assert.deepEqual(facts.ready.map((r) => r.id), ['leasot#2@bbb']);
    assert.deepEqual(facts.repos.map((r) => r.name), ['leasot']);
  });
});
