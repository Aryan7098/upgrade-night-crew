// The report greeting follows the real end of the shift (greetingFor), the
// reports say "Shift", and crew recognises every greeting as an already posted
// report after a kill (isReportOpening), but never "Progress so far" or "Last report".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { computeFacts, greetingFor, isReportOpening, renderHtml, renderTemplate } from '../src/agents/reporter.mjs';
import { crewPath, renderDiscordReport } from '../src/crew.mjs';
import { nightPath } from '../src/night.mjs';
import { readJson, writeJsonAtomic } from '../src/state.mjs';
import { BOT, fakeDiscord, newCrew, useTempDirs } from './helpers/crew.mjs';

const TARGETS = [{ name: 'leasot', fork: 'me/leasot', defaultBranch: 'main' }];
const at = (text) => Date.parse(text);
const ts = (text) => new Date(at(text)).toISOString();

useTempDirs('night-crew-greet-');

describe('greetingFor: the local time the shift ended', () => {
  const cases = [
    ['00:00', 'Hello'],
    ['04:59', 'Hello'],
    ['05:00', 'Good morning'],
    ['11:59', 'Good morning'],
    ['12:00', 'Good afternoon'],
    ['16:59', 'Good afternoon'],
    ['17:00', 'Good evening'],
    ['21:59', 'Good evening'],
    ['22:00', 'Hello'],
    ['23:59', 'Hello'],
  ];
  for (const [time, want] of cases) {
    it(`${time} is "${want}"`, () => assert.equal(greetingFor(at(`2026-12-22T${time}:00`)), want));
  }
  it('an unknown end is "Hello"', () => {
    assert.equal(greetingFor(null), 'Hello');
    assert.equal(greetingFor(Number.NaN), 'Hello');
  });
});

describe('isReportOpening', () => {
  it('every greeting and the old "Good morning. Night shift" count; progress, last report and other replies never do', () => {
    for (const text of ['Good morning. Shift 23:00 → 06:30, 1 repo.', 'Good afternoon. Shift 09:00 → 13:00', 'Good evening. Shift 16:19 → 17:00', 'Hello. Shift 20:00 → 23:30', 'Good morning. Night shift 22:00 → 06:30, 7 repos.', 'Hello. The shift crew-1 ended, but its saved state could not be read: see runs/.']) {
      assert.equal(isReportOpening(text), true, text);
    }
    for (const text of ['Progress so far: shift started 16:19, ends 17:00, 1 repo.', 'Last report (posted 2026-12-22 17:00):\nGood evening. Shift 16:19 → 17:00', 'Night crew commands:', '🌙 Shift started on 1 repo', 'Hello', 'Good night. Shift', 'End time changed from 06:30 to 07:00']) {
      assert.equal(isReportOpening(text), false, text);
    }
  });
});

const fixer = (time) => ({ ts: ts(time), agent: 'night', message: 'shift started' });

describe('the reports greet by the real end and say "Shift"', () => {
  it('a shift past midnight that ends at 06:30 is "Good morning. Shift 23:00 → 06:30" in markdown, HTML and Discord', () => {
    const facts = computeFacts({ night: '2026-12-22', date: '2026-12-23', logEvents: [fixer('2026-12-22T23:00:00')], endedAt: at('2026-12-23T06:30:00') });
    const md = renderTemplate(facts);
    assert.match(md, /^🌅 \*\*Good morning! The night crew is clocking out\.\*\*\nWe took on 0 broken upgrades in 7h 30m \(23:00 → 06:30\)\./);
    assert.ok(!/Night shift|night stopped/i.test(md));
    assert.match(renderHtml(md, facts), /<h1>Good morning! The night crew is clocking out\.<\/h1><p class="lead">We took on 0 broken upgrades in 7h 30m \(23:00 → 06:30\)/);
    assert.match(renderDiscordReport(facts), /^🌅 \*\*Good morning! The night crew is clocking out\.\*\*\nWe took on 0 broken upgrades in 7h 30m \(23:00 → 06:30\)\./);
  });

  it('a shift ending at 17:00 is "Good evening"; the HTML lead line works for every greeting', () => {
    const facts = computeFacts({ night: '2026-12-22', date: '2026-12-22', logEvents: [fixer('2026-12-22T16:19:00')], endedAt: at('2026-12-22T17:00:00') });
    assert.match(renderTemplate(facts), /^🌆 \*\*Good evening! [^\n]*\nWe took on 0 broken upgrades in 0h 41m \(16:19 → 17:00\)/);
    assert.match(renderDiscordReport(facts), /^🌆 \*\*Good evening! [^\n]*\n[^\n]*\(16:19 → 17:00\)/);
    for (const g of ['Good morning', 'Good afternoon', 'Good evening', 'Hello']) {
      assert.match(renderHtml(`${g}. Shift 10:00 → 11:00 (1h 00m), 1 repos.\n`, { date: '2026-12-22' }), new RegExp(`<p class="lead">${g}\\. Shift`));
    }
  });

  it('an early stop greets by the actual stop time, not the planned end', () => {
    // Planned to end at 06:30, stopped at 15:10: the night loop passes the stop time as endedAt.
    const facts = computeFacts({ night: '2026-12-22', date: '2026-12-22', logEvents: [fixer('2026-12-22T09:00:00')], endedAt: at('2026-12-22T15:10:00'), stopped: { at: at('2026-12-22T15:10:00'), reason: 'stop asked in Discord' } });
    const md = renderTemplate(facts);
    assert.match(md, /^☀️ \*\*Good afternoon! [^\n]*\n[^\n]*\(09:00 → 15:10\)/);
    assert.match(md, /^- 🛑 The shift stopped early at 15:10: stop asked in Discord$/m);
    const discord = renderDiscordReport(facts);
    assert.match(discord, /^☀️ \*\*Good afternoon! [^\n]*\n[^\n]*\(09:00 → 15:10\)/);
    assert.match(discord, /^🛑 The shift stopped early at 15:10: stop asked in Discord$/m, 'always said');
    const crashed = computeFacts({ night: '2026-12-22', date: '2026-12-22', logEvents: [fixer('2026-12-22T09:00:00')], endedAt: at('2026-12-22T15:10:00'), stopped: { at: at('2026-12-22T15:10:00'), reason: 'unexpected error: ECONNRESET at socket.js:12' } });
    assert.match(renderDiscordReport(crashed), /^🛑 The shift stopped early at 15:10\.$/m, 'no raw error text in Discord');
    assert.match(renderTemplate(crashed), /^- 🛑 The shift stopped early at 15:10: unexpected error: ECONNRESET at socket\.js:12$/m);
  });

  it('a changed end time: the greeting follows the new end', () => {
    const facts = computeFacts({
      night: '2026-12-22',
      date: '2026-12-22',
      logEvents: [fixer('2026-12-22T08:00:00'), { ts: ts('2026-12-22T09:00:00'), agent: 'crew', message: 'end time changed from 10:00 to 18:15 at 09:00 (user 1)' }],
      endedAt: at('2026-12-22T18:15:00'),
    });
    assert.match(renderTemplate(facts), /^🌆 \*\*Good evening! [^\n]*\n[^\n]*\(08:00 → 18:15\)/);
    assert.match(renderTemplate(facts), /The end time changed from 10:00 to 18:15 at 09:00\./);
  });
});

// ---------------------------------------------------------------------------

/** A crew on a clock that starts at `startAt` and can be set: {crew, runs, set}. */
function crewAt(server, startAt) {
  const { crew, runs, clock } = newCrew(server, { startAt, targets: TARGETS, logger: () => {} });
  return { crew, runs, set: clock.set };
}

describe('crew: the start message, until, and never a report twice', () => {
  it('the start message names the real end; a later `until` says when the report now comes', async () => {
    const server = fakeDiscord();
    const { crew } = crewAt(server, at('2026-12-22T16:19:00'));
    await crew.setup();
    await crew.tick();
    server.say('start until 17:30');
    await crew.tick();
    assert.match(server.posted.at(-1), /I will post each PR that is ready or needs a human, and the full report when the shift ends \(Tue 22 Dec, 17:30\)\.$/);
    assert.ok(!server.posted.at(-1).includes('morning'));
    server.say('until 18:00');
    await crew.tick();
    assert.equal(server.posted.at(-1), 'End time changed from 17:30 to 18:00: ends Tue 22 Dec, 18:00. The full report now comes here when the shift ends (Tue 22 Dec, 18:00).');
  });

  const ends = [
    ['2026-12-23T06:30:00', 'Good morning'],
    ['2026-12-23T13:00:00', 'Good afternoon'],
    ['2026-12-23T17:00:00', 'Good evening'],
    ['2026-12-23T23:30:00', 'Hello'],
  ];
  for (const [end, greeting] of ends) {
    it(`kill and restart never post the "${greeting}" report twice`, async () => {
      const server = fakeDiscord();
      const first = crewAt(server, at('2026-12-22T22:00:00'));
      await first.crew.setup();
      await first.crew.tick();
      server.say('start');
      await first.crew.tick();
      const shiftId = first.runs[0].shiftId;
      // The shift ends (stops early) at `end`; a progress post is in the channel too.
      first.set(at(end));
      server.say('report');
      await first.crew.tick();
      assert.match(server.posted.at(-1), /^Progress so far/);
      await writeJsonAtomic(nightPath(), { night: '2026-12-22', shiftId, shiftEndAt: at(end), until: end.slice(11, 16), repos: ['leasot'], fixesUsed: 0, scouted: true, endedAt: at(end) });
      first.runs[0].finish(0);
      await first.crew.shiftDone();
      await first.crew.tick();
      const reports = () => server.posted.filter(isReportOpening);
      assert.equal(reports().length, 1);
      assert.ok(reports()[0].includes(` **${greeting}! The night crew is clocking out.**\n`), reports()[0]);

      // Killed between the post and saving "sent": the restart finds it in the channel.
      const saved = await readJson(crewPath());
      saved.shift.posted.report = 'sending';
      await writeJsonAtomic(crewPath(), saved);
      const second = crewAt(server, at(end) + 60_000);
      await second.crew.setup();
      await second.crew.tick();
      await second.crew.tick();
      assert.equal(reports().length, 1, 'never twice');
      assert.equal((await readJson(crewPath())).shift.posted.report, 'sent');

      // `report` reposts it as "Last report", which is never taken for a new one.
      server.say('report');
      await second.crew.tick();
      assert.match(server.posted.at(-1), new RegExp(`^Last report \\(posted [^)]+\\):\\n\\S+ \\*\\*${greeting}! The night crew`));
      assert.equal(reports().length, 1);
    });
  }

  it('a report posted with the old "Good morning. Night shift" opening is found too', async () => {
    const server = fakeDiscord();
    const first = crewAt(server, at('2026-12-22T22:00:00'));
    await first.crew.setup();
    await first.crew.tick();
    server.say('start');
    await first.crew.tick();
    const saved = await readJson(crewPath());
    saved.shift.status = 'ended';
    saved.shift.posted = { ...saved.shift.posted, started: true, report: 'sending' };
    await writeJsonAtomic(crewPath(), saved);
    await writeJsonAtomic(nightPath(), { night: '2026-12-22', shiftId: saved.shift.id, shiftEndAt: at('2026-12-23T06:30:00'), endedAt: at('2026-12-23T06:30:00'), repos: ['leasot'] });
    server.say('Good morning. Night shift 22:00 → 06:30, 1 repo.', BOT);
    const before = server.posted.length;
    const second = crewAt(server, at('2026-12-23T07:00:00'));
    await second.crew.setup();
    await second.crew.tick();
    assert.equal(server.posted.length, before, 'nothing posted again');
    assert.equal((await readJson(crewPath())).shift.posted.report, 'sent');
  });
});
