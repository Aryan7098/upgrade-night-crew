import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { fileURLToPath } from 'node:url';

import { applyDemoEnv, createCrew, crewPath, crewSettings, parseCommand, renderDiscordReport, STOP_REASON } from '../src/crew.mjs';
import { DEMO_TARGET, prepareDemoShift, runDemoShift } from '../src/demo.mjs';
import { createDiscord } from '../src/discord.mjs';
import { redact, registerSecret } from '../src/env.mjs';
import { localDate, log } from '../src/log.mjs';
import { nightPath, runNight } from '../src/night.mjs';
import { appendLedger, queuePath, readJson, writeJsonAtomic } from '../src/state.mjs';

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
const ENV = {
  DISCORD_BOT_TOKEN: TOKEN,
  DISCORD_CHANNEL_ID: CHANNEL,
  DISCORD_GUILD_ID: GUILD,
  DISCORD_ALLOWED_USER_IDS: ALICE,
  GITHUB_TOKEN: 'ghp_not_a_real_token_123',
  SHIFT_END: '06:30',
};

let dir;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-crew-'));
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

// ---------------------------------------------------------------------------
// A fake Discord behind fetch: one channel, one server, a switch for outages.

function fakeDiscord() {
  const server = {
    messages: [], // oldest first
    posted: [],
    requests: [],
    mode: 'ok', // ok | down | 401 | 403 | 404 | 429 | 503
    listMode: 'ok',
    nextId: 1000n,
    channelName: 'night-shift',
    say(content, author = ALICE, extra = {}) {
      server.nextId += 1n;
      const id = `9${String(server.nextId).padStart(17, '0')}`;
      server.messages.push({ id, content, timestamp: new Date().toISOString(), author: { id: author, username: 'someone', bot: author === BOT }, attachments: [], ...extra });
      return id;
    },
  };
  const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, headers: { get: () => null }, text: async () => JSON.stringify(body) });
  server.fetch = async (url, init) => {
    server.requests.push({ url, method: init.method, auth: init.headers.Authorization });
    const u = new URL(url);
    const isList = u.pathname.endsWith('/channels') && u.pathname.includes('/guilds/');
    const mode = isList && server.listMode !== 'ok' ? server.listMode : server.mode;
    if (mode === 'down') throw new TypeError('fetch failed');
    if (mode !== 'ok') return reply(Number(mode), { message: 'nope', code: 50001, retry_after: 1 });
    if (isList) return reply(200, [{ id: CHANNEL, name: server.channelName, type: 0 }, { id: '666666666666666666', name: 'general', type: 0 }]);
    const m = /\/channels\/(\d+)\/messages$/.exec(u.pathname);
    if (!m) return reply(404, { message: 'unknown', code: 0 });
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      server.posted.push({ channelId: m[1], content: body.content });
      const id = server.say(body.content, BOT);
      return reply(200, server.messages.find((x) => x.id === id));
    }
    const limit = Number(u.searchParams.get('limit') ?? 25);
    return reply(200, server.messages.toReversed().slice(0, limit));
  };
  return server;
}

function newCrew(server, extra = {}) {
  const logs = [];
  const runs = [];
  let t = extra.startAt ?? Date.parse('2026-12-22T22:00:00');
  const clock = {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
  const runShift =
    extra.runShift ??
    ((opts) =>
      new Promise((resolve) => {
        runs.push({ ...opts, finish: resolve });
      }));
  const crew = createCrew({
    config: crewSettings({ ...ENV, ...extra.env }),
    targets: TARGETS,
    fetch: server.fetch,
    runShift,
    now: clock.now,
    logger: (agent, message) => {
      logs.push(`${agent} ${message}`);
      log(agent, message);
    },
  });
  return { crew, logs, runs, clock };
}

/** What a finished crew shift leaves in state/: night.json, ledger, a job state file. */
async function finishedShift(shiftId, { ready = 1, human = 1, failed = 1, ended = Date.now() } = {}) {
  const night = localDate(new Date(ended));
  await writeJsonAtomic(nightPath(), { night, shiftEndAt: ended, scouted: true, fixesUsed: 2, repos: ['barrelsby', 'leasot'], until: '06:30', shiftId, endedAt: ended });
  const at = new Date(Date.parse('2026-12-22T23:00:00')).toISOString();
  for (let i = 0; i < ready; i++) await appendLedger({ id: `barrelsby#${700 + i}@abc${i}`, status: 'passed', night, prUrl: `https://github.com/me/barrelsby/pull/${10 + i}`, at });
  for (let i = 0; i < human; i++) await appendLedger({ id: `leasot#${800 + i}@def${i}`, status: 'needs-human', reason: 'drops Node 18 support', night, prUrl: `https://github.com/me/leasot/pull/${20 + i}`, at });
  for (let i = 0; i < failed; i++) await appendLedger({ id: `leasot#${900 + i}@fed${i}`, status: 'gave-up', reason: 'the test still fails after 3 attempts', night, at });
  await writeJsonAtomic(path.join(process.env.NIGHT_SHIFT_STATE_DIR, 'upgrade-barrelsby-700.json'), {
    name: 'barrelsby',
    upstreamPr: 700,
    attempts: [
      { attempt: 1, status: 'pushed', costUsd: 0.5 },
      { attempt: 2, status: 'pushed', costUsd: 0.25 },
    ],
    reviews: [{ status: 'approved', costUsd: 0.1 }],
  });
  const runDir = path.join(process.env.NIGHT_SHIFT_RUNS_DIR, night);
  await fs.mkdir(runDir, { recursive: true });
  const start = new Date(ended - (7 * 60 + 30) * 60_000).toISOString();
  await fs.writeFile(path.join(runDir, 'night.log.jsonl'), `${JSON.stringify({ ts: start, agent: 'night', message: 'shift started' })}\n`);
}

async function started(server, crew) {
  const check = await crew.setup();
  assert.equal(check.ok, true, JSON.stringify(check));
  await crew.tick(); // the first poll only notes where the channel is
}

const posts = (server) => server.posted.map((p) => p.content);

// ---------------------------------------------------------------------------

describe('crew: commands', () => {
  it('parses start, status, stop and help, and gives the valid choices for a bad repo or time', () => {
    const names = TARGETS.map((t) => t.name);
    assert.deepEqual(parseCommand('start', names), { kind: 'start', repos: names, until: null });
    assert.deepEqual(parseCommand('  START Leasot barrelsby until 5:45 ', names), { kind: 'start', repos: ['barrelsby', 'leasot'], until: { hour: 5, minute: 45 } });
    assert.deepEqual(parseCommand('status', names), { kind: 'status' });
    assert.deepEqual(parseCommand('stop', names), { kind: 'stop' });
    assert.deepEqual(parseCommand('help', names), { kind: 'help' });
    assert.equal(parseCommand('good night everyone', names), null);
    const unknown = parseCommand('start leasot ../../etc', names);
    assert.equal(unknown.kind, 'invalid');
    assert.match(unknown.reply, /Valid repos: barrelsby, leasot, pino-caller/);
    assert.ok(!unknown.reply.includes('etc'), 'the message text is not echoed');
    assert.equal(parseCommand('start until 25:00', names).kind, 'invalid');
    assert.equal(parseCommand('start until 06:30 leasot', names).kind, 'invalid');
    assert.equal(parseCommand('stop now; rm -rf /', names).kind, 'invalid');
  });

  it('start runs the shift with the chosen repos and end time, posts it, and saves the choices', async () => {
    const server = fakeDiscord();
    server.say('start from yesterday'); // history: ignored on the very first start
    const { crew, runs } = newCrew(server);
    await started(server, crew);
    assert.equal(runs.length, 0, 'an old message is not a command');

    const id = server.say('start leasot barrelsby until 05:15');
    await crew.tick();
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].targets.map((t) => t.name), ['barrelsby', 'leasot']);
    assert.equal(new Date(runs[0].shiftEndAt).toTimeString().slice(0, 5), '05:15');
    assert.equal(runs[0].shiftId, `crew-${id}`);
    const saved = await readJson(crewPath());
    assert.equal(saved.lastMessageId, id);
    assert.deepEqual(saved.shift.repos, ['barrelsby', 'leasot']);
    assert.equal(saved.shift.until, '05:15');
    assert.match(posts(server).at(-1), /Shift started on 2 repos \(barrelsby, leasot\), ends \w{3} \d{1,2} \w{3}, 05:15\./);
    assert.ok(server.posted.every((p) => p.channelId === CHANNEL));
  });

  it('start with nothing after it takes every repo and SHIFT_END', async () => {
    const server = fakeDiscord();
    const { crew, runs } = newCrew(server);
    await started(server, crew);
    server.say('start');
    await crew.tick();
    assert.deepEqual(runs[0].targets.map((t) => t.name), TARGETS.map((t) => t.name));
    assert.equal(new Date(runs[0].shiftEndAt).toTimeString().slice(0, 5), '06:30');
  });

  it('the shift state in night.json records the repos and the end time (real runNight)', async () => {
    const server = fakeDiscord();
    const ops = {
      syncFork: async () => {},
      scout: async () => writeJsonAtomic(queuePath(), []),
      prep: async () => ({ status: 'ready', branch: 'b', headSha: 'b'.repeat(40), pr: { number: 1, url: 'u' } }),
      waitForCi: async () => ({ conclusion: 'success', failedJobs: [], logExcerpt: '', runIds: [1] }),
      rerun: async () => ({ ok: true }),
      fix: async () => ({ status: 'gave-up' }),
      gate: async () => ({ status: 'passed', reasons: [], issues: [], prUrl: 'u' }),
    };
    const nightLogs = [];
    const { crew } = newCrew(server, {
      startAt: Date.now(),
      runShift: (opts) => runNight({ ...opts, ops, maxFixes: 25, retry: { maxAttempts: 1 }, reporter: async () => {}, logger: (a, m) => nightLogs.push(`${a} ${m}`) }),
    });
    await started(server, crew);
    server.say('start pino-caller');
    await crew.tick();
    // The shift now sleeps until its end time; stop wakes it.
    for (let i = 0; i < 50 && !(await readJson(nightPath(), null)); i++) await new Promise((r) => setTimeout(r, 20));
    server.say('stop');
    await crew.tick();
    await crew.shiftDone();
    const meta = await readJson(nightPath());
    assert.deepEqual(meta.repos, ['pino-caller']);
    assert.equal(meta.until, '06:30');
    assert.equal(meta.shiftId, crew.state.shift.id);
    assert.equal(meta.stopped.reason, STOP_REASON);
    assert.ok(nightLogs.some((l) => l.includes(`shift stopped at`) && l.includes(STOP_REASON)), nightLogs.join('\n'));
    await crew.tick();
    assert.ok(posts(server).some((p) => p.startsWith('Good morning.')), posts(server).join('\n---\n'));
    assert.match(posts(server).find((p) => p.startsWith('Good morning.')), /Stopped early at \d\d:\d\d: stop asked in Discord/);
  });

  it('status, stop and help answer in the channel', async () => {
    const server = fakeDiscord();
    const { crew, runs } = newCrew(server);
    await started(server, crew);
    server.say('status');
    await crew.tick();
    assert.match(posts(server).at(-1), /No shift is running/);
    server.say('help');
    await crew.tick();
    assert.match(posts(server).at(-1), /start \[repo \.\.\.\] \[until <time>\]/);

    server.say('start leasot until 04:00');
    await crew.tick();
    const night = localDate();
    await writeJsonAtomic(nightPath(), { night, shiftEndAt: runs[0].shiftEndAt, fixesUsed: 3, repos: ['leasot'], until: '04:00', shiftId: runs[0].shiftId });
    await writeJsonAtomic(path.join(process.env.NIGHT_SHIFT_STATE_DIR, 'checkpoint.json'), { jobId: 'leasot#812@aaa' });
    await appendLedger({ id: 'leasot#base@x', status: 'healthy', night, at: new Date(Date.now() + 1000).toISOString() });
    await appendLedger({ id: 'leasot#800@bbb', status: 'waiting', night, at: new Date(Date.now() + 1000).toISOString() });
    // The crew clock is at 22:00 on 2026-12-22; make the shift start before these entries.
    crew.state.shift.startedAt = 0;
    server.say('status');
    await crew.tick();
    const status = posts(server).at(-1);
    assert.match(status, /Shift running on 1 repo \(leasot\), ends 04:00/);
    assert.match(status, /working on leasot#812@aaa/);
    assert.match(status, /1 waiting on a gate/);
    assert.match(status, /Waiting gates: leasot#800@bbb/);

    server.say('stop');
    await crew.tick();
    assert.match(posts(server).at(-1), /Stopping: the current job finishes/);
    assert.equal(runs[0].shouldStop(), STOP_REASON);
    assert.equal((await readJson(crewPath())).shift.stopRequested, true);
  });

  it('a stranger and a bot are ignored', async () => {
    const server = fakeDiscord();
    const { crew, runs, logs } = newCrew(server);
    await started(server, crew);
    server.say('start', STRANGER);
    server.say('start', BOT);
    server.say('help', STRANGER);
    await crew.tick();
    assert.equal(runs.length, 0);
    assert.equal(server.posted.length, 0, 'no answer to either');
    assert.equal(logs.filter((l) => l.includes(`user ${STRANGER}`)).length, 1, 'a stranger is logged once');
    assert.equal((await readJson(crewPath())).lastMessageId, server.messages.at(-1).id);
  });

  it('an unknown repo gets the valid choices and starts nothing', async () => {
    const server = fakeDiscord();
    const { crew, runs } = newCrew(server);
    await started(server, crew);
    server.say('start leasot nosuchrepo');
    await crew.tick();
    assert.equal(runs.length, 0);
    assert.match(posts(server).at(-1), /Unknown repo\. Valid repos: barrelsby, leasot, pino-caller.*Nothing was started/);
    server.say('start until 13pm');
    await crew.tick();
    assert.equal(runs.length, 0);
    assert.match(posts(server).at(-1), /until <time>/);
  });

  it('a second start during a shift starts nothing', async () => {
    const server = fakeDiscord();
    const { crew, runs } = newCrew(server);
    await started(server, crew);
    server.say('start leasot');
    await crew.tick();
    server.say('start barrelsby');
    await crew.tick();
    assert.equal(runs.length, 1);
    assert.match(posts(server).at(-1), /A shift is already running \(ends 06:30\)/);
    assert.deepEqual((await readJson(crewPath())).shift.repos, ['leasot']);
  });
});

describe('crew: restarts, outages and the report', () => {
  it('kill and resume: the shift is picked up again, no message runs twice, the report goes out once', async () => {
    const server = fakeDiscord();
    const first = newCrew(server);
    await started(server, first.crew);
    server.say('start barrelsby leasot until 06:30');
    await first.crew.tick();
    assert.equal(first.runs.length, 1);
    const shiftId = first.runs[0].shiftId;
    // Killed here: the first crew is gone, its shift promise never settles.

    const second = newCrew(server);
    await second.crew.setup();
    assert.equal(second.runs.length, 1, 'the unfinished shift is resumed by itself');
    assert.equal(second.runs[0].shiftId, shiftId, 'the same shift, so night.mjs resumes it');
    assert.deepEqual(second.runs[0].targets.map((t) => t.name), ['barrelsby', 'leasot']);
    await second.crew.tick();
    assert.equal(second.runs.length, 1, 'the start message is not run again');
    assert.equal(posts(server).filter((p) => p.startsWith('🌙 Shift started')).length, 1);

    await finishedShift(shiftId);
    second.runs[0].finish(0);
    await second.crew.shiftDone();
    await second.crew.tick();
    const reports = posts(server).filter((p) => p.startsWith('Good morning.'));
    assert.equal(reports.length, 1);

    // Killed again after the report: a third start posts nothing more and runs nothing.
    const third = newCrew(server);
    await third.crew.setup();
    await third.crew.tick();
    await third.crew.tick();
    assert.equal(third.runs.length, 0);
    assert.equal(posts(server).filter((p) => p.startsWith('Good morning.')).length, 1, 'never twice');
  });

  it('a kill while the report was going out: the report found in the channel is not sent again', async () => {
    const server = fakeDiscord();
    const { crew, runs } = newCrew(server);
    await started(server, crew);
    server.say('start');
    await crew.tick();
    await finishedShift(runs[0].shiftId);
    runs[0].finish(0);
    await crew.shiftDone();
    await crew.tick();
    assert.equal(posts(server).filter((p) => p.startsWith('Good morning.')).length, 1);
    // As if killed between the post and saving "sent".
    const saved = await readJson(crewPath());
    saved.shift.posted.report = 'sending';
    await writeJsonAtomic(crewPath(), saved);
    const again = newCrew(server);
    await again.crew.setup();
    await again.crew.tick();
    assert.equal(posts(server).filter((p) => p.startsWith('Good morning.')).length, 1);
    assert.equal((await readJson(crewPath())).shift.posted.report, 'sent');
  });

  it('Discord down during a shift: the shift goes on, it is logged once, the posts follow later', async () => {
    const server = fakeDiscord();
    const { crew, runs, logs, clock } = newCrew(server);
    await started(server, crew);
    server.say('start leasot');
    await crew.tick();
    server.mode = 'down';
    for (let i = 0; i < 5; i++) {
      clock.advance(10 * 60_000);
      assert.equal(await crew.tick(), false);
    }
    assert.equal(logs.filter((l) => l.includes('Discord is not reachable')).length, 1, logs.join('\n'));
    // The shift itself never waited on Discord: it finishes while Discord is still down.
    await finishedShift(runs[0].shiftId);
    runs[0].finish(0);
    await crew.shiftDone();
    clock.advance(10 * 60_000);
    await crew.tick();
    server.mode = '429';
    clock.advance(10 * 60_000);
    await crew.tick();
    assert.equal(posts(server).filter((p) => p.startsWith('Good morning.')).length, 0);
    server.mode = 'ok';
    clock.advance(10 * 60_000);
    await crew.tick();
    assert.ok(logs.some((l) => l.includes('Discord is reachable again')));
    assert.equal(posts(server).filter((p) => p.startsWith('Good morning.')).length, 1);
    assert.equal(posts(server).filter((p) => p.startsWith('✅ Ready for review: barrelsby#700')).length, 1);
    assert.equal(posts(server).filter((p) => p.startsWith('🙋 Needs a human: leasot#800')).length, 1);
    await crew.tick();
    assert.equal(server.posted.filter((p) => p.content.startsWith('✅') || p.content.startsWith('🙋')).length, 2, 'each PR once');
  });

  it('Discord down at start does not keep a resumed shift from running', async () => {
    const server = fakeDiscord();
    const first = newCrew(server);
    await started(server, first.crew);
    server.say('start');
    await first.crew.tick();
    server.mode = 'down';
    const second = newCrew(server);
    const check = await second.crew.setup();
    assert.equal(check.ok, true);
    assert.equal(check.pending, true);
    assert.equal(second.runs.length, 1, 'resumed although Discord is down');
  });

  it('the report: ready PRs with links first, then needs a human, then failed, then hours, sessions and cost; under 2000', async () => {
    const server = fakeDiscord();
    const { crew, runs } = newCrew(server);
    await started(server, crew);
    server.say('start');
    await crew.tick();
    await finishedShift(runs[0].shiftId, { ready: 40, human: 40, failed: 40 });
    runs[0].finish(0);
    await crew.shiftDone();
    await crew.tick();
    const report = posts(server).find((p) => p.startsWith('Good morning.'));
    assert.ok(report.length < 2000, `${report.length} characters`);
    const ready = report.indexOf('Ready for review (40):');
    const human = report.indexOf('Needs a human (40):');
    const failed = report.indexOf('Failed (40):');
    const hours = report.indexOf('Hours: 7h 30m');
    assert.ok(ready > 0 && ready < human && human < failed && failed < hours, report);
    assert.match(report, /https:\/\/github\.com\/me\/barrelsby\/pull\/10/);
    assert.match(report, /…and \d+ more/);
    assert.match(report, /Tirion sessions: 3 · Tirion cost: \$0\.85/);
  });

  it('renderDiscordReport stays under 2000 characters with long reasons', () => {
    const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
    const facts = {
      night: '2026-12-22',
      repoCount: 7,
      shift: { text: '8h 00m', startTime: '22:30', endTime: '06:30' },
      ready: many(30, (i) => ({ id: `repo#${i}@x`, prUrl: `https://github.com/me/repo/pull/${i}` })),
      needsHuman: many(30, (i) => ({ id: `repo#${i}@y`, prUrl: null, reason: 'x'.repeat(900) })),
      waiting: [],
      gaveUp: many(30, (i) => ({ id: `repo#${i}@z`, reason: 'y'.repeat(900) })),
      otherFailures: [],
      tirionSessions: 12,
      tirionCostKnown: true,
      tirionCostText: '$4.20',
      stopped: { time: '03:00', reason: 'z'.repeat(900) },
    };
    const text = renderDiscordReport(facts);
    assert.ok(text.length < 2000, String(text.length));
    assert.match(text, /Hours: 8h 00m · Tirion sessions: 12 · Tirion cost: \$4\.20/);
  });
});

describe('crew: setup', () => {
  it('names each missing setting', () => {
    const config = crewSettings({ SHIFT_END: '06:30' });
    const text = config.problems.join('\n');
    for (const key of ['DISCORD_BOT_TOKEN', 'DISCORD_CHANNEL_ID', 'DISCORD_GUILD_ID', 'GITHUB_TOKEN']) assert.match(text, new RegExp(`${key} is not set`));
    assert.match(config.warnings.join('\n'), /DISCORD_ALLOWED_USER_IDS is empty: nobody can give/);
    assert.match(crewSettings({ ...ENV, DISCORD_CHANNEL_ID: '#night-shift' }).problems.join('\n'), /number id/);
  });

  it('a missing setting stops before any Discord call', async () => {
    const server = fakeDiscord();
    const { crew } = newCrew(server, { env: { DISCORD_CHANNEL_ID: '' } });
    const check = await crew.setup();
    assert.equal(check.ok, false);
    assert.match(check.problems.join('\n'), /DISCORD_CHANNEL_ID is not set/);
    assert.equal(server.requests.length, 0);
  });

  for (const [mode, expected] of [
    ['401', /rejected the bot token/],
    ['403', /no access to channel 111111111111111111/],
    ['404', /does not exist or the bot cannot see it/],
  ]) {
    it(`HTTP ${mode} from the channel is explained in plain words`, async () => {
      const server = fakeDiscord();
      server.mode = mode;
      const { crew } = newCrew(server);
      const check = await crew.setup();
      assert.equal(check.ok, false);
      assert.match(check.problems.join('\n'), expected);
    });
  }

  it('a channel outside DISCORD_GUILD_ID, or a server the bot cannot see, is a problem', async () => {
    const server = fakeDiscord();
    server.listMode = '403';
    const { crew } = newCrew(server);
    assert.match((await crew.setup()).problems.join('\n'), /cannot see server 222222222222222222/);
    const other = fakeDiscord();
    const { crew: crew2 } = newCrew(other, { env: { DISCORD_CHANNEL_ID: '777777777777777777' } });
    assert.match((await crew2.setup()).problems.join('\n'), /is not in server/);
  });

  it('messages with empty text mean Message Content Intent is off', async () => {
    const server = fakeDiscord();
    server.say('');
    server.say('');
    const { crew } = newCrew(server);
    const check = await crew.setup();
    assert.equal(check.ok, false);
    assert.match(check.problems.join('\n'), /empty text: turn on Message Content Intent/);
  });

  it('all fine: "crew is listening in #<channel name>"', async () => {
    const server = fakeDiscord();
    const { crew, logs } = newCrew(server);
    const check = await crew.setup();
    assert.equal(check.channelName, 'night-shift');
    assert.ok(logs.includes('crew crew is listening in #night-shift'));
  });
});

describe('crew --demo', () => {
  const fakeTirion = fileURLToPath(new URL('./fixtures/fake-tirion.mjs', import.meta.url));

  it('needs only the DISCORD_ settings and keeps its state in state-demo/crew', () => {
    const discordOnly = { DISCORD_BOT_TOKEN: TOKEN, DISCORD_CHANNEL_ID: CHANNEL, DISCORD_GUILD_ID: GUILD, DISCORD_ALLOWED_USER_IDS: ALICE };
    assert.deepEqual(crewSettings(discordOnly, { demo: true }).problems, []);
    assert.match(crewSettings(discordOnly).problems.join('\n'), /GITHUB_TOKEN is not set/);
    const env = applyDemoEnv({});
    assert.equal(env.NIGHT_SHIFT_STATE_DIR, path.join('state-demo', 'crew'));
    assert.equal(env.NIGHT_SHIFT_RUNS_DIR, path.join('state-demo', 'crew', 'runs'));
  });

  it('a new shift starts a fresh demo; the same shift (after a kill) keeps its checkpoint', async () => {
    const state = process.env.NIGHT_SHIFT_STATE_DIR;
    await writeJsonAtomic(nightPath(), { shiftId: 'crew-1', night: '2026-12-22' });
    await writeJsonAtomic(path.join(state, 'checkpoint.json'), { jobId: 'demo#1@abc' });
    await writeJsonAtomic(crewPath(), { lastMessageId: '9' });
    assert.equal(await prepareDemoShift('crew-1', { dir: state }), false);
    assert.ok(await readJson(path.join(state, 'checkpoint.json')), 'resume keeps the checkpoint');
    assert.equal(await prepareDemoShift('crew-2', { dir: state }), true);
    assert.equal(await readJson(path.join(state, 'checkpoint.json')), null);
    assert.equal(await readJson(nightPath()), null);
    assert.equal((await readJson(crewPath())).lastMessageId, '9', 'crew.json is kept');
  });

  it('start runs the local demo job (no GitHub, no SonarQube) and posts an honest report', { timeout: 120_000 }, async () => {
    const server = fakeDiscord();
    const discordOnly = { GITHUB_TOKEN: '', SONAR_TOKEN: '' };
    const crewLogs = [];
    const crew = createCrew({
      config: crewSettings({ ...ENV, ...discordOnly }, { demo: true }),
      targets: [DEMO_TARGET],
      fetch: server.fetch,
      logger: (agent, message) => {
        crewLogs.push(`${agent} ${message}`);
        log(agent, message);
      },
      runShift: (opts) => runDemoShift({ ...opts, resetDir: process.env.NIGHT_SHIFT_STATE_DIR, pauseMs: 0, retry: { maxAttempts: 1 }, logger: () => {}, tirion: { command: process.execPath, args: [fakeTirion, 'demo-fix'] } }),
    });
    assert.equal((await crew.setup()).ok, true);
    await crew.tick();
    server.say('repos');
    server.say('report');
    await crew.tick();
    assert.equal(posts(server).at(-2), 'Repos in targets.json: demo. No shift is running.');
    assert.match(posts(server).at(-1), /There is no finished report yet/);
    server.say('start');
    await crew.tick();
    // until works in the demo too: the next time the clock shows now + 2 h.
    const later = new Date(Date.now() + 2 * 60 * 60_000).toTimeString().slice(0, 5);
    server.say(`until ${later}`);
    await crew.tick();
    assert.match(posts(server).at(-1), new RegExp(`End time changed from \\d\\d:\\d\\d to ${later}`));
    await crew.shiftDone();
    await crew.tick();
    assert.equal((await readJson(nightPath())).until, later, 'night.json has the new end time');
    const all = posts(server);
    assert.match(all.find((p) => p.startsWith('🌙')), /Shift started on 1 repo \(demo\)/);
    assert.equal(all.filter((p) => /^✅ Ready for review: demo#1@[0-9a-f]{7}/.test(p)).length, 1, `${all.join('\n---\n')}\n${crewLogs.join('\n')}`);
    const report = all.find((p) => p.startsWith('Good morning.'));
    assert.ok(report && !report.includes('could not be read'), `${all.join('\n---\n')}\n${crewLogs.join('\n')}`);
    assert.match(report, /Checked by: local tests \(demo mode\); SonarQube skipped in demo mode\./);
    assert.ok(!/SonarQube quality gate|CI and the SonarQube/.test(report), report);
    assert.match(report, /Tirion sessions: 2/, 'the Fixer and the Reviewer');
    assert.match(report, new RegExp(`End time changed from \\d\\d:\\d\\d to ${later} at \\d\\d:\\d\\d`));
    const ledger = (await fs.readFile(path.join(process.env.NIGHT_SHIFT_STATE_DIR, 'ledger.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(ledger.map((e) => e.status), ['healthy', 'passed']);
    server.say('report');
    await crew.tick();
    assert.match(posts(server).at(-1), /^Last report \(posted [^)]+\):\nGood morning\./);
    assert.equal(posts(server).filter((p) => p.startsWith('Good morning.')).length, 1);
  });
});

describe('crew: the token and the approval', () => {
  it('the token never appears in logs, posts or URLs; it is only the Authorization header', async () => {
    const server = fakeDiscord();
    server.mode = '401';
    const { crew, logs } = newCrew(server);
    await crew.setup();
    server.mode = 'down';
    await crew.tick();
    server.mode = 'ok';
    const again = newCrew(server);
    await started(server, again.crew);
    server.say('start');
    await again.crew.tick();
    registerSecret(TOKEN);
    log('crew', `a careless line with ${TOKEN} in it`, { token: TOKEN });
    const files = [];
    for (const day of await fs.readdir(process.env.NIGHT_SHIFT_RUNS_DIR)) {
      for (const name of await fs.readdir(path.join(process.env.NIGHT_SHIFT_RUNS_DIR, day))) files.push(await fs.readFile(path.join(process.env.NIGHT_SHIFT_RUNS_DIR, day, name), 'utf8'));
    }
    const everything = [...logs, ...again.logs, ...files, ...posts(server), ...server.requests.map((r) => r.url), await fs.readFile(crewPath(), 'utf8')].join('\n');
    assert.ok(!everything.includes(TOKEN), 'the token leaked');
    assert.ok(files.join('\n').includes('a careless line with *** in it'));
    assert.ok(server.requests.every((r) => r.auth === `Bot ${TOKEN}`));
    assert.equal(redact(`x ${TOKEN} y`), 'x *** y');
  });

  it('Omega approves discord_send_message only to the configured channel, and there is no delete tool', async () => {
    const server = fakeDiscord();
    const discord = createDiscord({ token: TOKEN, channelId: CHANNEL, fetch: server.fetch });
    const ok = await discord.send('hello');
    assert.equal(ok.ok, true);
    const refused = await discord.send('hello elsewhere', { to: '666666666666666666' });
    assert.equal(refused.ok, false);
    assert.equal(refused.kind, 'refused');
    assert.deepEqual(server.posted.map((p) => p.channelId), [CHANNEL], 'the refused post never reached Discord');
    assert.ok(!server.requests.some((r) => r.method === 'DELETE'));
  });
});
