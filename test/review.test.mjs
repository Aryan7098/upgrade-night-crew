import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';

import { loadLessons, openMemory } from '../src/memory.mjs';
import { closingComment, review } from '../src/review.mjs';

const targets = [
  { name: 'barrelsby', fork: 'Aryan7098/barrelsby' },
  { name: 'leasot', fork: 'Aryan7098/leasot' },
];

function stubGh(routes) {
  return {
    calls: [],
    async getAll(route) {
      this.calls.push(route);
      const value = routes[route];
      if (!value) throw new Error(`unexpected GET ${route}`);
      return value;
    },
  };
}

describe('review: closing comments become repo lessons', () => {
  let tmp;
  const quiet = () => {};

  beforeEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = mkdtempSync(path.join(os.tmpdir(), 'night-crew-review-'));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp, 'state');
  });

  after(() => {
    delete process.env.NIGHT_SHIFT_STATE_DIR;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it('closingComment picks the last non-crew, non-bot comment and ignores gate comments', () => {
    const comments = [
      { id: 1, user: { login: 'Aryan7098' }, body: '<!-- night-shift-gate passed abc1234 --> gate' },
      { id: 2, user: { login: 'dependabot[bot]' }, body: 'Dependabot rebased.' },
      { id: 3, user: { login: 'maintainer' }, body: 'Please keep Node 18 support.' },
      { id: 4, user: { login: 'dependabot[bot]' }, body: '<!-- night-shift-gate gate-failed -->' },
    ];
    assert.deepEqual(closingComment(comments), comments[2]);
    assert.equal(closingComment([]), null);
    assert.equal(closingComment([comments[0], { id: 5, user: { login: 'github-actions[bot]' }, body: 'build failed' }]), null);
    assert.equal(closingComment([{ id: 6, user: { login: 'x' }, body: '   ' }]), null);
  });

  it('stores closing comments from closed-unmerged night-shift PRs and skips merged, unlabelled, or uncommented ones', async () => {
    const gh = stubGh({
      '/repos/Aryan7098/barrelsby/pulls?state=closed&labels=night-shift&per_page=100': [
        { number: 7, state: 'closed', merged_at: null },
        { number: 8, state: 'closed', merged_at: '2026-12-21T05:00:00Z' }, // merged: not a rejection
        { number: 9, state: 'closed', merged_at: null },
        { number: 10, state: 'open', merged_at: null },
      ],
      '/repos/Aryan7098/barrelsby/issues/7/comments?per_page=100': [
        { id: 101, user: { login: 'Aryan7098' }, body: '<!-- night-shift-gate passed abc -->' },
        { id: 102, user: { login: 'bencoveney' }, body: 'Do not drop Node 18; use a dynamic import instead.' },
      ],
      '/repos/Aryan7098/barrelsby/issues/9/comments?per_page=100': [
        { id: 103, user: { login: 'Aryan7098' }, body: '<!-- night-shift-gate passed abc -->' },
      ],
      '/repos/Aryan7098/leasot/pulls?state=closed&labels=night-shift&per_page=100': [
        { number: 3, state: 'closed', merged_at: null },
      ],
      '/repos/Aryan7098/leasot/issues/3/comments?per_page=100': [
        { id: 201, user: { login: 'pgilad' }, body: 'Keep the typedoc peer range; do not force TypeScript 7.' },
      ],
    });

    const out = await review({ targets, gh, logger: quiet, night: '2026-12-22' });
    assert.equal(out.reviewed, 3);
    assert.equal(out.learned, 2);
    assert.equal(out.skipped, 1);
    assert.deepEqual(out.prs, [
      { repo: 'barrelsby', pr: 7, commentId: 102 },
      { repo: 'leasot', pr: 3, commentId: 201 },
    ]);
    assert.ok(!gh.calls.some((r) => r.includes('/pulls/8/')), 'merged PRs are not read');

    const store = openMemory();
    assert.deepEqual(await loadLessons('barrelsby', { store }), ['Do not drop Node 18; use a dynamic import instead.']);
    assert.deepEqual(await loadLessons('leasot', { store }), ['Keep the typedoc peer range; do not force TypeScript 7.']);

    // Running review again the next morning learns nothing new.
    const again = await review({ targets, gh, logger: quiet, night: '2026-12-23' });
    assert.equal(again.reviewed, 3);
    assert.equal(again.learned, 0);
    assert.equal(again.skipped, 3);
    assert.equal((await loadLessons('barrelsby', { store: openMemory() })).length, 1);
  });

  it('a PR the crew closed to trigger SonarQube and has not reopened yet is not a review', async () => {
    const gh = stubGh({
      '/repos/Aryan7098/barrelsby/pulls?state=closed&labels=night-shift&per_page=100': [{ number: 22, state: 'closed', merged_at: null }],
      '/repos/Aryan7098/leasot/pulls?state=closed&labels=night-shift&per_page=100': [],
    });
    const states = { 'barrelsby#727': { reopenPending: { pr: 22, sha: 'abc' } } };
    const out = await review({ targets, gh, logger: quiet, states });
    assert.deepEqual([out.reviewed, out.learned], [0, 0]);
    assert.ok(!gh.calls.some((r) => r.includes('/issues/22/')), 'its comments are never read');
  });

  it('an empty review learns nothing', async () => {
    const gh = stubGh({
      '/repos/Aryan7098/barrelsby/pulls?state=closed&labels=night-shift&per_page=100': [],
      '/repos/Aryan7098/leasot/pulls?state=closed&labels=night-shift&per_page=100': [],
    });
    const out = await review({ targets, gh, logger: quiet });
    assert.deepEqual({ reviewed: out.reviewed, learned: out.learned, skipped: out.skipped }, { reviewed: 0, learned: 0, skipped: 0 });
  });
});
