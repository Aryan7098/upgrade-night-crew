import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { computeFacts, report } from '../src/agents/reporter.mjs';
import { renderDiscordReport } from '../src/crew.mjs';
import { createGitHub } from '../src/github.mjs';
import { isReportOpening, PAGE_COLORS, PAGE_CONTRAST, PROJECT_URL, renderHtml, renderTemplate } from '../src/agents/reporter.mjs';
import { assertReportWrite, indexHtml, publishReport, readReportLink, reportLinkPath, reportRepoSetting, reportSiteSetting, REPORTS_BRANCH, waitForPage } from '../src/publish.mjs';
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

// ---------------------------------------------------------------------------
// The report as a web page (GitHub Pages on night-shift/reports, REPORT_SITE).

const contents = (file) => `/repos/${REPO}/contents/${file}`;
const HTML = contents('runs/2026-12-22/morning-report.html');
const NOJEKYLL = contents('.nojekyll');
const INDEX = contents('index.html');
const get = (p) => `${p}?ref=night-shift%2Freports`;
const SITE = 'https://me.github.io/reports';
const PAGE = `${SITE}/runs/2026-12-22/morning-report.html`;
const SITE_ENV = { ...ENV, REPORT_SITE: `${SITE}/` };
/** Every file new on an existing branch; `over` changes answers. */
const allRoutes = (over = {}) => ({
  [BRANCH_REF]: { body: {} },
  ...Object.fromEntries([FILE, HTML, NOJEKYLL, INDEX].flatMap((p) => [[get(p), { status: 404, body: {} }], [p, { status: 201, body: {} }]])),
  ...over,
});
/** A fake clock and a fake site that answers 200 from the `liveAt`-th request on (never with Infinity). */
function fakeSite(liveAt = 1) {
  let t = 0;
  const asked = [];
  return {
    asked,
    elapsed: () => t,
    site: {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      fetch: async (url) => {
        asked.push({ url, at: t });
        return { status: asked.length >= liveAt ? 200 : 404 };
      },
    },
  };
}

describe('the morning report as a web page', () => {
  it('publishes the markdown, the page, an empty .nojekyll and an index.html that sends visitors to the newest report', async () => {
    const { gh: client, calls } = gh(allRoutes());
    const url = await publishReport({ folder: '2026-12-22', markdown: '# md\n', html: '<!doctype html><p>page</p>', env: ENV, gh: client, logger, root });
    assert.equal(url, URL, 'without REPORT_SITE Discord links to the markdown file');
    const writes = calls.filter((c) => c.method !== 'GET');
    assert.deepEqual(writes.map((c) => c.key), [FILE, HTML, NOJEKYLL, INDEX]);
    for (const w of writes) {
      const body = JSON.parse(w.body);
      assert.equal(body.branch, 'night-shift/reports');
      assert.match(body.message, /\[skip ci\]$/);
    }
    const text = (key) => Buffer.from(JSON.parse(writes.find((w) => w.key === key).body).content, 'base64').toString('utf8');
    assert.equal(text(HTML), '<!doctype html><p>page</p>');
    assert.equal(text(NOJEKYLL), '');
    const index = text(INDEX);
    assert.match(index, /<meta http-equiv="refresh" content="0; url=runs\/2026-12-22\/morning-report\.html">/);
    assert.match(index, /<a href="runs\/2026-12-22\/morning-report\.html">/);
    assert.ok(!/<script/i.test(index));
    assert.equal(JSON.parse(readFileSync(reportLinkPath('2026-12-22', root), 'utf8')).page, 'off');
  });

  it('the write guard allows only runs/ files, .nojekyll and index.html, on night-shift/reports, in REPORT_REPO', () => {
    const put = (file, branch = REPORTS_BRANCH, repo = REPO) => () => assertReportWrite(REPO, 'PUT', `/repos/${repo}/contents/${file}`, { branch });
    for (const ok of ['runs/2026-12-22/morning-report.md', 'runs/2026-12-22/rebuilt/morning-report.html', '.nojekyll', 'index.html']) assert.doesNotThrow(put(ok), ok);
    assert.doesNotThrow(() => assertReportWrite(REPO, 'POST', `/repos/${REPO}/git/refs`, { ref: 'refs/heads/night-shift/reports' }));
    for (const bad of ['README.md', 'runs/x', 'runs/../index.html', 'runs/%2E%2E/a/b', 'runs/2026/../../x', '.github/workflows/ci.yml', 'docs/index.html', 'index.htm', '.nojekyll/x']) assert.throws(put(bad), /only writes runs\/ files/, bad);
    assert.throws(put('index.html', 'main'), /only writes/, 'another branch');
    assert.throws(put('index.html', REPORTS_BRANCH, 'me/other'), /only writes/, 'another repo');
    assert.throws(() => assertReportWrite(REPO, 'DELETE', contents('index.html'), { branch: REPORTS_BRANCH }), /only writes/);
    assert.throws(() => assertReportWrite(REPO, 'POST', `/repos/${REPO}/git/refs`, { ref: 'refs/heads/main' }), /only writes/);
  });

  it('a refused write never sends a request', async () => {
    const sent = [];
    const client = { request: async (method, p) => (sent.push(`${method} ${p}`), method === 'GET' ? { data: {} } : assert.fail('no write')) };
    const url = await publishReport({ folder: '..', markdown: 'x', html: 'y', env: ENV, gh: client, logger, root });
    assert.equal(url, null);
    assert.deepEqual(sent, []);
    assert.match(logs.at(-1), /not a runs\/ folder name/);
  });

  it('REPORT_SITE: unset, a valid https:// URL without the trailing slash, or refused', () => {
    assert.equal(reportSiteSetting({}), null);
    assert.equal(reportSiteSetting({ REPORT_SITE: '  ' }), null);
    assert.equal(reportSiteSetting({ REPORT_SITE: 'https://aryan7098.github.io/upgrade-night-crew/' }), 'https://aryan7098.github.io/upgrade-night-crew');
    assert.equal(reportSiteSetting({ REPORT_SITE: 'https://reports.example.test' }), 'https://reports.example.test');
    assert.equal(reportSiteSetting({ REPORT_SITE: 'https://me.github.io/reports///' }), 'https://me.github.io/reports', 'every trailing slash goes');
    assert.equal(reportSiteSetting({ REPORT_SITE: 'https://me.github.io//' }), 'https://me.github.io');
    for (const bad of ['http://me.github.io/r', 'me.github.io/r', 'https://', 'ftp://x/y', 'https://u:p@me.github.io/r', 'https://me.github.io/r?x=1', 'https://me.github.io/r#top', 'javascript:alert(1)']) {
      assert.match(reportSiteSetting({ REPORT_SITE: bad }).error, /REPORT_SITE must be/, bad);
    }
  });

  it('the page answers at once: Discord links to it, and report-link.json keeps both links', async () => {
    const { gh: client } = gh(allRoutes());
    const fake = fakeSite(1);
    const url = await publishReport({ folder: '2026-12-22', markdown: 'm', html: 'h', env: SITE_ENV, gh: client, logger, root, site: fake.site });
    assert.equal(url, PAGE);
    assert.deepEqual(fake.asked.map((a) => a.url), [PAGE]);
    const saved = JSON.parse(readFileSync(reportLinkPath('2026-12-22', root), 'utf8'));
    assert.deepEqual([saved.url, saved.markdownUrl, saved.pageUrl, saved.page], [PAGE, URL, PAGE, 'live']);
    assert.equal(await readReportLink('2026-12-22', root), PAGE, 'crew uses the chosen link');
    const discord = renderDiscordReport(computeFacts({ night: '2026-12-22', date: '2026-12-23' }), { reportUrl: PAGE });
    assert.match(discord, new RegExp(`📖 \\*\\*Read the full story\\*\\*: \\[the morning report page\\]\\(<${PAGE.replaceAll('.', '\\.')}>\\)$`));
    assert.ok(isReportOpening(discord), 'the opening line is still recognised');
  });

  it('the page answers late: asked every 5 s until it does', async () => {
    const { gh: client } = gh(allRoutes());
    const fake = fakeSite(4);
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'm', html: 'h', env: SITE_ENV, gh: client, logger, root, site: fake.site }), PAGE);
    assert.deepEqual(fake.asked.map((a) => a.at), [0, 5000, 10000, 15000]);
  });

  it('the page never answers: 2 minutes at most, then the markdown link, and the log says why', async () => {
    const { gh: client } = gh(allRoutes());
    const fake = fakeSite(Infinity);
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'm', html: 'h', env: SITE_ENV, gh: client, logger, root, site: fake.site }), URL);
    assert.equal(fake.asked.length, 25, 'at 0, 5, ... 120 s');
    assert.equal(fake.elapsed(), 120_000);
    assert.match(logs.at(-1), /did not answer 200 \(it answered 404 after 120 s\), linking to the markdown file/);
    assert.equal(JSON.parse(readFileSync(reportLinkPath('2026-12-22', root), 'utf8')).page, 'not-live');
    // A site that throws is the same: no answer, never a crash.
    let t = 0;
    const down = await waitForPage(PAGE, { now: () => t, sleep: async (ms) => { t += ms; }, fetch: async () => { throw Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }); } });
    assert.deepEqual(down, { live: false, why: 'no answer (ENOTFOUND) after 120 s' });
  });

  it('a failed page upload still leaves a working markdown link, and the site is not asked', async () => {
    const { gh: client, calls } = gh(allRoutes({ [HTML]: { status: 403, body: { message: 'Resource not accessible' } } }));
    const fake = fakeSite(1);
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'm', html: 'h', env: SITE_ENV, gh: client, logger, root, site: fake.site }), URL);
    assert.deepEqual(fake.asked, []);
    assert.ok(!calls.some((c) => c.key === INDEX), 'no index for a page that is not there');
    assert.ok(logs.some((l) => /the report page could not be published \(.*403.*\), linking to the markdown file/.test(l)), logs.join('\n'));
    assert.equal(JSON.parse(readFileSync(reportLinkPath('2026-12-22', root), 'utf8')).page, 'not-published');
  });

  it('a restart never publishes again: after the page went live, and after a kill during the wait', async () => {
    const { gh: client } = gh(allRoutes());
    await publishReport({ folder: '2026-12-22', markdown: 'm', html: 'h', env: SITE_ENV, gh: client, logger, root, site: fakeSite(1).site });
    const neverAsked = { fetch: async () => assert.fail('no page check on a restart') };
    assert.equal(await publishReport({ folder: '2026-12-22', markdown: 'm2', html: 'h2', env: SITE_ENV, gh: noCalls, logger, root, site: neverAsked }), PAGE);
    // Killed while waiting: the record says "checking" with the markdown link.
    mkdirSync(path.join(root, '2026-12-23'), { recursive: true });
    const md23 = URL.replace('2026-12-22', '2026-12-23');
    const { gh: c2 } = gh({ [BRANCH_REF]: { body: {} }, ...Object.fromEntries(['runs/2026-12-23/morning-report.md', 'runs/2026-12-23/morning-report.html', '.nojekyll', 'index.html'].flatMap((f) => [[get(contents(f)), { status: 404, body: {} }], [contents(f), { body: {} }]])) });
    const killed = { now: () => 0, sleep: async () => { throw new Error('killed'); }, fetch: async () => ({ status: 404 }) };
    assert.equal(await publishReport({ folder: '2026-12-23', markdown: 'm', html: 'h', env: SITE_ENV, gh: c2, logger, root, site: killed }), null);
    assert.equal(JSON.parse(readFileSync(reportLinkPath('2026-12-23', root), 'utf8')).page, 'checking');
    assert.equal(await publishReport({ folder: '2026-12-23', markdown: 'm', html: 'h', env: SITE_ENV, gh: noCalls, logger, root, site: neverAsked }), md23);
  });

  it('index.html escapes the folder and links it with no script', () => {
    const html = indexHtml('2026-12-22/rebuilt');
    assert.match(html, /url=runs\/2026-12-22\/rebuilt\/morning-report\.html/);
    assert.ok(!/<script/i.test(html));
  });
});

describe('the report page itself', () => {
  const NIGHT = '2026-12-22';
  const evil = 'evil<script>alert(1)</script>';
  const facts = computeFacts({
    night: NIGHT,
    date: NIGHT,
    ledger: [
      { id: `${evil}#1@abc1234`, status: 'passed', reason: '', prUrl: 'https://github.com/me/x/pull/3', night: NIGHT, at: `${NIGHT}T22:40:00` },
      { id: `${evil}#2@abc1235`, status: 'gave-up', reason: 'still failing after 3 Tirion attempts: <img src=x onerror=alert(1)>', night: NIGHT, at: `${NIGHT}T23:40:00` },
    ],
    logEvents: [{ ts: new Date(`${NIGHT}T22:30:00`).toISOString(), agent: 'night', message: 'shift started' }],
    states: {},
    repoNames: [evil],
    endedAt: `${NIGHT}T23:50:00`,
  });
  const html = renderHtml(renderTemplate(facts), facts);

  it('has no script, no external file, and escapes HTML in names and reasons', () => {
    assert.ok(!/<script/i.test(html), 'no script tag');
    assert.ok(!/<img|<link |<iframe|\ssrc="|@import|url\(/i.test(html), 'nothing external');
    assert.ok(!/<[a-z]+[^>]*\son\w+=/i.test(html), 'no event handler attribute');
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the reason is escaped');
    assert.ok(html.includes('evil&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('title, description, og:title, og:description and theme-color carry the real greeting and numbers', () => {
    const description = 'Hello! 1 ready, 1 beat us, cost unknown, 1h 20m';
    assert.match(html, new RegExp(`<meta name="description" content="${description}">`));
    assert.match(html, new RegExp(`<meta property="og:description" content="${description}">`));
    assert.match(html, /<title>Morning report 2026-12-22: 1 ready, 1 beat us<\/title>/);
    assert.match(html, /<meta property="og:title" content="Morning report 2026-12-22: 1 ready, 1 beat us">/);
    assert.match(html, /<meta name="theme-color" content="#b7c8b8">/);
    assert.equal(PAGE_COLORS.wall, '#b7c8b8');
    assert.match(html, new RegExp(`<footer>[^]*<a href="morning-report\\.md">The report as markdown</a> <a href="${PROJECT_URL}">The project on GitHub</a>[^]*</footer>`));
    assert.equal((html.match(/<footer>[^]*<\/footer>/)[0].match(/<a /g) ?? []).length, 2, 'nothing else in the footer');
  });

  it('the rebuilt 22 December page keeps its numbers', () => {
    const page = readFileSync(new globalThis.URL('../runs/2026-12-22/rebuilt/morning-report.html', import.meta.url), 'utf8');
    assert.match(page, /<meta name="description" content="Good morning! 8 ready, 14 beat us, \$9\.58, 9h 59m">/);
    assert.match(page, /<div><dt>Ready<\/dt><dd>8<\/dd><\/div><div class="no"><dt>Beat us<\/dt><dd>14<\/dd><\/div>/);
    assert.match(page, /<dt>Tirion cost<\/dt><dd>\$9\.58<\/dd>/);
    assert.match(page, /<small>Ready: 7 upgrades \+ 1 base\.<br>Beat us: 12 upgrades \+ 2 bases\.<\/small>/);
    assert.ok(!/<script/i.test(page));
  });

  it('every text colour reaches 4.5:1 against the opaque colour behind it, also where the wall fades', () => {
    const lum = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    for (const [fg, bg, where] of PAGE_CONTRAST) assert.ok(ratio(PAGE_COLORS[fg], PAGE_COLORS[bg]) >= 4.5, `${where}: ${ratio(PAGE_COLORS[fg], PAGE_COLORS[bg]).toFixed(2)}`);
    // Text boxes are opaque: no see-through white over the gradient.
    assert.ok(!/background: rgba\(255, 255, 255/.test(html));
  });

  it('nothing forces sideways scrolling at 375 px: long words wrap, one card per row, the clock fits', () => {
    assert.match(html, /\.wrap\{[^}]*overflow-wrap:anywhere/);
    assert.match(html, /\.hero\{[^}]*overflow:hidden/, 'the 3D clock never widens the page');
    assert.match(html, /@media\(max-width:520px\)\{\.rack\{grid-template-columns:1fr/);
    assert.match(html, /@media\(max-width:820px\)\{[^@]*table,tbody,tr,td\{display:block\}/);
    // 375 px less 2 x 18 px of padding: nothing fixed may be wider.
    const widths = [...html.matchAll(/(?<![-\w])width:(\d{1,5})px/g)].map((m) => Number(m[1]));
    assert.ok(widths.length > 0 && widths.every((w) => w <= 339), widths.join(', '));
  });
});
