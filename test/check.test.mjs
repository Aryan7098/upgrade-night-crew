import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatResults, runChecks } from '../src/check.mjs';

const GH_TOKEN = 'github_pat_check_test_0123456789abcdef';
const SONAR = 'sonar-check-test-token-abcdef0123';
const BOT = 'MTIz.check-test-bot-token.abcdefghijkl';
const CHANNEL = '111111111111111111';
const GUILD = '222222222222222222';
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
  const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, headers: { get: () => null }, text: async () => JSON.stringify(body) });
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
    if (u.host === 'discord.com') {
      if (u.pathname.endsWith('/channels')) return reply(200, [{ id: CHANNEL, name: 'night-shift', type: 0 }]);
      return reply(200, [{ id: '9000', content: 'hi', timestamp: 't', author: { id: '1', username: 'u', bot: false } }]);
    }
    return reply(404, { message: 'unknown' });
  };
  return { fetch, requests };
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
});
