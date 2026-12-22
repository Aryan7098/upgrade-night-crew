// Shared setup for the crew tests: a temp state/runs folder per test, a fake
// Discord behind fetch, crew creation on a test clock, and message helpers.
// Not a test file itself: `npm test` only runs test/*.test.mjs.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach } from 'node:test';

import { createCrew, crewSettings } from '../../src/crew.mjs';
import { log } from '../../src/log.mjs';

export const TOKEN = 'MTIzNDU2Nzg5.fake-bot-token.abcdefghijklmnop';
export const CHANNEL = '111111111111111111';
export const GUILD = '222222222222222222';
export const ALICE = '333333333333333333';
export const STRANGER = '444444444444444444';
export const BOT = '555555555555555555';
export const OTHER_CHANNEL = '666666666666666666';
export const BOT_ROLE = '777777777777777777';

/** Discord permission bits as the API writes them (decimal strings). */
export const PERM = Object.freeze({ ADMINISTRATOR: 1n << 3n, VIEW_CHANNEL: 1n << 10n, SEND_MESSAGES: 1n << 11n, READ_MESSAGE_HISTORY: 1n << 16n });
export const permString = (...names) => String(names.reduce((n, name) => n | PERM[name], 0n));

export const ENV = Object.freeze({
  DISCORD_BOT_TOKEN: TOKEN,
  DISCORD_CHANNEL_ID: CHANNEL,
  DISCORD_GUILD_ID: GUILD,
  DISCORD_ALLOWED_USER_IDS: ALICE,
  GITHUB_TOKEN: 'ghp_not_a_real_token_123',
  SHIFT_END: '06:30',
});

export const THREE_REPOS = Object.freeze([
  { name: 'barrelsby', fork: 'me/barrelsby', defaultBranch: 'master' },
  { name: 'leasot', fork: 'me/leasot', defaultBranch: 'main' },
  { name: 'pino-caller', fork: 'me/pino-caller', defaultBranch: 'master' },
]);

const ENV_KEYS = ['NIGHT_SHIFT_STATE_DIR', 'NIGHT_SHIFT_RUNS_DIR', 'NIGHT_SHIFT_WORK_DIR', 'NIGHT_SHIFT_QUIET'];

/**
 * A fresh temp folder per test with state/ and runs/ (and work/ with
 * `work: true`) in NIGHT_SHIFT_*; removed after the test. Call at the top of a
 * test file. Returns {dir}, filled before each test.
 */
export function useTempDirs(prefix, { work = false } = {}) {
  const tmp = { dir: null };
  beforeEach(async () => {
    tmp.dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp.dir, 'state');
    process.env.NIGHT_SHIFT_RUNS_DIR = path.join(tmp.dir, 'runs');
    if (work) process.env.NIGHT_SHIFT_WORK_DIR = path.join(tmp.dir, 'work');
    process.env.NIGHT_SHIFT_QUIET = '1';
  });
  afterEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    await fs.rm(tmp.dir, { recursive: true, force: true });
  });
  return tmp;
}

/** A fetch-style response with a JSON body. */
export const jsonReply = (status, body) => ({ status, ok: status >= 200 && status < 300, headers: { get: () => null }, text: async () => JSON.stringify(body) });

/**
 * A fake Discord behind fetch: one server, one channel, a switch for outages.
 * server.say(content, author) adds a message; server.posted holds the text of
 * every post, server.sent the {channelId, content} of each, server.requests
 * every request. mode / listMode: 'ok', 'down' or an HTTP status ('401', ...);
 * postMode the same for posts only. For the permission check: botId,
 * memberRoles, roles ([{id, permissions}]) and overwrites (the channel's
 * permission_overwrites); by default the bot's role may view, read and post.
 */
export function fakeDiscord() {
  const server = {
    messages: [], // oldest first
    posted: [],
    sent: [],
    requests: [],
    mode: 'ok',
    listMode: 'ok',
    postMode: 'ok',
    botId: BOT,
    memberRoles: [BOT_ROLE],
    roles: [
      { id: GUILD, permissions: permString('VIEW_CHANNEL', 'READ_MESSAGE_HISTORY') },
      { id: BOT_ROLE, permissions: permString('VIEW_CHANNEL', 'READ_MESSAGE_HISTORY', 'SEND_MESSAGES') },
    ],
    overwrites: [],
    nextId: 1000n,
    channelName: 'night-shift',
    say(content, author = ALICE, extra = {}) {
      server.nextId += 1n;
      const id = `9${String(server.nextId).padStart(17, '0')}`;
      server.messages.push({ id, content, timestamp: new Date().toISOString(), author: { id: author, username: 'someone', bot: author === BOT }, attachments: [], ...extra });
      return id;
    },
  };
  server.fetch = async (url, init) => {
    server.requests.push({ url, method: init.method, auth: init.headers.Authorization });
    const u = new URL(url);
    const isList = u.pathname.endsWith('/channels') && u.pathname.includes('/guilds/');
    const mode = isList && server.listMode !== 'ok' ? server.listMode : server.mode;
    if (mode === 'down') throw new TypeError('fetch failed');
    if (mode !== 'ok') return jsonReply(Number(mode), { message: 'nope', code: 50001, retry_after: 1 });
    if (isList) return jsonReply(200, [{ id: CHANNEL, name: server.channelName, type: 0 }, { id: OTHER_CHANNEL, name: 'general', type: 0 }]);
    const p = u.pathname.replace('/api/v10', '');
    if (p === '/users/@me') return jsonReply(200, { id: server.botId, username: 'night-crew', bot: true });
    if (p === `/channels/${CHANNEL}`) return jsonReply(200, { id: CHANNEL, guild_id: GUILD, name: server.channelName, type: 0, permission_overwrites: server.overwrites });
    if (p === `/guilds/${GUILD}/members/${server.botId}`) return jsonReply(200, { user: { id: server.botId }, roles: server.memberRoles });
    if (p === `/guilds/${GUILD}/roles`) return jsonReply(200, server.roles);
    const m = /\/channels\/(\d+)\/messages$/.exec(u.pathname);
    if (!m) return jsonReply(404, { message: 'unknown', code: 0 });
    if (init.method === 'POST' && server.postMode === 'down') throw new TypeError('fetch failed');
    if (init.method === 'POST' && server.postMode !== 'ok') return jsonReply(Number(server.postMode), { message: 'Missing Permissions', code: 50013 });
    if (init.method === 'POST') {
      const { content } = JSON.parse(init.body);
      server.posted.push(content);
      server.sent.push({ channelId: m[1], content });
      const id = server.say(content, BOT);
      return jsonReply(200, server.messages.find((x) => x.id === id));
    }
    const limit = Number(u.searchParams.get('limit') ?? 25);
    return jsonReply(200, server.messages.toReversed().slice(0, limit));
  };
  return server;
}

/** Every post's text, oldest first. */
export const posts = (server) => server.posted;
/** The newest post's text. */
export const last = (server) => server.posted.at(-1);

/**
 * A crew on a test clock. Options: startAt (ms), env (merged into ENV),
 * config, targets (default THREE_REPOS), fetch (default server.fetch),
 * runShift, makeShift(clock) (builds runShift from the clock), logger, quiet
 * (no log file lines). Without a runShift each started shift is held in `runs`
 * ({...options, finish}) until the test finishes it.
 * Returns {crew, logs, runs, clock: {now, advance, set}}.
 */
export function newCrew(server, options = {}) {
  const logs = [];
  const runs = [];
  let t = options.startAt ?? Date.parse('2026-12-22T22:00:00');
  const clock = {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    set: (ms) => {
      t = ms;
    },
  };
  const held = (opts) =>
    new Promise((resolve) => {
      runs.push({ ...opts, finish: resolve });
    });
  const runShift = options.runShift ?? (options.makeShift ? options.makeShift(clock) : held);
  const logger =
    options.logger ??
    ((agent, message) => {
      logs.push(`${agent} ${message}`);
      if (!options.quiet) log(agent, message);
    });
  const crew = createCrew({
    config: options.config ?? crewSettings({ ...ENV, ...options.env }),
    targets: options.targets ?? THREE_REPOS,
    fetch: options.fetch ?? server?.fetch,
    runShift,
    now: clock.now,
    logger,
  });
  return { crew, logs, runs, clock };
}

/** Set the crew up (the check must pass) and make the first poll, which only notes where the channel is. */
export async function started(crew) {
  const check = await crew.setup();
  assert.equal(check.ok, true, JSON.stringify(check));
  await crew.tick();
}

/** say(text, who): post a message, let crew poll once, resolve the newest post. */
export const talk = (server, crew) => async (text, who) => {
  server.say(text, who);
  await crew.tick();
  return last(server);
};

/** Wait until `cond()` is true (polled every 10 ms), or throw after `ms`. */
export async function waitFor(cond, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await pause(10);
  }
}

export const pause = (ms) => new Promise((r) => setTimeout(r, ms));
