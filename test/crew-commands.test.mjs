// The `until`, `report` and `repos` Discord commands (src/crew.mjs).
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { describe, it } from 'node:test';

import { computeFacts, isReportOpening, renderTemplate } from '../src/agents/reporter.mjs';
import { crewPath, endLabel, endTimeProblem, HELP_TEXT, parseCommand, renderDiscordReport } from '../src/crew.mjs';
import { log } from '../src/log.mjs';
import { nightPath, runNight } from '../src/night.mjs';
import { appendLedger, checkpointPath, ledgerPath, queuePath, readJson, readLedger, writeJsonAtomic } from '../src/state.mjs';
import { BOT, fakeDiscord, last, newCrew, pause, started, STRANGER, THREE_REPOS as TARGETS, useTempDirs, waitFor } from './helpers/crew.mjs';

useTempDirs('night-crew-cmds-');
const NIGHT = '2026-12-22';
const at = (text) => Date.parse(text);
const LATER = new Date(at('2026-12-23T03:00:00')).toISOString();

const job = (n) => ({ id: `barrelsby#${n}@${'d'.repeat(7)}`, repo: 'barrelsby', upstreamPr: n, title: `bump ${n}`, packages: [], headSha: 'd'.repeat(40) });

/** Stub agents for the real night loop; the first queued job can be held in its CI wait. */
function stubOps(queue, { block = false } = {}) {
  const calls = [];
  const state = { waiting: false };
  let release;
  const held = new Promise((r) => {
    release = r;
  });
  const ops = {
    syncFork: async () => {},
    scout: async () => writeJsonAtomic(queuePath(), queue),
    prep: async (j) => {
      calls.push(`prep ${j.id}`);
      return { status: 'ready', branch: 'b', headSha: (j.base ? 'b' : 'd').repeat(40), pr: { number: 1, url: 'u' } };
    },
    waitForCi: async (j) => {
      if (block && j.id === queue[0]?.id) {
        state.waiting = true;
        await held;
      }
      return { conclusion: 'success', failedJobs: [], logExcerpt: '', runIds: [1] };
    },
    rerun: async () => ({ ok: true }),
    fix: async () => ({ status: 'gave-up' }),
    gate: async () => ({ status: 'passed', reasons: [], issues: [], prUrl: 'u' }),
  };
  return { ops, calls, state, release: () => release() };
}

/** crew's real shift (runNight) on the test clock; the crew's own wakeable sleep, cut to 20 ms. */
const nightShift = (ops) => (clock) => (opts) =>
  runNight({ ...opts, ops, now: clock.now, sleep: (ms) => opts.sleep(Math.min(ms, 20)), maxFixes: 25, retry: { maxAttempts: 1 }, reporter: async () => {}, logger: (a, m) => log(a, m) });

const ended = async () => Boolean((await readJson(nightPath(), null))?.endedAt);

/** After a test, also a failed one: move the clock past any end so the shift finishes and the process can exit. */
async function endShift(crew, clock) {
  clock.advance(48 * 60 * 60_000);
  await crew.shiftDone();
}

describe('crew: until', () => {
  it('parses strictly; help lists the new commands; too far is refused', () => {
    const names = TARGETS.map((t) => t.name);
    assert.deepEqual(parseCommand('until 07:00', names), { kind: 'until', until: { hour: 7, minute: 0 } });
    assert.deepEqual(parseCommand('UNTIL 7:05', names), { kind: 'until', until: { hour: 7, minute: 5 } });
    for (const bad of ['until', 'until 7xm', 'until 24:00', 'until 07:00 please', 'until ../x']) assert.equal(parseCommand(bad, names).kind, 'invalid', bad);
    assert.deepEqual(parseCommand('report', names), { kind: 'report' });
    assert.deepEqual(parseCommand('repos', names), { kind: 'repos' });
    assert.equal(parseCommand('repos leasot', names).kind, 'invalid');
    assert.equal(parseCommand('reports', names), null);
    assert.match(HELP_TEXT, /`until <time>`/);
    assert.match(HELP_TEXT, /`report`/);
    assert.match(HELP_TEXT, /`repos`/);
    const now = at('2026-12-22T22:00:00');
    assert.equal(endTimeProblem(now, now + 10 * 60_000), null);
    assert.match(endTimeProblem(now, now + 9 * 60_000), /at least 10 minutes/);
    assert.match(endTimeProblem(now, now + 25 * 60 * 60_000), /more than 24 hours away/);
  });

  it('with no shift running, says that `start until <time>` sets the time', async () => {
    const server = fakeDiscord();
    const { crew } = newCrew(server);
    await started(crew);
    server.say('until 07:00');
    await crew.tick();
    assert.equal(last(server), 'No shift is running. `start until <time>` (e.g. `start until 6:30`) sets the end time of a new shift.');
  });

  it('a time past midnight; too soon is refused; old and new times in the reply', async () => {
    const server = fakeDiscord();
    const { crew } = newCrew(server, { startAt: at('2026-12-22T23:30:00') });
    await started(crew);
    server.say('start until 06:00');
    await crew.tick();
    server.say('until 00:30');
    await crew.tick();
    assert.equal(last(server), 'End time changed from 06:00 to 00:30: ends Wed 23 Dec, 00:30. The current job finishes first, then the full report follows here.');
    let saved = await readJson(crewPath());
    assert.equal(saved.shift.shiftEndAt, at('2026-12-23T00:30:00'));
    assert.equal(saved.shift.until, '00:30');
    server.say('until 23:35');
    await crew.tick();
    assert.match(last(server), /23:35 is only 5 minutes away: the end must be at least 10 minutes from now\. Nothing was changed\./);
    server.say('until 23:29');
    await crew.tick();
    assert.equal(last(server), 'End time changed from 00:30 to 23:29: ends Wed 23 Dec, 23:29. The full report now comes here when the shift ends (Wed 23 Dec, 23:29).');
    saved = await readJson(crewPath());
    assert.equal(saved.shift.shiftEndAt, at('2026-12-23T23:29:00'));
    assert.deepEqual(saved.shift.endChanges.map((c) => `${c.from}>${c.to}@${c.at}`), ['06:00>00:30@23:30', '00:30>23:29@23:30']);
  });

  it('a kill right after the change keeps the new time: crew.json wins over night.json', async () => {
    const server = fakeDiscord();
    const first = newCrew(server);
    await started(first.crew);
    server.say('start');
    await first.crew.tick();
    const shiftId = first.runs[0].shiftId;
    const old = { night: NIGHT, shiftId, shiftEndAt: at('2026-12-23T06:30:00'), until: '06:30', fixesUsed: 0, scouted: true };
    await writeJsonAtomic(nightPath(), old);
    server.say('until 07:00');
    await first.crew.tick();
    assert.equal((await readJson(nightPath())).until, '07:00', 'both files get the new time');
    // Killed between the two writes: night.json still has the old time.
    await writeJsonAtomic(nightPath(), old);

    const second = newCrew(server);
    await second.crew.setup();
    const meta = await readJson(nightPath());
    assert.equal(meta.shiftEndAt, at('2026-12-23T07:00:00'));
    assert.equal(meta.until, '07:00');
    assert.equal(second.runs[0].shiftEndAt, at('2026-12-23T07:00:00'));
    assert.equal(second.runs[0].endTime().until, '07:00');
    await second.crew.tick();
    assert.equal(server.posted.filter((p) => p.startsWith('End time changed')).length, 1, 'the until message is not run twice');
  });

  it('while a job runs: an earlier end lets the job finish and starts no new one', async () => {
    const server = fakeDiscord();
    const queue = [job(1), job(2)];
    const s = stubOps(queue, { block: true });
    const { crew, clock } = newCrew(server, { makeShift: nightShift(s.ops) });
    await started(crew);
    server.say('start barrelsby');
    await crew.tick();
    await waitFor(() => s.state.waiting);
    server.say('until 22:15');
    await crew.tick();
    assert.equal(last(server), 'End time changed from 06:30 to 22:15: ends Tue 22 Dec, 22:15. The current job finishes first, then the full report follows here.');
    const meta = await readJson(nightPath());
    assert.equal(meta.shiftEndAt, at('2026-12-22T22:15:00'), 'night.json at once');
    clock.advance(20 * 60_000);
    s.release();
    await crew.shiftDone();
    assert.ok(s.calls.includes(`prep ${queue[0].id}`));
    assert.ok(!s.calls.includes(`prep ${queue[1].id}`), 'no new job after the earlier end');
    assert.equal((await readLedger()).find((e) => e.id === queue[0].id)?.status, 'passed', 'the running job finished');
    assert.ok(await ended());
  });

  it('while a job runs: a later end keeps the queue and the watch going until the new time', async () => {
    const server = fakeDiscord();
    const queue = [job(1), job(2)];
    const s = stubOps(queue, { block: true });
    const { crew, clock } = newCrew(server, { makeShift: nightShift(s.ops) });
    await started(crew);
    server.say('start barrelsby');
    await crew.tick();
    await waitFor(() => s.state.waiting);
    server.say('until 08:00');
    await crew.tick();
    assert.equal(last(server), 'End time changed from 06:30 to 08:00: ends Wed 23 Dec, 08:00. The full report now comes here when the shift ends (Wed 23 Dec, 08:00).');
    assert.equal((await readJson(nightPath())).until, '08:00');
    s.release();
    await waitFor(() => s.calls.includes(`prep ${queue[1].id}`));
    clock.advance(9 * 60 * 60_000); // 07:00: past the old end, before the new one
    await pause(150);
    assert.equal(await ended(), false, 'still running after the old end');
    clock.advance(65 * 60_000);
    await crew.shiftDone();
    assert.ok(await ended());
  });

  it('while the loop sleeps: a later end is followed without a restart', async () => {
    const server = fakeDiscord();
    const s = stubOps([]);
    const { crew, clock } = newCrew(server, { makeShift: nightShift(s.ops) });
    try {
      await started(crew);
      server.say('start barrelsby');
      await crew.tick();
      await waitFor(async () => (await readJson(nightPath(), null))?.scouted === true);
      await pause(60);
      server.say('until 07:00');
      await crew.tick();
      assert.equal((await readJson(nightPath())).shiftEndAt, at('2026-12-23T07:00:00'));
      clock.advance((8 * 60 + 40) * 60_000); // 06:40
      await pause(150);
      assert.equal(await ended(), false);
      clock.advance(25 * 60_000);
      await crew.shiftDone();
      assert.ok(await ended());
    } finally {
      await endShift(crew, clock);
    }
  });

  it('syncEnd waits for a night.json write of the same end time that is still on its way', async (t) => {
    const t0 = at('2026-12-22T22:00:00');
    const want = { shiftEndAt: t0 + 60 * 60_000, until: '23:00', endChanges: [] };
    const control = {};
    let wake = null;
    let stop = false;
    const s = stubOps([]);
    const night = runNight({
      targets: [TARGETS[0]],
      ops: s.ops,
      now: () => t0,
      shiftEndAt: want.shiftEndAt,
      endTime: () => want,
      control,
      shouldStop: () => (stop ? 'test over' : null),
      sleep: () =>
        new Promise((resolve) => {
          wake = resolve;
        }),
      maxFixes: 25,
      retry: { maxAttempts: 1 },
      reporter: async () => {},
      logger: () => {},
    });
    let gateOpen;
    const gate = new Promise((resolve) => {
      gateOpen = resolve;
    });
    try {
      await waitFor(() => wake !== null);
      // From here every night.json rename waits for the gate.
      let renameStarted;
      const started_ = new Promise((resolve) => {
        renameStarted = resolve;
      });
      const rename = fs.rename.bind(fs);
      t.mock.method(fs, 'rename', async (from, to) => {
        if (String(to).endsWith('night.json')) {
          renameStarted();
          await gate;
        }
        return rename(from, to);
      });
      // The loop's own syncEnd takes the new end into meta and starts writing it.
      want.shiftEndAt = t0 + 2 * 60 * 60_000;
      want.until = '00:00';
      const w = wake;
      wake = null;
      w();
      await started_;
      // crew's syncEnd now finds the same end in meta: it must wait for that write.
      let done = false;
      const crewSync = control.syncEnd().then(() => {
        done = true;
      });
      await pause(20);
      assert.equal(done, false, 'returned before night.json was saved');
      gateOpen();
      await crewSync;
      assert.equal((await readJson(nightPath())).shiftEndAt, want.shiftEndAt);
    } finally {
      // The loop checks shouldStop right before every sleep; one already sleeping is woken.
      gateOpen();
      stop = true;
      wake?.();
      await night;
    }
  });

  it('while the loop sleeps: an earlier end ends the shift then, and the reports say so', async () => {
    // The report keeps log lines from the shift's start on, and log lines carry the real
    // time, so this clock starts at the real time (on a whole minute).
    const t0 = Math.floor(Date.now() / 60_000) * 60_000;
    const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
    const planned = t0 + 8 * 60 * 60_000;
    const earlier = t0 + 60 * 60_000;
    const server = fakeDiscord();
    const s = stubOps([]);
    const { crew, clock } = newCrew(server, { startAt: t0, makeShift: nightShift(s.ops) });
    try {
      await started(crew);
      server.say(`start barrelsby until ${hhmm(planned)}`);
      await crew.tick();
      await waitFor(async () => (await readJson(nightPath(), null))?.scouted === true);
      await pause(60);
      server.say(`until ${hhmm(earlier)}`);
      await crew.tick();
      assert.equal(last(server), `End time changed from ${hhmm(planned)} to ${hhmm(earlier)}: ends ${endLabel(earlier)}. The current job finishes first, then the full report follows here.`);
      clock.advance(61 * 60_000);
      await crew.shiftDone();
      const meta = await readJson(nightPath());
      assert.ok(meta.endedAt >= earlier && meta.endedAt < planned);
      await crew.tick();
      const morning = server.posted.find((p) => isReportOpening(p));
      assert.match(morning, new RegExp(`End time moved from ${hhmm(planned)} to ${hhmm(earlier)} at ${hhmm(t0)}\\.`));
    } finally {
      await endShift(crew, clock);
    }
  });

  it('the markdown report shows the change too', () => {
    const facts = computeFacts({ night: NIGHT, date: NIGHT, logEvents: [{ ts: `${NIGHT}T23:40:00.000+00:00`, agent: 'crew', message: 'end time changed from 06:00 to 07:00 at 23:40 (user 1)' }] });
    assert.deepEqual(facts.endTimeChanges, [{ from: '06:00', to: '07:00', at: '23:40' }]);
    assert.match(renderTemplate(facts), /The end time changed from 06:00 to 07:00 at 23:40\./);
    assert.match(renderDiscordReport(facts), /⏰ End time moved from 06:00 to 07:00 at 23:40\./);
  });
});

describe('crew: report', () => {
  it('before any shift, during one ("Progress so far"), and after ("Last report"); progress never counts as the morning report', async () => {
    const server = fakeDiscord();
    const first = newCrew(server);
    await started(first.crew);
    server.say('report');
    await first.crew.tick();
    assert.equal(last(server), 'There is no finished report yet. `start` begins a shift.');

    server.say('start barrelsby');
    await first.crew.tick();
    const shiftId = first.runs[0].shiftId;
    await writeJsonAtomic(nightPath(), { night: NIGHT, shiftId, shiftEndAt: at('2026-12-23T06:30:00'), until: '06:30', repos: ['barrelsby'], fixesUsed: 1, scouted: true });
    await appendLedger({ id: 'barrelsby#700@abc', status: 'passed', night: NIGHT, prUrl: 'https://github.com/me/barrelsby/pull/10', at: LATER });
    server.say('report');
    await first.crew.tick();
    const progress = server.posted.find((p) => p.startsWith('Progress so far'));
    assert.match(progress, /^Progress so far: shift started [^,]+, ends 06:30, 1 repo\./);
    assert.match(progress, /Ready for review \(1\):\n- barrelsby#700@abc https:\/\/github\.com\/me\/barrelsby\/pull\/10/);
    assert.match(progress, /Hours so far:/);
    assert.ok(!isReportOpening(progress));

    // The shift ends; crew is killed while the morning report goes out.
    await writeJsonAtomic(nightPath(), { ...(await readJson(nightPath())), endedAt: at('2026-12-23T06:30:00') });
    first.runs[0].finish(0);
    await first.crew.shiftDone();
    const saved = await readJson(crewPath());
    saved.shift.posted.report = 'sending';
    await writeJsonAtomic(crewPath(), saved);
    const second = newCrew(server);
    await second.crew.setup();
    await second.crew.tick();
    assert.equal(server.posted.filter((p) => isReportOpening(p)).length, 1, 'the "Progress so far" post was not taken for it');

    server.say('report');
    await second.crew.tick();
    assert.match(last(server), /^Last report \(posted [^)]+\):\n\S+ \*\*(?:Good (?:morning|afternoon|evening)|Hello)! The night crew is clocking out\.\*\*/);
    assert.ok(last(server).length <= 2000);
    assert.equal(server.posted.filter((p) => isReportOpening(p)).length, 1);
  });
});

describe('crew: repos', () => {
  it('just the names with no shift; each repo\'s state during one', async () => {
    const server = fakeDiscord();
    const { crew } = newCrew(server);
    await started(crew);
    server.say('repos');
    await crew.tick();
    assert.equal(last(server), 'Repos in targets.json: barrelsby, leasot, pino-caller. No shift is running.');

    server.say('start barrelsby leasot');
    await crew.tick();
    const shiftId = crew.state.shift.id;
    await writeJsonAtomic(nightPath(), { night: NIGHT, shiftId, shiftEndAt: at('2026-12-23T06:30:00'), until: '06:30', scouted: true, fixesUsed: 0 });
    await writeJsonAtomic(queuePath(), []);
    await writeJsonAtomic(checkpointPath(), { jobId: `barrelsby#base@${NIGHT}` });
    await appendLedger({ id: `leasot#base@${NIGHT}`, status: 'healthy', night: NIGHT, at: LATER });
    await appendLedger({ id: 'leasot#800@abc', status: 'passed', night: NIGHT, at: LATER });
    const ask = async () => {
      server.say('repos');
      await crew.tick();
      return server.posted.findLast((p) => p.startsWith('Repos in'));
    };
    let text = await ask();
    assert.match(text, /^Repos in this shift \(ends 06:30\):/);
    assert.match(text, /- barrelsby: base check/);
    assert.match(text, /- leasot: done \(1 ready\)/);
    assert.match(text, /- pino-caller: not in this shift/);

    await fs.rm(checkpointPath());
    assert.match(await ask(), /- barrelsby: waiting\n/);

    await appendLedger({ id: `barrelsby#base@${NIGHT}`, status: 'healthy', night: NIGHT, at: LATER });
    await writeJsonAtomic(queuePath(), [{ id: 'barrelsby#701@xyz', repo: 'barrelsby' }]);
    assert.match(await ask(), /- barrelsby: waiting \(1 queued\)/);

    await writeJsonAtomic(checkpointPath(), { jobId: 'barrelsby#701@xyz' });
    assert.match(await ask(), /- barrelsby: working on barrelsby#701@xyz/);

    await appendLedger({ id: `leasot#base@${NIGHT}`, status: 'base-broken', night: NIGHT, at: LATER });
    assert.match(await ask(), /- leasot: skipped \(base CI base-broken\)/);
  });
});

describe('crew: the new commands and strangers', () => {
  it('until, report and repos from a stranger or a bot are ignored', async () => {
    const server = fakeDiscord();
    const { crew } = newCrew(server);
    await started(crew);
    server.say('start');
    await crew.tick();
    const before = server.posted.length;
    for (const who of [STRANGER, BOT]) for (const text of ['until 07:00', 'report', 'repos']) server.say(text, who);
    await crew.tick();
    assert.equal(server.posted.length, before);
    assert.equal((await readJson(crewPath())).shift.until, '06:30');
    assert.ok(!(await fs.readFile(ledgerPath(), 'utf8').catch(() => '')).includes('until'));
  });
});
