// Reading and posting fail apart: a bot that may read but not post keeps
// reading commands, logs the refused post once and pauses posting (up to 5 min);
// the Send Messages permission is checked read-only from roles and overwrites.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isReportOpening } from '../src/agents/reporter.mjs';
import { crewPath } from '../src/crew.mjs';
import { channelPermissions, PERMISSIONS } from '../src/discord.mjs';
import { localDate } from '../src/log.mjs';
import { nightPath } from '../src/night.mjs';
import { readJson, writeJsonAtomic } from '../src/state.mjs';
import { BOT, BOT_ROLE, fakeDiscord, GUILD, newCrew, permString, started, useTempDirs } from './helpers/crew.mjs';

useTempDirs('night-crew-posting-');

const MINUTE = 60_000;
const OTHER_ROLE = '888888888888888888';
const can = (perms, bit) => (perms & bit) === bit;

describe('channelPermissions: roles, then the channel overwrites', () => {
  const roles = [
    { id: GUILD, permissions: permString('VIEW_CHANNEL', 'READ_MESSAGE_HISTORY') },
    { id: BOT_ROLE, permissions: permString('VIEW_CHANNEL', 'SEND_MESSAGES') },
    { id: OTHER_ROLE, permissions: '0' },
  ];
  const perms = (overwrites, memberRoles = [BOT_ROLE], allRoles = roles) => channelPermissions({ guildId: GUILD, userId: BOT, memberRoles, roles: allRoles, overwrites });
  const ow = (id, type, allow = [], deny = []) => ({ id, type, allow: permString(...allow), deny: permString(...deny) });

  it('the role grants Send Messages; @everyone alone does not', () => {
    assert.ok(can(perms([]), PERMISSIONS.SEND_MESSAGES));
    assert.ok(!can(perms([], []), PERMISSIONS.SEND_MESSAGES));
  });

  it('@everyone denied in the channel, the bot role allowed again: may post', () => {
    assert.ok(!can(perms([ow(GUILD, 0, [], ['SEND_MESSAGES'])], []), PERMISSIONS.SEND_MESSAGES));
    assert.ok(can(perms([ow(GUILD, 0, [], ['SEND_MESSAGES']), ow(BOT_ROLE, 0, ['SEND_MESSAGES'])]), PERMISSIONS.SEND_MESSAGES));
  });

  it('a role deny wins over nothing, but a role allow from another of its roles wins over a role deny', () => {
    assert.ok(!can(perms([ow(BOT_ROLE, 0, [], ['SEND_MESSAGES'])]), PERMISSIONS.SEND_MESSAGES));
    assert.ok(can(perms([ow(BOT_ROLE, 0, [], ['SEND_MESSAGES']), ow(OTHER_ROLE, 0, ['SEND_MESSAGES'])], [BOT_ROLE, OTHER_ROLE]), PERMISSIONS.SEND_MESSAGES));
    // An overwrite for a role the bot does not have changes nothing.
    assert.ok(can(perms([ow(OTHER_ROLE, 0, [], ['SEND_MESSAGES'])]), PERMISSIONS.SEND_MESSAGES));
  });

  it('a member overwrite for the bot comes last, either way', () => {
    assert.ok(!can(perms([ow(BOT_ROLE, 0, ['SEND_MESSAGES']), ow(BOT, 1, [], ['SEND_MESSAGES'])]), PERMISSIONS.SEND_MESSAGES));
    assert.ok(can(perms([ow(BOT_ROLE, 0, [], ['SEND_MESSAGES']), ow(BOT, 1, ['SEND_MESSAGES'])]), PERMISSIONS.SEND_MESSAGES));
  });

  it('Administrator ignores every overwrite', () => {
    const admin = [...roles.slice(0, 1), { id: BOT_ROLE, permissions: permString('ADMINISTRATOR') }];
    assert.ok(can(perms([ow(GUILD, 0, [], ['SEND_MESSAGES', 'VIEW_CHANNEL']), ow(BOT, 1, [], ['SEND_MESSAGES'])], [BOT_ROLE], admin), PERMISSIONS.SEND_MESSAGES));
  });
});

describe('crew start-up: Send Messages is checked without posting', () => {
  it('a channel override that denies it is a plain-words problem, and nothing is posted', async () => {
    const server = fakeDiscord();
    server.overwrites = [{ id: BOT_ROLE, type: 0, allow: '0', deny: permString('SEND_MESSAGES') }];
    const { crew } = newCrew(server);
    const check = await crew.setup();
    assert.equal(check.ok, false);
    assert.match(check.problems.join('\n'), /The bot cannot post in #night-shift: the bot's role needs the Send Messages permission in #night-shift .*Nothing was posted to check this\./);
    assert.ok(server.requests.every((r) => r.method === 'GET'), 'read-only');
    assert.equal(server.posted.length, 0);
  });

  it('a channel that hides itself from the bot (no View Channel) is caught too; with the right role it is fine', async () => {
    const server = fakeDiscord();
    server.overwrites = [{ id: GUILD, type: 0, allow: '0', deny: permString('VIEW_CHANNEL') }];
    server.roles = [{ id: GUILD, permissions: permString('VIEW_CHANNEL', 'READ_MESSAGE_HISTORY', 'SEND_MESSAGES') }];
    server.memberRoles = [];
    assert.equal((await newCrew(server).crew.setup()).ok, false);
    server.overwrites.push({ id: BOT, type: 1, allow: permString('VIEW_CHANNEL'), deny: '0' });
    assert.equal((await newCrew(server).crew.setup()).ok, true);
  });
});

describe('reading works while posting is refused', () => {
  it('a 403 on posts for an hour: one log line, commands still read, everything posted once after it recovers', async () => {
    const server = fakeDiscord();
    const { crew, runs, logs, clock } = newCrew(server);
    await started(crew);
    server.postMode = '403';
    server.say('start leasot');
    await crew.tick();
    assert.equal(runs.length, 1, 'the shift started although nothing can be posted');
    const shiftId = runs[0].shiftId;
    const postsBefore = () => server.requests.filter((r) => r.method === 'POST').length;

    // One hour of polls, one a minute; commands keep coming and are read.
    for (let minute = 1; minute <= 60; minute++) {
      clock.advance(MINUTE);
      if (minute === 10) server.say('status');
      if (minute === 20) server.say('help');
      if (minute === 30) {
        // The shift ends during the outage: its report waits too.
        await writeJsonAtomic(nightPath(), { night: localDate(new Date(clock.now())), shiftId, shiftEndAt: clock.now(), endedAt: clock.now(), repos: ['leasot'], fixesUsed: 0, scouted: true });
        runs[0].finish(0);
        await crew.shiftDone();
      }
      await crew.tick();
    }
    assert.equal((await readJson(crewPath())).lastMessageId, server.messages.filter((m) => !m.author.bot).at(-1).id, 'every command was read');
    assert.equal(server.posted.length, 0);
    const refused = logs.filter((l) => l.includes('refused a post'));
    assert.equal(refused.length, 1, logs.join('\n'));
    assert.match(refused[0], /HTTP 403\) while posting the shift start: the bot's role needs the Send Messages permission in #night-shift .*Commands are still read and the shift goes on; trying again in 20 s/);
    assert.ok(!logs.some((l) => l.includes('reachable again') || l.includes('answered HTTP 403')), logs.join('\n'));
    // A growing pause up to 5 minutes: about 10 tries in an hour, not 60.
    const tries = postsBefore();
    assert.ok(tries >= 8 && tries <= 16, `${tries} post attempts`);

    // Posting allowed again: everything goes out once, in order, the report last.
    server.postMode = 'ok';
    clock.advance(5 * MINUTE);
    await crew.tick();
    await crew.tick();
    clock.advance(10 * MINUTE);
    await crew.tick();
    assert.equal(server.posted.filter((p) => p.startsWith('🌙 Shift started')).length, 1);
    assert.equal(server.posted.filter((p) => p.startsWith('Shift running on') || p.startsWith('No shift is running')).length, 1, server.posted.join('\n---\n'));
    assert.equal(server.posted.filter((p) => p.startsWith('Night crew commands:')).length, 1);
    assert.equal(server.posted.filter(isReportOpening).length, 1);
    assert.ok(isReportOpening(server.posted.at(-1)), 'the report comes last');
    assert.equal(logs.filter((l) => l === 'crew Discord accepts posts again').length, 1);
    assert.equal(logs.filter((l) => l.includes('refused a post')).length, 1);
  });

  it('Discord fully down: one line for the outage, not one per direction', async () => {
    const server = fakeDiscord();
    const { crew, logs, clock } = newCrew(server);
    await started(crew);
    server.say('help');
    server.mode = 'down';
    server.postMode = 'down';
    for (let i = 0; i < 20; i++) {
      clock.advance(MINUTE);
      await crew.tick();
    }
    assert.equal(logs.filter((l) => l.includes('Discord is not reachable')).length, 1, logs.join('\n'));
    server.mode = 'ok';
    server.postMode = 'ok';
    clock.advance(10 * MINUTE);
    await crew.tick();
    assert.equal(server.posted.filter((p) => p.startsWith('Night crew commands:')).length, 1);
    assert.equal(logs.filter((l) => l.includes('reachable again') || l.includes('accepts posts again')).length, 1);
  });
});
