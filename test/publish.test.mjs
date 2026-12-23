import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { computeFacts, report } from '../src/agents/reporter.mjs';
import { renderDiscordReport } from '../src/crew.mjs';
import { createGitHub } from '../src/github.mjs';
import { publishReport, readReportLink, reportLinkPath, reportRepoSetting, REPORTS_BRANCH } from '../src/publish.mjs';
import { stubFetch } from './fixtures/stub-fetch.mjs';

const REPO = 'me/reports';
const ENV = { REPORT_REPO: REPO, GITHUB_TOKEN: 'fake-token-for-publish-tests' };
const BRANCH_REF = `/repos/${REPO}/git/ref/heads/night-shift/reports`;
const FILE = `/repos/${REPO}/contents/runs/2026-12-22/morning-report.md`;
const FILE_GET = `${FILE}?ref=night-shift%2Freports`;
const URL = `https://github.com/${REPO}/blob/night-shift/reports/runs/2026-12-22/morning-report.md`;

let root;
let logs;
const logger = (agent, message) => logs.push(`${agent} ${message}`);
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'night-crew-publish-'));
  mkdirSync(path.join(root, '2026-12-22'), { recursive: true });
  logs = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const gh = (routes) => {
  const stub = stubFetch(routes);
  return { gh: createGitHub({ token: ENV.GITHUB_TOKEN, fetch: stub.fetch, logger: () => {}, maxRetries: 0 }), calls: stub.calls };
};
// A client that must never be used.
const noCalls = { request: async () => assert.fail('no GitHub call expected') };

describe('publish the morning report (REPORT_REPO)', () => {
  it('is off by default and when REPORT_REPO is not owner/repo: no GitHub call, the local path stays', async () => {
    assert.equal(reportRepoSetting({}), null);
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'x', env: {}, gh: noCalls, logger, root }), null);
    assert.deepEqual(reportRepoSetting({ REPORT_REPO: 'me/reports/x' }), { error: 'REPORT_REPO must be owner/repo, got "me/reports/x"' });
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'x', env: { REPORT_REPO: 'nope' }, gh: noCalls, logger, root }), null);
    assert.match(logs.at(-1), /not publishing the morning report: REPORT_REPO must be owner\/repo/);
  });

  it('creates night-shift/reports from the default branch, puts the file with [skip ci], saves the link; a restart does not publish again', async () => {
    const { gh: client, calls } = gh({
      [BRANCH_REF]: { status: 404, body: { message: 'Not Found' } },
      [`/repos/${REPO}`]: { body: { default_branch: 'main' } },
      [`/repos/${REPO}/git/ref/heads/main`]: { body: { object: { sha: 'abc123' } } },
      [`/repos/${REPO}/git/refs`]: { status: 201, body: {} },
      [FILE_GET]: { status: 404, body: { message: 'Not Found' } },
      [FILE]: { status: 201, body: {} },
    });
    const url = await publishReport({ folder: '2026-12-22', markdown: '🌅 **Good morning!**\n', env: ENV, gh: client, logger, root });
    assert.equal(url, URL);
    const writes = calls.filter((c) => c.method !== 'GET');
    assert.deepEqual(writes.map((c) => `${c.method} ${c.key}`), [`POST /repos/${REPO}/git/refs`, `PUT ${FILE}`]);
    assert.deepEqual(JSON.parse(writes[0].body), { ref: `refs/heads/${REPORTS_BRANCH}`, sha: 'abc123' });
    const put = JSON.parse(writes[1].body);
    assert.equal(put.branch, 'night-shift/reports', 'never another branch');
    assert.match(put.message, /\[skip ci\]/);
    assert.equal(Buffer.from(put.content, 'base64').toString('utf8'), '🌅 **Good morning!**\n');
    assert.equal(await readReportLink('2026-12-22', root), URL);

    // A restart: the link is saved, nothing is written again.
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'changed', env: ENV, gh: noCalls, logger, root }), URL);
    assert.match(logs.at(-1), /already published, not publishing it again/);
  });

  it('updates the file when the branch and file exist (with the file sha)', async () => {
    const { gh: client, calls } = gh({
      [BRANCH_REF]: { body: { object: { sha: 'r1' } } },
      [FILE_GET]: { body: { sha: 'f1' } },
      [FILE]: { body: {} },
    });
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'x', env: ENV, gh: client, logger, root }), URL);
    assert.equal(JSON.parse(calls.find((c) => c.method === 'PUT').body).sha, 'f1');
    assert.ok(!calls.some((c) => c.method === 'POST'), 'the branch is not created again');
  });

  it('a failure or no answer is logged, saves no link and gives the local path; it never throws', async () => {
    const { gh: client } = gh({ [BRANCH_REF]: { body: {} }, [FILE_GET]: { status: 404, body: {} }, [FILE]: { status: 403, body: { message: 'Resource not accessible' } } });
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'x', env: ENV, gh: client, logger, root }), null);
    assert.match(logs.at(-1), /could not publish the morning report to me\/reports \(.*403.*\), using the local path/);
    assert.ok(!existsSync(reportLinkPath('2026-12-22', root)));
    const started = Date.now();
    const hang = { request: () => new Promise(() => {}) };
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'x', env: ENV, gh: hang, logger, root, timeoutMs: 50 }), null);
    assert.ok(Date.now() - started < 2000, 'it does not delay the report');
    assert.match(logs.at(-1), /no answer after/);
  });

  it('report() publishes after writing the files, and Discord links to it; without REPORT_REPO it keeps the local path', async () => {
    const { gh: client } = gh({ [BRANCH_REF]: { body: {} }, [FILE_GET]: { status: 404, body: {} }, [FILE]: { body: {} } });
    const base = { night: '2026-12-22', date: '2026-12-23', folder: '2026-12-22', runsDir: root, ledger: [], logEvents: [], states: {}, queue: [], repoNames: [], learned: { fixes: [], lessons: [] }, generate: null, logger };
    const facts = await report({ ...base, env: ENV, publishGh: client });
    assert.equal(facts.reportUrl, URL);
    assert.ok(existsSync(path.join(root, '2026-12-22', 'morning-report.md')));
    assert.match(renderDiscordReport(facts, { reportUrl: await readReportLink('2026-12-22', root) }), /📖 \*\*Read the full story\*\*: \[morning-report\.md\]\(<https:\/\/github\.com\/me\/reports\/blob\/night-shift\/reports\/runs\/2026-12-22\/morning-report\.md>\)$/);
    // The second report of the same shift (a restart) publishes nothing.
    const again = await report({ ...base, env: ENV, publishGh: noCalls });
    assert.equal(again.reportUrl, URL);

    rmSync(reportLinkPath('2026-12-22', root));
    const local = await report({ ...base, env: {}, publishGh: noCalls });
    assert.equal(local.reportUrl, null);
    assert.match(renderDiscordReport(computeFacts({ night: '2026-12-22', date: '2026-12-23' })), /📖 \*\*Read the full story\*\*: `runs\/2026-12-22\/morning-report\.md`$/);
    assert.ok(readFileSync(path.join(root, '2026-12-22', 'morning-report.md'), 'utf8').length > 0);
  });
});
