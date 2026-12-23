import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatResults, runChecks } from '../src/check.mjs';
import { BOT_ROLE, CHANNEL, fakeDiscord, GUILD, jsonReply as reply, permString } from './helpers/crew.mjs';

const GH_TOKEN = 'github_pat_check_test_0123456789abcdef';
const SONAR = 'sonar-check-test-token-abcdef0123';
const BOT = 'MTIz.check-test-bot-token.abcdefghijkl';
const ENV = {
  GITHUB_TOKEN: GH_TOKEN,
  SONAR_TOKEN: SONAR,
  SONAR_ORG: 'me',
  SHIFT_END: '06:30',
  MAX_FIXES: '25',
  DISCORD_BOT_TOKEN: BOT,
  DISCORD_CHANNEL_ID: CHANNEL,
  DISCORD_GUILD_ID: GUILD,
  DISCORD_ALLOWED_USER_IDS: '333333333333333333',
};
const TARGETS = [
  { name: 'a', upstream: 'up/a', fork: 'me/a', defaultBranch: 'main', sonarProjectKey: 'me_a' },
  { name: 'b', upstream: 'up/b', fork: 'me/b', defaultBranch: 'main', sonarProjectKey: 'me_b' },
];

/** A fake GitHub, SonarQube Cloud and Discord behind one fetch. `over` changes answers by URL part. */
function fakeFetch(over = {}) {
  const requests = [];
  const discord = fakeDiscord();
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method ?? 'GET' });
    for (const [part, answer] of Object.entries(over)) if (String(url).includes(part)) return reply(...answer);
    const u = new URL(url);
    if (u.host === 'api.github.com') {
      const actions = /^\/repos\/([^/]+\/[^/]+)\/actions\/permissions$/.exec(u.pathname);
      if (actions) return reply(200, { enabled: true });
      const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(u.pathname);
      if (repo) return reply(200, { full_name: `${repo[1]}/${repo[2]}`, fork: true, parent: { full_name: `up/${repo[2]}` }, permissions: { push: true } });
    }
    if (u.host === 'sonarcloud.io') return reply(200, { component: { key: u.searchParams.get('component') } });
    if (u.host === 'discord.com') return discord.fetch(String(url), { headers: {}, ...init });
    return reply(404, { message: 'unknown' });
  };
  return { fetch, requests, discord };
}

const goodExec = async (command, args) => ({ code: 0, stdout: command === 'git' ? 'git version 2.47.0\n' : args[0] === '--version' ? 'tirion 1.2.3\n' : 'signed in as someone@example.test\n' });

const byStatus = (results, status) => results.filter((r) => r.status === status);
const find = (results, name) => results.filter((r) => r.name === name);

describe('npm run check', () => {
  it('everything in place: only OK, every call is a GET, nothing secret or private printed', async () => {
    const { fetch, requests } = fakeFetch();
    const results = await runChecks({ env: ENV, targets: TARGETS, fetch, exec: goodExec, nodeVersion: '24.1.0', envFileExists: true });
    assert.deepEqual(byStatus(results, 'fix'), []);
    assert.deepEqual(byStatus(results, 'warn'), []);
    for (const name of ['Node.js', 'git', 'Tirion', 'GITHUB_TOKEN', 'SONAR_TOKEN', 'SONAR_ORG', 'SHIFT_END', 'MAX_FIXES', 'GitHub me/a', 'Actions on me/b', 'SonarQube me_b', 'Discord']) {
      assert.equal(find(results, name)[0]?.status, 'ok', name);
    }
    assert.match(find(results, 'Discord')[0].detail, /#night-shift/);
    assert.ok(requests.every((r) => r.method === 'GET'), 'read-only');
    const out = formatResults(results, ENV).join('\n');
    for (const secret of [GH_TOKEN, SONAR, BOT, 'someone@example.test']) assert.ok(!out.includes(secret), secret);
    assert.match(out, /Everything a night needs is in place\./);
  });

  it('REPORT_REPO: off by default (OK), a public repo is a WARN, a private one OK, a bad value or no push access a FIX; only GETs', async () => {
    const off = await runChecks({ env: ENV, targets: [], fetch: fakeFetch().fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.equal(find(off, 'REPORT_REPO')[0].status, 'ok');
    assert.match(find(off, 'REPORT_REPO')[0].detail, /stays local/);
    const pub = fakeFetch({ '/repos/me/reports': [200, { private: false, permissions: { push: true } }] });
    const publicRepo = await runChecks({ env: { ...ENV, REPORT_REPO: 'me/reports' }, targets: [], fetch: pub.fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.equal(find(publicRepo, 'REPORT_REPO')[0].status, 'warn');
    assert.match(find(publicRepo, 'REPORT_REPO')[0].detail, /public: anyone can read the morning reports on night-shift\/reports/);
    assert.match(find(publicRepo, 'REPORT_REPO')[0].detail, /write access cannot be confirmed until the first report is published; for a fine-grained token, add me\/reports under "Repository access" and give it Contents read\/write/);
    assert.ok(pub.requests.every((r) => r.method === 'GET'), 'read-only');
    const priv = await runChecks({ env: { ...ENV, REPORT_REPO: 'me/reports' }, targets: [], fetch: fakeFetch({ '/repos/me/reports': [200, { private: true, permissions: { push: true } }] }).fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.equal(find(priv, 'REPORT_REPO')[0].status, 'ok');
    assert.match(find(priv, 'REPORT_REPO')[0].detail, /write access cannot be confirmed until the first report is published/, 'push: true is the user, not the token');
    const noPush = await runChecks({ env: { ...ENV, REPORT_REPO: 'me/reports' }, targets: [], fetch: fakeFetch({ '/repos/me/reports': [200, { private: true, permissions: { push: false } }] }).fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.equal(find(noPush, 'REPORT_REPO')[0].status, 'fix');
    const bad = await runChecks({ env: { ...ENV, REPORT_REPO: 'https://github.com/me/reports' }, targets: [], fetch: fakeFetch().fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.match(find(bad, 'REPORT_REPO')[0].detail, /must be owner\/repo/);
  });

  it('REPORT_SITE: not set is OK, a valid URL with REPORT_REPO is OK with the Pages steps, a bad one a FIX, without REPORT_REPO a WARN', async () => {
    const run = (extra) => runChecks({ env: { ...ENV, ...extra }, targets: [], fetch: fakeFetch({ '/repos/me/reports': [200, { private: true, permissions: { push: true } }] }).fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.equal(find(await run({}), 'REPORT_SITE')[0].status, 'ok');
    const good = find(await run({ REPORT_REPO: 'me/reports', REPORT_SITE: 'https://me.github.io/reports/' }), 'REPORT_SITE')[0];
    assert.equal(good.status, 'ok');
    assert.match(good.detail, /^https:\/\/me\.github\.io\/reports: .*Settings > Pages > Deploy from a branch > night-shift\/reports > \/ \(root\) in me\/reports/);
    const bad = find(await run({ REPORT_REPO: 'me/reports', REPORT_SITE: 'http://me.github.io/reports' }), 'REPORT_SITE')[0];
    assert.equal(bad.status, 'fix');
    assert.match(bad.detail, /must be an https:\/\/ URL|must be a plain https:\/\/ URL/);
    assert.equal(find(await run({ REPORT_SITE: 'https://me.github.io/reports' }), 'REPORT_SITE')[0].status, 'warn');
  });

  it('names the exact thing to fix for tools and settings', async () => {
    const exec = async (command, args) => (command === 'git' ? { code: -1, stdout: '' } : args[0] === 'auth' ? { code: 1, stdout: '' } : { code: 0, stdout: 'tirion 1\n' });
    const results = await runChecks({ env: { SHIFT_END: '25:00' }, targets: TARGETS, fetch: fakeFetch().fetch, exec, nodeVersion: '22.11.0', envFileExists: false });
    const text = (name) => find(results, name).map((r) => `${r.status} ${r.detail}`).join('\n');
    assert.match(text('Node.js'), /^fix .*install Node\.js 22\.18 or newer/);
    assert.match(text('git'), /^fix git is not on PATH/);
    assert.match(text('Tirion'), /^fix not signed in: run "tirion auth login"/);
    assert.match(text('.env'), /copy \.env\.example to \.env/);
    assert.match(text('GITHUB_TOKEN'), /^fix not set/);
    assert.match(text('SONAR_ORG'), /^fix not set/);
    assert.match(text('SHIFT_END'), /^fix SHIFT_END must be HH:MM/);
    assert.match(text('GitHub forks'), /set GITHUB_TOKEN first/);
    assert.match(text('Discord'), /^warn not set up/);
  });

  it('a fork the token cannot see, without push access, Actions off, a missing SonarQube project', async () => {
    const { fetch } = fakeFetch({
      '/repos/me/a/actions/permissions': [200, { enabled: false }],
      '/repos/me/a': [200, { fork: true, parent: { full_name: 'up/a' }, permissions: { push: false } }],
      '/repos/me/b': [404, { message: `Not Found for ${GH_TOKEN}` }],
      'component=me_b': [404, { errors: [{ msg: 'not found' }] }],
    });
    const results = await runChecks({ env: ENV, targets: TARGETS, fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.match(find(results, 'GitHub me/a')[0].detail, /cannot push to me\/a/);
    assert.match(find(results, 'Actions on me/a')[0].detail, /GitHub Actions is disabled: open https:\/\/github\.com\/me\/a\/actions/);
    assert.match(find(results, 'GitHub me/b')[0].detail, /cannot see me\/b: fork up\/b/);
    assert.match(find(results, 'SonarQube me_b')[0].detail, /no project me_b/);
    assert.equal(find(results, 'SonarQube me_a')[0].status, 'ok');
    const out = formatResults(results, ENV).join('\n');
    assert.ok(!out.includes(GH_TOKEN), 'a token echoed in an error body is not printed');
    assert.match(out, /things to fix before "npm run night"/);
  });

  it('rejected tokens: GitHub 401, SonarQube 401, Discord 401', async () => {
    const { fetch } = fakeFetch({ 'api.github.com': [401, { message: 'Bad credentials' }], 'sonarcloud.io': [401, {}], 'discord.com': [401, { code: 0 }] });
    const results = await runChecks({ env: ENV, targets: TARGETS.slice(0, 1), fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.match(find(results, 'GitHub me/a')[0].detail, /rejected GITHUB_TOKEN/);
    assert.match(find(results, 'SonarQube me_a')[0].detail, /rejected SONAR_TOKEN/);
    assert.match(find(results, 'Discord')[0].detail, /rejected the bot token/);
    assert.ok(!formatResults(results, ENV).join('\n').includes(BOT));
  });

  it('Discord: a bad setting, no channel access, Message Content Intent off', async () => {
    const bad = await runChecks({ env: { ...ENV, DISCORD_CHANNEL_ID: '#night' }, targets: [], fetch: fakeFetch().fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.match(find(bad, 'Discord')[0].detail, /number id/);
    const noAccess = await runChecks({ env: ENV, targets: [], fetch: fakeFetch({ '/messages': [403, { code: 50001 }] }).fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.match(find(noAccess, 'Discord')[0].detail, /no access to channel/);
    const empty = await runChecks({ env: ENV, targets: [], fetch: fakeFetch({ '/messages': [200, [{ id: '9', content: '', timestamp: 't', author: { id: '1', username: 'u', bot: false } }]] }).fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.match(find(empty, 'Discord')[0].detail, /Message Content Intent/);
  });

  it('Discord: a channel override that denies Send Messages is a FIX, found without posting anything', async () => {
    const faked = fakeFetch();
    faked.discord.overwrites = [{ id: BOT_ROLE, type: 0, allow: '0', deny: permString('SEND_MESSAGES') }];
    const results = await runChecks({ env: ENV, targets: [], fetch: faked.fetch, exec: goodExec, nodeVersion: '24.1.0' });
    const discord = find(results, 'Discord')[0];
    assert.equal(discord.status, 'fix');
    assert.match(discord.detail, /cannot post in #night-shift: the bot's role needs the Send Messages permission/);
    assert.ok(faked.requests.every((r) => r.method === 'GET'), 'read-only: nothing posted');

    // A member override for the bot gives it back.
    faked.discord.overwrites.push({ id: faked.discord.botId, type: 1, allow: permString('SEND_MESSAGES'), deny: '0' });
    const fixed = await runChecks({ env: ENV, targets: [], fetch: faked.fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.equal(find(fixed, 'Discord')[0].status, 'ok');
    assert.ok(faked.requests.every((r) => r.method === 'GET'));
  });

  it('Discord: when the permission lookup fails, a WARN, not a FIX', async () => {
    const results = await runChecks({ env: ENV, targets: [], fetch: fakeFetch({ [`/guilds/${GUILD}/roles`]: [500, {}] }).fetch, exec: goodExec, nodeVersion: '24.1.0' });
    assert.match(find(results, 'Discord').map((r) => `${r.status} ${r.detail}`).join('\n'), /^warn Could not check whether the bot may post in #night-shift \(Discord answered HTTP 500\)/m);
    assert.ok(!find(results, 'Discord').some((r) => r.status === 'fix'));
  });
});
