import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { jobId, parseTitle, scout, skipReason, versionsFromBody } from '../src/agents/scout.mjs';
import { createGitHub } from '../src/github.mjs';
import { localDate } from '../src/log.mjs';
import { queuePath, readJson, writeJsonAtomic } from '../src/state.mjs';
import { stubFetch } from './fixtures/stub-fetch.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = JSON.parse(
  await fs.readFile(new URL('./fixtures/github/passport-saml.json', import.meta.url), 'utf8'),
);
const target = {
  name: 'passport-saml',
  upstream: 'node-saml/passport-saml',
  fork: 'Aryan7098/passport-saml',
  defaultBranch: 'master',
  sonarProjectKey: 'Aryan7098_passport-saml',
};

describe('parseTitle', () => {
  it('"Bump X from A to B"', () => {
    assert.deepEqual(parseTitle('Bump chai from 4.5.0 to 6.3.0'), {
      kind: 'single',
      packages: [{ name: 'chai', from: '4.5.0', to: '6.3.0' }],
      directory: null,
    });
    assert.deepEqual(parseTitle('build(deps-dev): bump @types/node from 22.1.0 to 26.0.0').packages, [
      { name: '@types/node', from: '22.1.0', to: '26.0.0' },
    ]);
  });

  it('"Bump X from A to B in /dir"', () => {
    const parsed = parseTitle('Bump lodash from 4.17.20 to 4.17.21 in /docs/site');
    assert.equal(parsed.kind, 'single');
    assert.equal(parsed.directory, '/docs/site');
    assert.deepEqual(parsed.packages, [{ name: 'lodash', from: '4.17.20', to: '4.17.21' }]);
    assert.equal(parseTitle('Bump yargs from 17.7.2 to 18.0.0 in /').directory, null, '"in /" is the root');
  });

  it('"Bump A and B" (several packages, versions from the body)', () => {
    assert.deepEqual(parseTitle('Bump serialize-javascript and mocha'), {
      kind: 'multi',
      packages: [
        { name: 'serialize-javascript', from: null, to: null },
        { name: 'mocha', from: null, to: null },
      ],
      directory: null,
    });
    assert.deepEqual(
      parseTitle('Bump a, b and c').packages.map((p) => p.name),
      ['a', 'b', 'c'],
    );
    const versions = versionsFromBody('Updates `mocha` from 10.2.0 to 11.7.1\nUpdates `x` from 1.0.0 to 2.0.0.');
    assert.deepEqual(Object.fromEntries(versions), {
      mocha: { from: '10.2.0', to: '11.7.1' },
      x: { from: '1.0.0', to: '2.0.0' },
    });
  });

  it('"bump the <group> group ..." (grouped)', () => {
    const parsed = parseTitle('bump the npm_and_yarn group across 1 directory with 2 updates');
    assert.equal(parsed.kind, 'grouped');
    assert.equal(parsed.group, 'npm_and_yarn');
    assert.equal(parseTitle('Bump the dev group in /web with 3 updates').kind, 'grouped');
  });

  it('returns null for titles that are not bumps', () => {
    assert.equal(parseTitle('Update dependency chai to v6'), null);
    assert.equal(parseTitle('Fix login redirect'), null);
    assert.equal(parseTitle('Bump the version'), null);
    assert.equal(parseTitle(undefined), null);
  });
});

describe('skip rules', () => {
  it('skips grouped, subdirectory and unrecognised titles', () => {
    assert.equal(skipReason(parseTitle('Bump the dev group with 3 updates')), 'grouped');
    assert.equal(skipReason(parseTitle('Bump a from 1.0.0 to 2.0.0 in /packages/core')), 'subdirectory');
    assert.equal(skipReason(parseTitle('Bump a and b in /web')), 'subdirectory');
    assert.equal(skipReason(null), 'unrecognised title');
    assert.equal(skipReason(parseTitle('Bump a from 1.0.0 to 2.0.0')), null);
    assert.equal(skipReason(parseTitle('Bump a and b')), null);
  });

  it('job ids use the first 7 characters of the head sha', () => {
    assert.equal(jobId('passport-saml', 994, 'a1b2c3d4e5f6'), 'passport-saml#994@a1b2c3d');
  });
});

describe('scout', () => {
  let tmp;
  let calls;
  let jobs;
  let logLines;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-scout-'));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp, 'state');
    process.env.NIGHT_SHIFT_RUNS_DIR = path.join(tmp, 'runs');
    process.env.NIGHT_SHIFT_QUIET = '1';
    await writeJsonAtomic(queuePath(), [
      { id: 'leasot#343@1234567', repo: 'leasot' },
      { id: 'passport-saml#1@stale00', repo: 'passport-saml' },
    ]);
    const stub = stubFetch(fixture);
    calls = stub.calls;
    const gh = createGitHub({ token: 'test-token', fetch: stub.fetch, logger: () => {} });
    jobs = await scout(target, { gh });
    const logFile = path.join(tmp, 'runs', localDate(), 'night.log');
    logLines = (await fs.readFile(logFile, 'utf8')).trim().split('\n');
  });

  after(async () => {
    delete process.env.NIGHT_SHIFT_STATE_DIR;
    delete process.env.NIGHT_SHIFT_RUNS_DIR;
    delete process.env.NIGHT_SHIFT_QUIET;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('keeps only bot PRs with a failed check run or failed combined status, across pages', () => {
    assert.deepEqual(
      jobs.map((job) => job.id),
      ['passport-saml#994@a1b2c3d', 'passport-saml#975@c3c3c3c', 'passport-saml#970@d4d4d4d', 'passport-saml#960@f6f6f6f'],
    );
    assert.ok(!jobs.some((job) => job.upstreamPr === 965), 'cancelled/in-progress runs and a green status are not red');
    assert.ok(!jobs.some((job) => job.upstreamPr === 980), 'human PRs are ignored');
  });

  it('builds complete jobs, with multi-package versions from the body', () => {
    const [chai, multi, eslint] = jobs;
    assert.deepEqual(chai, {
      id: 'passport-saml#994@a1b2c3d',
      repo: 'passport-saml',
      upstreamPr: 994,
      title: 'Bump chai from 4.5.0 to 6.3.0',
      packages: [{ name: 'chai', from: '4.5.0', to: '6.3.0' }],
      headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      body: 'Bumps [chai](https://github.com/chaijs/chai) from 4.5.0 to 6.3.0.',
      createdAt: '2026-09-27T08:15:00Z',
    });
    assert.deepEqual(multi.packages, [
      { name: 'serialize-javascript', from: '6.0.0', to: '6.0.2' },
      { name: 'mocha', from: '10.2.0', to: '11.7.1' },
    ]);
    assert.equal(eslint.body, '');
  });

  it('follows check-run pages and only asks for the combined status when no check run failed', () => {
    const keys = calls.map((call) => call.key);
    assert.ok(keys.some((k) => k.endsWith('/d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4/check-runs?per_page=100&page=2')));
    assert.ok(!keys.some((k) => k.includes('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678/status')));
    assert.ok(!keys.some((k) => /b[012]b[012]b[012]/.test(k)), 'skipped and human PRs cost no API calls');
  });

  it('logs skips and one line per red PR', () => {
    const messages = logLines.map((line) => line.replace(/^\d\d:\d\d {2}scout {6}/, ''));
    assert.deepEqual(messages, [
      'passport-saml#994 chai 4.5.0 → 6.3.0, red since 2026-09-27',
      'passport-saml#990 skipped (grouped)',
      'passport-saml#985 skipped (subdirectory)',
      'passport-saml#975 serialize-javascript 6.0.0 → 6.0.2, mocha 10.2.0 → 11.7.1, red since 2026-09-10',
      'passport-saml#970 eslint-plugin-mocha 10.5.0 → 12.0.0, red since 2026-09-05',
      'passport-saml#960 chai-as-promised 7.1.1 → 8.0.1, red since 2026-08-30',
      'passport-saml: 4 red bot PRs queued',
    ]);
  });

  it("replaces only this repo's jobs in state/queue.json", async () => {
    const queue = await readJson(queuePath());
    assert.deepEqual(
      queue.map((job) => job.id),
      ['leasot#343@1234567', ...jobs.map((job) => job.id)],
    );
  });
});

describe('scout with an old-format queue', () => {
  let tmp;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-oldqueue-'));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp, 'state');
    process.env.NIGHT_SHIFT_RUNS_DIR = path.join(tmp, 'runs');
    process.env.NIGHT_SHIFT_QUIET = '1';
  });

  after(async () => {
    delete process.env.NIGHT_SHIFT_STATE_DIR;
    delete process.env.NIGHT_SHIFT_RUNS_DIR;
    delete process.env.NIGHT_SHIFT_QUIET;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('ignores a non-array queue.json, logs it, and starts from an empty list', async () => {
    await writeJsonAtomic(queuePath(), { repos: ['yaml'], snippets: [{ id: 'old' }] });
    const prKey = '/repos/node-saml/passport-saml/pulls?state=open&per_page=100';
    const checksKey =
      '/repos/node-saml/passport-saml/commits/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678/check-runs?per_page=100';
    const stub = stubFetch({
      [prKey]: { body: fixture[prKey].body.slice(0, 1) },
      [checksKey]: fixture[checksKey],
    });
    const gh = createGitHub({ token: 'test-token', fetch: stub.fetch, logger: () => {} });
    const jobs = await scout(target, { gh });

    assert.deepEqual(await readJson(queuePath()), jobs);
    assert.deepEqual(
      jobs.map((job) => job.id),
      ['passport-saml#994@a1b2c3d'],
    );
    const logFile = path.join(tmp, 'runs', localDate(), 'night.log');
    assert.match(await fs.readFile(logFile, 'utf8'), /queue {6}ignoring old-format state\/queue\.json/);
  });
});

describe('scout CLI', () => {
  it('rejects an unknown target before calling GitHub', () => {
    assert.throws(
      () =>
        execFileSync(process.execPath, ['src/agents/scout.mjs', 'nope'], {
          cwd: root,
          stdio: 'pipe',
          env: { ...process.env, GITHUB_TOKEN: '', NIGHT_SHIFT_QUIET: '1' },
        }),
      (err) => err.status === 1 && /unknown target "nope" \(known: barrelsby, passport-saml, leasot, client_js, pino-caller, mercurius-federation, awesome-typescript-examples\)/.test(String(err.stderr)),
    );
  });
});
