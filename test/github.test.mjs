import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createGitHub, GitHubError, nextLink, rateLimitDelay } from '../src/github.mjs';
import { stubFetch } from './fixtures/stub-fetch.mjs';

const TOKEN = 'ghp_testtoken1234567890';
const NOW = Date.parse('2026-12-21T02:00:00Z');

function client(routes, options = {}) {
  const stub = stubFetch(routes);
  const waits = [];
  const logs = [];
  const gh = createGitHub({
    token: TOKEN,
    fetch: stub.fetch,
    sleep: async (ms) => {
      waits.push(ms);
    },
    now: () => NOW,
    logger: (agent, message) => logs.push(`${agent} ${message}`),
    ...options,
  });
  return { gh, calls: stub.calls, waits, logs };
}

describe('github requests', () => {
  it('sends the token as a bearer header, never in the URL', async () => {
    const { gh, calls } = client({ '/repos/o/r': { body: { full_name: 'o/r' } } });
    assert.deepEqual(await gh.get('/repos/o/r'), { full_name: 'o/r' });
    assert.equal(calls[0].href, 'https://api.github.com/repos/o/r');
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(calls[0].headers.Accept, 'application/vnd.github+json');
    assert.ok(!calls[0].href.includes(TOKEN));
  });

  it('posts and patches JSON bodies; 204 gives null', async () => {
    const { gh, calls } = client({
      '/repos/o/r/pulls': { status: 201, body: { number: 5 } },
      '/repos/o/r/pulls/5': { status: 204 },
    });
    assert.deepEqual(await gh.post('/repos/o/r/pulls', { title: 't' }), { number: 5 });
    assert.equal(await gh.patch('/repos/o/r/pulls/5', { draft: false }), null);
    assert.deepEqual(
      calls.map((c) => [c.method, c.body, c.headers['Content-Type']]),
      [
        ['POST', '{"title":"t"}', 'application/json'],
        ['PATCH', '{"draft":false}', 'application/json'],
      ],
    );
  });

  it('omits Authorization when there is no token', async () => {
    const { gh, calls } = client({ '/rate_limit': { body: {} } }, { token: '' });
    await gh.get('/rate_limit');
    assert.equal(calls[0].headers.Authorization, undefined);
  });

  it('refuses to send the token to another host', async () => {
    const { gh, calls } = client({});
    await assert.rejects(gh.get('https://evil.example/repos/o/r'), /refusing to call https:\/\/evil\.example/);
    assert.equal(calls.length, 0);
  });
});

describe('paging', () => {
  it('nextLink picks rel="next" from a Link header', () => {
    const header = '<https://api.github.com/x?page=3>; rel="next", <https://api.github.com/x?page=9>; rel="last"';
    assert.equal(nextLink(header), 'https://api.github.com/x?page=3');
    assert.equal(nextLink('<https://api.github.com/x?page=1>; rel="prev"'), null);
    assert.equal(nextLink(null), null);
  });

  it('getAll follows Link pages for arrays and for a keyed list', async () => {
    const next = (page) => ({ link: `<https://api.github.com/items?page=${page}>; rel="next"` });
    const { gh } = client({
      '/items': { headers: next(2), body: [1, 2] },
      '/items?page=2': { headers: next(3), body: [3] },
      '/items?page=3': { body: [4] },
      '/runs': { headers: { link: '<https://api.github.com/runs?page=2>; rel="next"' }, body: { check_runs: ['a'] } },
      '/runs?page=2': { body: { check_runs: ['b'] } },
    });
    assert.deepEqual(await gh.getAll('/items'), [1, 2, 3, 4]);
    assert.deepEqual(await gh.getAll('/runs', { key: 'check_runs' }), ['a', 'b']);
  });

  it('getAll does not follow a next link to another host', async () => {
    const { gh } = client({ '/items': { headers: { link: '<https://evil.example/items?page=2>; rel="next"' }, body: [1] } });
    await assert.rejects(gh.getAll('/items'), /refusing/);
  });
});

describe('rate limits', () => {
  const headers = (h) => new Headers(h);

  it('rateLimitDelay reads retry-after, x-ratelimit-reset, and backs off', () => {
    assert.equal(rateLimitDelay({ status: 429, headers: headers({ 'retry-after': '7' }) }), 7000);
    assert.equal(
      rateLimitDelay({
        status: 403,
        headers: headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 30) }),
        nowMs: NOW,
      }),
      31_000,
    );
    assert.equal(rateLimitDelay({ status: 429, headers: headers({}), attempt: 2 }), 4000);
    assert.equal(
      rateLimitDelay({ status: 403, headers: headers({}), text: '{"message":"You have exceeded a secondary rate limit"}' }),
      60_000,
    );
    assert.equal(rateLimitDelay({ status: 403, headers: headers({}), text: '{"message":"Resource not accessible"}' }), null);
    assert.equal(rateLimitDelay({ status: 500, headers: headers({ 'retry-after': '1' }) }), null);
  });

  it('waits for retry-after, then succeeds', async () => {
    const { gh, waits, logs } = client({
      '/repos/o/r': [{ status: 429, headers: { 'retry-after': '3' }, body: { message: 'slow down' } }, { body: { ok: true } }],
    });
    assert.deepEqual(await gh.get('/repos/o/r'), { ok: true });
    assert.deepEqual(waits, [3000]);
    assert.match(logs[0], /^github rate limited on GET \/repos\/o\/r, waiting 3s/);
  });

  it('waits until x-ratelimit-reset on a primary 403', async () => {
    const reset = String(NOW / 1000 + 120);
    const { gh, waits } = client({
      '/repos/o/r': [
        { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, body: { message: 'API rate limit exceeded' } },
        { body: {} },
      ],
    });
    await gh.get('/repos/o/r');
    assert.deepEqual(waits, [121_000]);
  });

  it('caps a wait at maxWaitMs', async () => {
    const { gh, waits } = client(
      { '/x': [{ status: 429, headers: { 'retry-after': '99999' } }, { body: {} }] },
      { maxWaitMs: 5000 },
    );
    await gh.get('/x');
    assert.deepEqual(waits, [5000]);
  });

  it('a plain 403 fails at once with a GitHubError', async () => {
    const { gh, waits } = client({ '/repos/o/r': { status: 403, body: { message: 'Resource not accessible by integration' } } });
    const err = await gh.get('/repos/o/r').catch((e) => e);
    assert.ok(err instanceof GitHubError);
    assert.equal(err.status, 403);
    assert.match(err.message, /GET \/repos\/o\/r failed: 403 Resource not accessible/);
    assert.deepEqual(waits, []);
  });

  it('gives up after maxRetries', async () => {
    const { gh, waits } = client({ '/x': { status: 429, headers: { 'retry-after': '1' } } }, { maxRetries: 2 });
    await assert.rejects(gh.get('/x'), (err) => err.status === 429);
    assert.equal(waits.length, 2);
  });

  it('never puts the token in an error or log line', async () => {
    const { gh, logs } = client({
      [`/echo?q=${TOKEN}`]: [
        { status: 429, headers: { 'retry-after': '1' } },
        { status: 401, body: { message: `bad credentials ${TOKEN}` } },
      ],
    });
    const err = await gh.get(`/echo?q=${TOKEN}`).catch((e) => e);
    assert.ok(!err.message.includes(TOKEN), err.message);
    assert.ok(logs.length > 0 && logs.every((line) => !line.includes(TOKEN)));
  });
});
