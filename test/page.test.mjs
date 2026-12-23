import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { clockHands, computeFacts, isReportOpening, renderHtml, renderTemplate, tallySvg } from '../src/agents/reporter.mjs';
import { renderDiscordReport } from '../src/crew.mjs';

const NIGHT = '2026-12-22';
const local = (hhmm, day = NIGHT) => `${day}T${hhmm}:00`;
const iso = (hhmm, day = NIGHT) => new Date(local(hhmm, day)).toISOString();

/** A night with `ready` green upgrades and `failed` gave-ups, all in one repo. */
function nightFacts({ ready = 0, failed = 0, repo = 'demo', start = '22:30', end = '23:50', cost = true, extra = {} } = {}) {
  const ledger = [];
  const states = {};
  for (let i = 0; i < ready; i += 1) {
    const n = 100 + i;
    ledger.push({ id: `${repo}#${n}@abc${i}`, status: 'passed', reason: '', prUrl: `https://github.com/me/${repo}/pull/${n}`, night: NIGHT, at: local('22:40') });
    states[`${repo}#${n}`] = { attempts: [] };
  }
  for (let i = 0; i < failed; i += 1) {
    const n = 500 + i;
    ledger.push({ id: `${repo}#${n}@def${i}`, status: 'gave-up', reason: 'still failing after 3 Tirion attempts: TypeError: x', night: NIGHT, at: local('23:10') });
    states[`${repo}#${n}`] = { attempts: cost ? [{ status: 'pushed', costUsd: 0.25, at: iso('23:00') }] : [] };
  }
  const logEvents = start ? [{ ts: iso(start), agent: 'night', message: 'shift started' }] : [];
  return computeFacts({ night: NIGHT, date: NIGHT, ledger, logEvents, states, repoNames: [repo], learned: { fixes: [], lessons: [] }, endedAt: end ? local(end) : null, ...extra });
}
const page = (facts) => renderHtml(renderTemplate(facts), facts);
const cards = (html) => (html.match(/<li class="(?:base|tirion|green)"><article class="card">/g) ?? []).length;

describe('the punch-clock page', () => {
  it('nothing ready: the plain text and no rack', () => {
    const html = page(nightFacts({ failed: 2 }));
    assert.match(html, /<p class="sub empty">Nothing is ready for review this time\.<\/p>/);
    assert.ok(!html.includes('class="rack"'));
  });

  it('one ready: one card, singular count, no stamp, the label links to the PR', () => {
    const html = page(nightFacts({ ready: 1 }));
    assert.equal(cards(html), 1);
    assert.match(html, /<p class="sub">1 card in the rack, waiting for your review\. Nothing has been merged\.<\/p>/);
    assert.ok(!html.includes('class="mark"'));
    assert.match(html, /<li class="green"><article class="card"><h3><b>#100<\/b>demo<\/h3><p>Green with no code change\.<\/p><\/article><div class="lip"><a href="https:\/\/github\.com\/me\/demo\/pull\/100">PR 100<\/a><\/div><\/li>/);
  });

  it('30 ready: 30 cards in the report order and a plural count', () => {
    const facts = nightFacts({ ready: 30 });
    const html = page(facts);
    assert.equal(cards(html), 30);
    assert.match(html, /30 cards in the rack, each waiting for your review\./);
    const order = [...html.matchAll(/<h3><b>#(\d+)<\/b>/g)].map((m) => Number(m[1]));
    assert.deepEqual(order, facts.view.list.map((item) => Number(item.label.split('#')[1])));
  });

  it('0, 5, 7 and 26 failures: tally marks in groups of five, only the number above 25', () => {
    assert.match(page(nightFacts({ ready: 1 })), /Nothing beat us: every job that reached the crew was proven or is waiting\./);
    const five = page(nightFacts({ failed: 5 }));
    assert.match(five, /<td class="n"><b>5<\/b><svg class="tally" width="39" height="26" aria-hidden="true">(?:<path d="M\d+ 3l1 20"\/>){4}<path d="M-1 21L35 5"\/><\/svg><\/td>/);
    const seven = page(nightFacts({ failed: 7 }));
    assert.match(seven, /<b>7<\/b><svg class="tally" width="65" height="26" aria-hidden="true">(?:<path [^>]*\/>){5}<path d="M47 3l1 20"\/><path d="M56 3l1 20"\/><\/svg>/);
    const many = page(nightFacts({ failed: 26 }));
    assert.match(many, /<td class="n"><b>26<\/b><\/td>/);
    assert.equal(tallySvg(26), '');
    assert.equal((tallySvg(25).match(/L\d+ 5"/g) ?? []).length, 5);
  });

  it('What beat us puts the biggest repo first', () => {
    const facts = nightFacts({ failed: 1 });
    facts.view.beat = [{ repo: 'small', count: 1, why: 'a' }, { repo: 'big', count: 4, why: 'b' }, { repo: 'tie', count: 1, why: 'c' }];
    const rows = [...page(facts).matchAll(/<tr><td>([a-z]+)<\/td>/g)].map((m) => m[1]);
    assert.deepEqual(rows, ['big', 'small', 'tie']);
  });

  it('a very long repo name wraps instead of widening the page', () => {
    const repo = `x${'very-long-repo-name-'.repeat(12)}y`;
    const html = page(nightFacts({ ready: 1, failed: 1, repo }));
    assert.ok(html.includes(`<b>#100</b>${repo}</h3>`));
    assert.match(html, /\.card h3\{[^}]*overflow-wrap:anywhere/);
    assert.match(html, /\.wrap\{[^}]*overflow-wrap:anywhere/);
    assert.match(html, /td\{[^}]*overflow-wrap:anywhere/);
  });

  it('HTML in names and reasons is escaped everywhere, and there is no script, external file or url()', () => {
    const repo = 'evil<b onmouseover=alert(1)>';
    const html = page(nightFacts({ ready: 1, failed: 1, repo }));
    assert.ok(!html.includes('<b onmouseover'));
    assert.ok(html.includes('evil&lt;b onmouseover=alert(1)&gt;'));
    assert.ok(!/<script|<link |<iframe|\ssrc="|@import|url\(/i.test(html));
  });

  it('with no Omega score there is no stamp; with one, a stamp without the emoji', () => {
    const facts = nightFacts({ ready: 1 });
    assert.ok(!page(facts).includes('class="score"'));
    facts.omegaScore = "🎯 Omega's score: 1 of 1 ready result has full proof; 1 of 1 job ended with a real test answer.";
    assert.match(page(facts), /<p class="score">Omega&#39;s score: 1 of 1 ready result has full proof;/);
  });

  it('the clock shows the end time; an unknown end time or cost shows no hands and "?"', () => {
    assert.deepEqual(clockHands('08:30'), { hour: 255, minute: 180 });
    assert.deepEqual(clockHands('23:50'), { hour: 355, minute: 300 });
    for (const bad of ['', null, '24:00', '7:60', '08', 'a:b']) assert.equal(clockHands(bad), null, String(bad));
    const known = page(nightFacts({ ready: 1 }));
    assert.match(known, /transform="rotate\(355\)"\/><path d="M0 16V-78" stroke-width="5" transform="rotate\(300\)"\/>/);
    const unknown = page(nightFacts({ ready: 1, failed: 1, start: null, end: null, cost: false }));
    assert.ok(!unknown.includes('M0 12V-48'), 'no hands');
    for (const label of ['In', 'Out', 'On shift', 'Tirion cost']) assert.match(unknown, new RegExp(`<dt>${label}</dt><dd>\\?</dd>`), label);
    assert.match(unknown, /<h2>Night shift, 22 Dec 2026<\/h2>/);
  });

  it('a report that greets "Good evening": the greeting without emoji, and Discord still opens as a report', () => {
    const facts = nightFacts({ ready: 1, start: '16:19', end: '18:00' });
    const html = page(facts);
    assert.match(html, /<h1>Good evening! The night crew is clocking out\.<\/h1>/);
    assert.ok(!/<h1>[^<]*\p{Extended_Pictographic}/u.test(html));
    assert.ok(isReportOpening(renderDiscordReport(facts)));
  });

  it('the clock drawing is hidden from screen readers, the card is not; focus shows; motion can be turned off', () => {
    const html = page(nightFacts({ ready: 1 }));
    assert.match(html, /<div class="box" aria-hidden="true">/);
    assert.match(html, /<\/div><div class="feed"><section class="ticket">/, 'the card sits outside the hidden box');
    assert.match(html, /a:focus-visible,summary:focus-visible\{outline:3px solid/);
    assert.match(html, /@media\(prefers-reduced-motion:reduce\)\{\.ticket\{animation:none\}\.card\{transition:none\}\}/);
  });

  it('star, villain and caught that did not happen are left out', () => {
    const facts = nightFacts({ failed: 1 });
    assert.ok(!facts.view.star && !facts.view.villain && !facts.view.caught);
    assert.ok(!page(facts).includes('class="notes"'));
  });
});
