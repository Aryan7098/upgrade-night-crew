// Crew memory: Omega's file-backed memory event log
// (@future-agi/omega-memory/event-log), kept under state/memory. The log is a
// hash-chained JSONL file (one JSON event per line, fsynced on append), so it
// works the same on Linux, macOS and Windows and survives a killed shift.
//
// Two kinds of records:
//
//   claim   (metadata.type = "fix")     one per package, across repos: what a
//           proven fix changed (repo, package, from, to, summary, filesChanged,
//           prUrl, head, night)
//   lesson  (metadata.type = "lesson")  one per rejected PR review comment,
//           for that repo: what the maintainer said when they closed a
//           night-shift PR without merging (repo, pr, commentId, author, night)
//
// The Fixer loads a job's repo lessons and package hints and gives them to
// Tirion as "Past fixes and reviewer feedback to follow". The Gatekeeper stores
// a fix only when the PR passed CI and the SonarQube gate. `npm run review`
// (src/review.mjs) turns closing comments into lessons. The Reporter lists
// what was learned on a given night.

import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { createMemoryEventLog } from '@future-agi/omega-memory/event-log';

import { localDate, log } from './log.mjs';
import { stateDir } from './state.mjs';

const MAX_LESSON_CHARS = 1500;
const MAX_SUMMARY_CHARS = 400;

const CREW_SCOPE = { protocol: 'omega-memory-scope/v0', scope: 'global', id: 'night-shift' };
const CREW_PRODUCER = { id: 'night-shift-crew', source: 'runtime', name: 'Night Shift' };

/** The file backing the memory log: state/memory/night-shift.jsonl. */
export function memoryFile() {
  return path.join(stateDir(), 'memory', 'night-shift.jsonl');
}

/**
 * Open the Omega memory event log in `file` (default state/memory/night-shift.jsonl)
 * and wrap it in the small record API the crew uses: put, list, get.
 * A fresh instance re-reads the file, so it sees other processes' writes.
 */
export function openMemory(file = memoryFile()) {
  mkdirSync(path.dirname(file), { recursive: true });
  const log = createMemoryEventLog({ filePath: file });
  const records = () =>
    log
      .list()
      .filter((event) => !event.erased && (event.kind === 'claim' || event.kind === 'lesson'))
      .map((event) => ({
        id: event.id,
        kind: event.kind,
        scope: 'global',
        content: event.content?.text ?? '',
        tags: [...(event.tags ?? [])],
        metadata: { ...(event.metadata ?? {}) },
        createdAt: event.recordedAt,
        updatedAt: event.recordedAt,
      }));
  return {
    file,
    async put(given) {
      const text = typeof given?.content === 'string' ? given.content : given?.content?.text;
      if (!text) throw new Error('a memory record needs text content');
      const metadata = {};
      for (const [key, value] of Object.entries(given?.metadata ?? {})) {
        if (value !== undefined) metadata[key] = value;
      }
      const event = log.append({
        kind: given?.kind === 'claim' ? 'claim' : 'lesson',
        scope: CREW_SCOPE,
        producer: CREW_PRODUCER,
        content: { text },
        ...(given?.tags?.length ? { tags: [...given.tags] } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      });
      return {
        id: event.id,
        kind: event.kind,
        scope: 'global',
        content: text,
        tags: [...(event.tags ?? [])],
        metadata: { ...(event.metadata ?? {}) },
        createdAt: event.recordedAt,
        updatedAt: event.recordedAt,
      };
    },
    async list() {
      return records();
    },
    async get(id) {
      return records().find((record) => record.id === id) ?? null;
    },
  };
}

const loopStore = (store) => store ?? openMemory();

async function listAll(store) {
  return (await store.list('global')) ?? [];
}

const metaOf = (record) => record?.metadata ?? {};
const fixRecords = (records) => records.filter((r) => metaOf(r).type === 'fix');
const lessonRecords = (records) => records.filter((r) => metaOf(r).type === 'lesson');

function clean(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Store one fix hint per bumped package after a PR passes CI + SonarQube.
 * Idempotent: a re-run for the same head sha (or same PR URL) stores nothing
 * twice. Returns the records it stored.
 */
export async function rememberFix({
  repo,
  packages = [],
  summary = '',
  filesChanged = [],
  prUrl = null,
  head = null,
  night = localDate(),
  store,
  logger = log,
}) {
  const s = loopStore(store);
  const existing = fixRecords(await listAll(s));
  const stored = [];
  for (const { name, from = null, to = null } of packages ?? []) {
    if (!name) continue;
    const already = existing.some((r) => {
      const m = metaOf(r);
      if (m.repo !== repo || m.package !== name || (m.to ?? null) !== (to ?? null)) return false;
      if (head && m.head === head) return true;
      if (prUrl && m.prUrl === prUrl) return true;
      return !head && !prUrl && r.content === fixContent({ repo, name, from, to, summary });
    });
    if (already) continue;
    const text = fixContent({ repo, name, from, to, summary });
    const record = await s.put({
      kind: 'claim',
      content: text,
      tags: ['fix', name, repo],
      metadata: {
        type: 'fix',
        repo,
        package: name,
        from,
        to,
        summary: clean(summary, MAX_SUMMARY_CHARS),
        filesChanged: [...(filesChanged ?? [])],
        ...(prUrl ? { prUrl } : {}),
        ...(head ? { head } : {}),
        night,
      },
    });
    stored.push(record);
    existing.push(record);
  }
  if (stored.length > 0) logger('memory', `${repo}: stored ${stored.length} package fix hint${stored.length === 1 ? '' : 's'} (${stored.map((r) => metaOf(r).package).join(', ')})`);
  return stored;
}

function fixContent({ repo, name, from, to, summary }) {
  const bump = from && to ? `${from} → ${to}` : to ? `→ ${to}` : from ? `from ${from}` : '';
  const what = bump ? `${name} ${bump}` : name;
  const how = clean(summary, MAX_SUMMARY_CHARS) || 'CI and SonarQube passed';
  return `Proven fix in ${repo} for ${what}: ${how}`;
}

/** Store one reviewer lesson for a repo. Idempotent per comment id. */
export async function rememberLesson({ repo, pr = null, comment, commentId = null, author = null, night = localDate(), store, logger = log }) {
  const text = clean(comment, MAX_LESSON_CHARS);
  if (!text) return null;
  const s = loopStore(store);
  const existing = lessonRecords(await listAll(s)).find((r) => {
    const m = metaOf(r);
    if (m.repo !== repo) return false;
    if (commentId !== null && commentId !== undefined) return m.commentId === commentId;
    return m.pr === pr && r.content === text;
  });
  if (existing) return { record: existing, stored: false };
  const record = await s.put({
    kind: 'lesson',
    content: text,
    tags: ['lesson', repo],
    metadata: {
      type: 'lesson',
      repo,
      ...(pr !== null && pr !== undefined ? { pr } : {}),
      ...(commentId !== null && commentId !== undefined ? { commentId } : {}),
      ...(author ? { author } : {}),
      night,
    },
  });
  logger('memory', `${repo}: learned a lesson from ${pr !== null && pr !== undefined ? `PR #${pr}` : 'review'}: ${shorten(text, 100)}`);
  return { record, stored: true };
}

/** Package hints for a job's bumped packages, from any repo. Newest first. */
export async function loadHints(packages = [], { store, limit = 5 } = {}) {
  const names = new Set((packages ?? []).map((p) => p?.name).filter(Boolean));
  if (names.size === 0) return [];
  const s = loopStore(store);
  return fixRecords(await listAll(s))
    .filter((r) => names.has(metaOf(r).package))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, limit)
    .map((r) => r.content);
}

/** Lessons stored for one repo from closed-without-merge reviews, newest last. */
export async function loadLessons(repo, { store, limit = 5 } = {}) {
  if (!repo) return [];
  const s = loopStore(store);
  const lessons = lessonRecords(await listAll(s))
    .filter((r) => metaOf(r).repo === repo)
    .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  return lessons.slice(-limit).map((r) => r.content);
}

/**
 * Everything the Fixer should pass to Tirion as "Past fixes and reviewer
 * feedback to follow": this repo's review lessons first, then hints for the
 * job's packages from any repo. Deduplicated, lessons before hints.
 */
export async function loadGuidance(job, { store, limit = 5 } = {}) {
  const s = loopStore(store);
  const lessons = await loadLessons(job?.repo, { store: s, limit });
  const hints = await loadHints(job?.packages ?? [], { store: s, limit });
  const seen = new Set();
  const out = [];
  for (const text of [...lessons, ...hints]) {
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * Everything learned on `night` (a date, or a list of dates such as the
 * shift's start and end dates): {fixes, lessons}. Used by the Reporter's
 * "learned tonight" section.
 */
export async function learnedOn(night, { store } = {}) {
  const s = loopStore(store);
  const days = new Set((Array.isArray(night) ? night : [night]).filter(Boolean));
  const records = (await listAll(s)).filter((r) => days.has(metaOf(r).night));
  return {
    // `at`: when it was stored, so a report can keep only its own shift's items.
    fixes: fixRecords(records).map((r) => ({ ...metaOf(r), at: r.createdAt })),
    lessons: lessonRecords(records).map((r) => ({ ...metaOf(r), content: r.content, at: r.createdAt })),
  };
}

function shorten(text, max) {
  return String(text ?? '').length > max ? `${String(text).slice(0, max - 1)}…` : String(text ?? '');
}
