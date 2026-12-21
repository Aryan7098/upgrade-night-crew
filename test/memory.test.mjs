import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';

import {
  learnedOn,
  loadGuidance,
  loadHints,
  loadLessons,
  memoryFile,
  openMemory,
  rememberFix,
  rememberLesson,
} from '../src/memory.mjs';

describe('crew memory (Omega memory event log)', () => {
  let tmp;
  const quiet = () => {};

  beforeEach(() => {
    if (tmp && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
    tmp = mkdtempSync(path.join(os.tmpdir(), 'night-crew-memory-'));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp, 'state');
    process.env.NIGHT_SHIFT_RUNS_DIR = path.join(tmp, 'runs');
  });

  after(() => {
    delete process.env.NIGHT_SHIFT_STATE_DIR;
    delete process.env.NIGHT_SHIFT_RUNS_DIR;
  });

  it('stores one fix hint per bumped package after a pass and is idempotent per head/PR', async () => {
    const store = openMemory();
    assert.equal(memoryFile(), path.join(tmp, 'state', 'memory', 'night-shift.jsonl'));
    assert.equal(memoryFile().includes(`${path.sep}state${path.sep}memory${path.sep}`), true);

    const stored = await rememberFix({
      repo: 'barrelsby',
      packages: [{ name: 'yargs', from: '17.7.2', to: '18.0.0' }, { name: 'chalk', from: '4.1.2', to: '5.3.0' }],
      summary: 'switched to an ESM import in src/index.js',
      filesChanged: ['src/index.js', 'package.json'],
      prUrl: 'https://github.com/Aryan7098/barrelsby/pull/7',
      head: 'abcdef1234567890',
      night: '2026-12-21',
      store,
      logger: quiet,
    });
    assert.equal(stored.length, 2);
    assert.deepEqual(stored.map((r) => r.metadata.package), ['yargs', 'chalk']);
    assert.ok(existsSync(memoryFile()), 'memory file is on disk');

    // The Omega event log file, not a custom format: protocol-tagged JSONL lines.
    const lines = readFileSync(memoryFile(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].protocol, 'omega-memory-event/v0');
    assert.equal(lines[0].kind, 'claim');
    assert.ok(lines[1].prevEventHash.length > 0, 'events are hash-chained');

    // A re-run for the same head sha or PR URL stores nothing twice.
    const again = await rememberFix({
      repo: 'barrelsby',
      packages: [{ name: 'yargs', from: '17.7.2', to: '18.0.0' }],
      summary: 'switched to an ESM import in src/index.js',
      prUrl: 'https://github.com/Aryan7098/barrelsby/pull/7',
      head: 'abcdef1234567890',
      night: '2026-12-21',
      store,
      logger: quiet,
    });
    assert.equal(again.length, 0);
    const samePr = await rememberFix({
      repo: 'barrelsby',
      packages: [{ name: 'yargs', to: '18.0.0' }],
      summary: 'different wording, same PR',
      prUrl: 'https://github.com/Aryan7098/barrelsby/pull/7',
      head: 'differenthead',
      night: '2026-12-21',
      store,
      logger: quiet,
    });
    assert.equal(samePr.length, 0, 'same PR URL is the same fix');
    assert.equal(readFileSync(memoryFile(), 'utf8').trim().split('\n').length, 2);
  });

  it('a fresh store instance (another process, or after a restart) sees earlier writes', async () => {
    await rememberFix({
      repo: 'barrelsby',
      packages: [{ name: 'yargs', from: '17.7.2', to: '18.0.0' }],
      summary: 'switched to an ESM import',
      head: 'h1',
      night: '2026-12-21',
      logger: quiet,
    });
    const fresh = openMemory();
    const hints = await loadHints([{ name: 'yargs' }], { store: fresh });
    assert.deepEqual(hints, ['Proven fix in barrelsby for yargs 17.7.2 → 18.0.0: switched to an ESM import']);
    assert.deepEqual(await loadHints([{ name: 'left-pad' }], { store: fresh }), []);
    assert.deepEqual(await loadHints([], { store: fresh }), []);
  });

  it('loads package hints across repos, newest first, limited', async () => {
    const store = openMemory();
    await rememberFix({ repo: 'a', packages: [{ name: 'chai', to: '6.0.0' }], summary: 'old', head: 'h1', night: '2026-12-20', store, logger: quiet });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await rememberFix({ repo: 'b', packages: [{ name: 'chai', to: '6.0.0' }], summary: 'new', head: 'h2', night: '2026-12-21', store, logger: quiet });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await rememberFix({ repo: 'c', packages: [{ name: 'chai', to: '7.0.0' }], summary: 'newest', head: 'h3', night: '2026-12-21', store, logger: quiet });

    const all = await loadHints([{ name: 'chai' }], { store });
    assert.equal(all.length, 3);
    assert.match(all[0], /in c for chai → 7\.0\.0: newest/);
    assert.match(all[2], /in a for chai → 6\.0\.0: old/);
    assert.equal((await loadHints([{ name: 'chai' }], { store, limit: 2 })).length, 2);
  });

  it('stores a reviewer lesson once per comment id, scoped to its repo', async () => {
    const store = openMemory();
    const first = await rememberLesson({ repo: 'leasot', pr: 12, comment: '  Please do\n not drop Node 18; fix the loader instead. ', commentId: 900, author: 'maintainer', night: '2026-12-21', store, logger: quiet });
    assert.equal(first.stored, true);
    assert.match(first.record.content, /^Please do not drop Node 18; fix the loader instead\.$/);
    assert.equal(first.record.kind, 'lesson');

    const dup = await rememberLesson({ repo: 'leasot', pr: 12, comment: 'Please do not drop Node 18; fix the loader instead.', commentId: 900, night: '2026-12-22', store, logger: quiet });
    assert.equal(dup.stored, false);

    const otherComment = await rememberLesson({ repo: 'leasot', pr: 13, comment: 'Keep the typedoc peer range.', commentId: 901, night: '2026-12-22', store, logger: quiet });
    assert.equal(otherComment.stored, true);
    assert.equal((await rememberLesson({ repo: 'leasot', pr: 1, comment: '   ', store, logger: quiet })), null);

    assert.deepEqual(await loadLessons('leasot', { store }), [
      'Please do not drop Node 18; fix the loader instead.',
      'Keep the typedoc peer range.',
    ]);
    assert.deepEqual(await loadLessons('leasot', { store, limit: 1 }), ['Keep the typedoc peer range.']);
    assert.deepEqual(await loadLessons('barrelsby', { store }), [], 'lessons never leak to another repo');
    assert.deepEqual(await loadLessons(null, { store }), []);
  });

  it('guidance puts this repo\'s lessons before package hints from anywhere, deduplicated', async () => {
    const store = openMemory();
    const shared = 'Keep the public API unchanged.';
    await rememberFix({ repo: 'barrelsby', packages: [{ name: 'chai', to: '6.0.0' }], summary: 'use dynamic import', head: 'h1', night: '2026-12-21', store, logger: quiet });
    await rememberLesson({ repo: 'passport-saml', pr: 5, comment: shared, commentId: 1, night: '2026-12-21', store, logger: quiet });
    await rememberLesson({ repo: 'passport-saml', pr: 6, comment: shared, commentId: 2, night: '2026-12-21', store, logger: quiet });
    await rememberLesson({ repo: 'leasot', pr: 7, comment: 'Not for passport-saml.', commentId: 3, night: '2026-12-21', store, logger: quiet });

    const guidance = await loadGuidance({ repo: 'passport-saml', packages: [{ name: 'chai', from: '4.5.0', to: '6.0.0' }] }, { store });
    assert.deepEqual(guidance, [
      shared,
      'Proven fix in barrelsby for chai → 6.0.0: use dynamic import',
    ]);
    assert.deepEqual(await loadGuidance({ repo: 'barrelsby', packages: [{ name: 'chai' }] }, { store: openMemory() }), [
      'Proven fix in barrelsby for chai → 6.0.0: use dynamic import',
    ]);
    assert.deepEqual(await loadGuidance({ repo: 'barrelsby', packages: [] }, { store: openMemory() }), []);
  });

  it('learnedOn lists only the given night (or nights), fixes and lessons', async () => {
    const store = openMemory();
    await rememberFix({ repo: 'barrelsby', packages: [{ name: 'yargs', from: '17.7.2', to: '18.0.0' }], summary: 'esm', filesChanged: ['src/index.js'], head: 'h1', night: '2026-12-21', store, logger: quiet });
    await rememberFix({ repo: 'leasot', packages: [{ name: 'typescript', to: '7.0.0' }], summary: 'other night', head: 'h2', night: '2026-12-19', store, logger: quiet });
    await rememberLesson({ repo: 'leasot', pr: 12, comment: 'Keep Node 18.', commentId: 900, night: '2026-12-22', store, logger: quiet });

    const first = await learnedOn('2026-12-21', { store });
    assert.equal(first.fixes.length, 1);
    assert.equal(first.fixes[0].package, 'yargs');
    assert.deepEqual(first.fixes[0].filesChanged, ['src/index.js']);
    assert.equal(first.lessons.length, 0);

    const both = await learnedOn(['2026-12-21', '2026-12-22'], { store });
    assert.equal(both.fixes.length, 1);
    assert.equal(both.lessons.length, 1);
    assert.equal(both.lessons[0].content, 'Keep Node 18.');
    assert.equal(both.lessons[0].pr, 12);

    assert.deepEqual(await learnedOn('2026-12-25', { store }), { fixes: [], lessons: [] });
  });
});
