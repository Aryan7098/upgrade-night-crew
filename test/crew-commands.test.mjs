// The `until`, `report` and `repos` Discord commands (src/crew.mjs).
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { computeFacts, renderTemplate } from '../src/agents/reporter.mjs';
import { createCrew, crewPath, crewSettings, endTimeProblem, HELP_TEXT, parseCommand, renderDiscordReport } from '../src/crew.mjs';
import { log } from '../src/log.mjs';
import { nightPath, runNight } from '../src/night.mjs';
import { appendLedger, checkpointPath, ledgerPath, queuePath, readJson, readLedger, writeJsonAtomic } from '../src/state.mjs';

const TOKEN = 'MTIzNDU2Nzg5.fake-bot-token.abcdefghijklmnop';
const CHANNEL = '111111111111111111';
const GUILD = '222222222222222222';
const ALICE = '333333333333333333';
const STRANGER = '444444444444444444';
const BOT = '555555555555555555';
const TARGETS = [
  { name: 'barrelsby', fork: 'me/barrelsby', defaultBranch: 'master' },
  { name: 'leasot', fork: 'me/leasot', defaultBranch: 'main' },
  { name: 'pino-caller', fork: 'me/pino-caller', defaultBranch: 'master' },
];
const ENV = { DISCORD_BOT_TOKEN: TOKEN, DISCORD_CHANNEL_ID: CHANNEL, DISCORD_GUILD_ID: GUILD, DISCORD_ALLOWED_USER_IDS: ALICE, GITHUB_TOKEN: 'x', SHIFT_END: '06:30' };
const NIGHT = '2026-12-22';
const at = (text) => Date.parse(text);
const LATER = new Date(at('2026-12-23T03:00:00')).toISOString();

let dir;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-cmds-'));
  process.env.NIGHT_SHIFT_STATE_DIR = path.join(dir, 'state');
  process.env.NIGHT_SHIFT_RUNS_DIR = path.join(dir, 'runs');
  process.env.NIGHT_SHIFT_QUIET = '1';
});
afterEach(async () => {
  delete process.env.NIGHT_SHIFT_STATE_DIR;
  delete process.env.NIGHT_SHIFT_RUNS_DIR;
  delete process.env.NIGHT_SHIFT_QUIET;
  await fs.rm(dir, { recursive: true, force: true });
});

function fakeDiscord() {
  const server = {
    messages: [],
    posted: [],
    nextId: 1000n,
    say(content, author = ALICE) {
      server.nextId += 1n;
      const id = `9${String(server.nextId).padStart(17, '0')}`;
      server.messages.push({ id, content, timestamp: 't', author: { id: author, username: 'u', bot: author === BOT }, attachments: [] });
      return id;
    },
  };
  const reply = (status, body) => ({ status, ok: status < 300, headers: { get: () => null }, text: async () => JSON.stringify(body) });
  server.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.includes('/guilds/')) return reply(200, [{ id: CHANNEL, name: 'night-shift', type: 0 }]);
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      server.posted.push(body.content);
      const id = server.say(body.content, BOT);
      return reply(200, server.messages.find((m) => m.id === id));
    }
    return reply(200, server.messages.toReversed().slice(0, Number(u.searchParams.get('limit') ?? 25)));
  };
  return server;
}

function newCrew(server, { startAt = at('2026-12-22T22:00:00'), makeShift } = {}) {
  let t = startAt;
  const clock = { now: () => t, advance: (ms) => (t += ms) };
  const runs = [];
  const runShift = makeShift ? makeShift(clock) : (opts) => new Promise((resolve) => runs.push({ ...opts, finish: resolve }));
  const crew = createCrew({ config: crewSettings(ENV), targets: TARGETS, fetch: server.fetch, runShift, now: clock.now, logger: (a, m) => log(a, m) });
  return { crew, runs, clock };
}

async function started(crew) {
  assert.equal((await crew.setup()).ok, true);
  await crew.tick();
}

async function waitFor(cond, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const last = (server) => server.posted.at(-1);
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
    assert.equal(last(server), 'End time changed from 06:00 to 00:30: ends Wed 23 Dec, 00:30. The current job finishes first, then the report follows here.');
    let saved = await readJson(crewPath());
    assert.equal(saved.shift.shiftEndAt, at('2026-12-23T00:30:00'));
    assert.equal(saved.shift.until, '00:30');
    server.say('until 23:35');
    await crew.tick();
    assert.match(last(server), /23:35 is only 5 minutes away: the end must be at least 10 minutes from now\. Nothing was changed\./);
    server.say('until 23:29');
    await crew.tick();
    assert.equal(last(server), 'End time changed from 00:30 to 23:29: ends Wed 23 Dec, 23:29.');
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
    assert.equal(last(server), 'End time changed from 06:30 to 22:15: ends Tue 22 Dec, 22:15. The current job finishes first, then the report follows here.');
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
    assert.equal(last(server), 'End time changed from 06:30 to 08:00: ends Wed 23 Dec, 08:00.');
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
  });

  it('while the loop sleeps: an earlier end ends the shift then, and the reports say so', async () => {
    const server = fakeDiscord();
    const s = stubOps([]);
    const { crew, clock } = newCrew(server, { makeShift: nightShift(s.ops) });
    await started(crew);
    server.say('start barrelsby');
    await crew.tick();
    await waitFor(async () => (await readJson(nightPath(), null))?.scouted === true);
    await pause(60);
    server.say('until 23:00');
    await crew.tick();
    assert.equal(last(server), 'End time changed from 06:30 to 23:00: ends Tue 22 Dec, 23:00. The current job finishes first, then the report follows here.');
    clock.advance(61 * 60_000);
    await crew.shiftDone();
    const meta = await readJson(nightPath());
    assert.ok(meta.endedAt >= at('2026-12-22T23:00:00') && meta.endedAt < at('2026-12-23T06:30:00'));
    await crew.tick();
    const morning = server.posted.find((p) => p.startsWith('Good morning.'));
    assert.match(morning, /End time changed from 06:30 to 23:00 at 22:00\./);
  });

  it('the markdown report shows the change too', () => {
    const facts = computeFacts({ night: NIGHT, date: NIGHT, logEvents: [{ ts: `${NIGHT}T23:40:00.000+00:00`, agent: 'crew', message: 'end time changed from 06:00 to 07:00 at 23:40 (user 1)' }] });
    assert.deepEqual(facts.endTimeChanges, [{ from: '06:00', to: '07:00', at: '23:40' }]);
    assert.match(renderTemplate(facts), /The end time changed from 06:00 to 07:00 at 23:40\./);
    assert.match(renderDiscordReport(facts), /End time changed from 06:00 to 07:00 at 23:40\./);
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
    assert.ok(!progress.includes('Good morning'));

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
    assert.equal(server.posted.filter((p) => p.startsWith('Good morning.')).length, 1, 'the "Progress so far" post was not taken for it');

    server.say('report');
    await second.crew.tick();
    assert.match(last(server), /^Last report \(posted [^)]+\):\nGood morning\./);
    assert.ok(last(server).length <= 2000);
    assert.equal(server.posted.filter((p) => p.startsWith('Good morning.')).length, 1);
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
