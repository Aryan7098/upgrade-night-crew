// Discord times: one parser (parseClock) for `start ... until <time>` and `until <time>`.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createCrew, crewPath, crewSettings, endLabel, parseClock, parseCommand } from '../src/crew.mjs';
import { readJson } from '../src/state.mjs';

const CHANNEL = '111111111111111111';
const ALICE = '333333333333333333';
const STRANGER = '444444444444444444';
const BOT = '555555555555555555';
const ENV = { DISCORD_BOT_TOKEN: 'MTIz.fake-bot-token.abcdefghijkl', DISCORD_CHANNEL_ID: CHANNEL, DISCORD_GUILD_ID: '222222222222222222', DISCORD_ALLOWED_USER_IDS: ALICE, GITHUB_TOKEN: 'x', SHIFT_END: '06:30' };
const NAMES = ['barrelsby', 'leasot'];
const TARGETS = NAMES.map((name) => ({ name, fork: `me/${name}`, defaultBranch: 'main' }));

let dir;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-time-'));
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

const ACCEPTED = {
  6: [6, 0],
  '06': [6, 0],
  '6:30': [6, 30],
  '06:30': [6, 30],
  '6.30': [6, 30],
  '18:45': [18, 45],
  '0': [0, 0],
  '23:59': [23, 59],
  '6am': [6, 0],
  '6 am': [6, 0],
  '6:30am': [6, 30],
  '6:30 PM': [18, 30],
  '6:30pm': [18, 30],
  '12am': [0, 0],
  '12:15 am': [0, 15],
  '12pm': [12, 0],
  '11.45 p.m.': [23, 45],
  ' 7 AM ': [7, 0],
};
const REJECTED = ['25:00', '24:00', '6:75', '6:5', '13pm', '0am', '00:30am', 'morning', '6:30:00', '6,30', '630', 'noon', '', '-1', '6 30', 'am', '6amm', '7 o\'clock'];

describe('parseClock: every accepted way to write a time', () => {
  for (const [text, want] of Object.entries(ACCEPTED)) {
    it(`"${text}" is ${String(want[0]).padStart(2, '0')}:${String(want[1]).padStart(2, '0')}`, () => {
      assert.deepEqual(parseClock(text), { hour: want[0], minute: want[1] });
    });
  }

  it('rejects everything else', () => {
    for (const text of REJECTED) assert.equal(parseClock(text), null, text);
  });

  it('start and until share the parser, with several words for "6:30 pm"', () => {
    assert.deepEqual(parseCommand('start leasot until 6:30 PM', NAMES), { kind: 'start', repos: ['leasot'], until: { hour: 18, minute: 30 } });
    assert.deepEqual(parseCommand('start until 6 am', NAMES), { kind: 'start', repos: NAMES, until: { hour: 6, minute: 0 } });
    assert.deepEqual(parseCommand('start until 6', NAMES), { kind: 'start', repos: NAMES, until: { hour: 6, minute: 0 } });
    assert.deepEqual(parseCommand('until 6.30', NAMES), { kind: 'until', until: { hour: 6, minute: 30 } });
    assert.deepEqual(parseCommand('until 6:30 pm', NAMES), { kind: 'until', until: { hour: 18, minute: 30 } });
    for (const text of REJECTED.filter(Boolean)) {
      const start = parseCommand(`start until ${text}`, NAMES);
      assert.equal(start.kind, 'invalid', `start until ${text}`);
      assert.match(start.reply, /`6`, `06:30`, `6\.30`, `18:45`, `6am`, `6:30 pm`.*Nothing was started\./);
      const until = parseCommand(`until ${text}`, NAMES);
      assert.equal(until.kind, 'invalid', `until ${text}`);
      assert.match(until.reply, /`6`, `06:30`, `6\.30`, `18:45`, `6am`, `6:30 pm`.*Nothing was changed\./);
    }
    // The time must come last.
    assert.equal(parseCommand('start until 6am leasot', NAMES).kind, 'invalid');
    assert.equal(parseCommand('start leasot until', NAMES).kind, 'invalid');
    assert.equal(parseCommand('until', NAMES).kind, 'invalid');
  });

  it('endLabel gives the exact local date and time', () => {
    assert.equal(endLabel(Date.parse('2026-12-23T06:30:00')), 'Wed 23 Dec, 06:30');
    assert.equal(endLabel(Date.parse('2027-01-01T00:05:00')), 'Fri 1 Jan, 00:05');
  });
});

// ---------------------------------------------------------------------------

function fakeDiscord() {
  const server = { messages: [], posted: [], nextId: 1000n };
  server.say = (content, author = ALICE) => {
    server.nextId += 1n;
    const id = `9${String(server.nextId).padStart(17, '0')}`;
    server.messages.push({ id, content, timestamp: 't', author: { id: author, username: 'u', bot: author === BOT }, attachments: [] });
    return id;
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

async function crewAt(startText) {
  const server = fakeDiscord();
  let t = Date.parse(startText);
  const runs = [];
  const crew = createCrew({
    config: crewSettings(ENV),
    targets: TARGETS,
    fetch: server.fetch,
    now: () => t,
    logger: () => {},
    runShift: (opts) => new Promise((resolve) => runs.push({ ...opts, finish: resolve })),
  });
  assert.equal((await crew.setup()).ok, true);
  await crew.tick();
  const say = async (text, who) => {
    server.say(text, who);
    await crew.tick();
    return server.posted.at(-1);
  };
  return { server, crew, runs, say, advance: (ms) => (t += ms) };
}

describe('crew replies with the exact end that was understood', () => {
  it('start until 6:30 pm at 10:00 ends today; until 6 am moves it past midnight', async () => {
    const { say, runs } = await crewAt('2026-12-22T10:00:00');
    assert.match(await say('start leasot until 6:30 PM'), /Shift started on 1 repo \(leasot\), ends Tue 22 Dec, 18:30\./);
    assert.equal(runs[0].shiftEndAt, Date.parse('2026-12-22T18:30:00'));
    assert.equal(await say('until 6 am'), 'End time changed from 18:30 to 06:00: ends Wed 23 Dec, 06:00.');
    assert.equal((await readJson(crewPath())).shift.shiftEndAt, Date.parse('2026-12-23T06:00:00'));
  });

  it('start until 6 at 23:00 means 06:00 tomorrow (24-hour time); 6.30 and 12am past midnight', async () => {
    const { say } = await crewAt('2026-12-22T23:00:00');
    assert.match(await say('start until 6'), /ends Wed 23 Dec, 06:00\./);
    assert.equal(await say('until 6.30'), 'End time changed from 06:00 to 06:30: ends Wed 23 Dec, 06:30.');
    assert.equal(await say('until 12am'), 'End time changed from 06:30 to 00:00: ends Wed 23 Dec, 00:00. The current job finishes first, then the report follows here.');
    assert.equal(await say('until 18:45'), 'End time changed from 00:00 to 18:45: ends Wed 23 Dec, 18:45.');
  });

  it('rejected times get examples and change nothing, for start and until', async () => {
    const { say, runs } = await crewAt('2026-12-22T22:00:00');
    for (const bad of ['25:00', '6:75', '13pm', 'morning']) {
      assert.match(await say(`start until ${bad}`), /written like `6`, `06:30`.*Nothing was started\./);
    }
    assert.equal(runs.length, 0);
    await say('start until 06:30');
    for (const bad of ['25:00', '6:75', '13pm', 'morning']) {
      assert.match(await say(`until ${bad}`), /Write the time like `6`, `06:30`.*Nothing was changed\./);
    }
    const saved = await readJson(crewPath());
    assert.equal(saved.shift.until, '06:30');
    assert.equal(saved.shift.endChanges, undefined);
  });

  it('a stranger\'s or a bot\'s time is ignored', async () => {
    const { say, server, runs } = await crewAt('2026-12-22T22:00:00');
    await say('start until 6:30am', STRANGER);
    await say('start until 6:30am', BOT);
    assert.equal(runs.length, 0);
    assert.equal(server.posted.length, 0);
  });
});
