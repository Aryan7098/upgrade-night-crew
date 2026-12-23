// Reporter: writes the morning report.
//
// Every number is computed in code from state/ledger.jsonl,
// runs/<date>/night.log.jsonl and the job state files. The prose can come from
// an Omega model (generate(facts) -> {text}), checked so it never invents a
// number; when no model is available, or it uses a number that is not in the
// facts, the plain template below is used and the log says why. A model never
// produces the numbers themselves.
//
//   node src/agents/reporter.mjs [<date>]

import { readdir, readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { learnedOn } from '../memory.mjs';
import { publishReport } from '../publish.mjs';
import { scoreFolder, scoreLine } from '../score.mjs';
import { localDate, log, runsDir } from '../log.mjs';
import { queuePath, readJson, readLedger, stateDir } from '../state.mjs';

const pad2 = (n) => String(n).padStart(2, '0');
const hhmm = (value) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const oneLine = (text, max = 240) => {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const stateKeyOf = (id) => String(id).replace(/@[^@]*$/, '');
export const isBaseId = (id) => /#base(?:@|$)/.test(String(id));
const repoOfId = (id) => /^([^#]+)#/.exec(String(id))?.[1] ?? null;

/** The job state files of the night, keyed "repo#base" or "repo#pr". */
export async function loadStateFiles(dir = stateDir()) {
  const out = {};
  let names = [];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return out;
    throw err;
  }
  for (const name of names) {
    if (!name.endsWith('.json') || !(name.startsWith('base-') || name.startsWith('upgrade-'))) continue;
    let state;
    try {
      state = await readJson(path.join(dir, name), null);
    } catch {
      continue;
    }
    if (!state?.name) continue;
    if (name.startsWith('base-')) out[`${state.name}#base`] = state;
    else if (state.upstreamPr !== undefined) out[`${state.name}#${state.upstreamPr}`] = state;
  }
  return out;
}

/** Log events from runs/<night>/ and runs/<date>/ (the shift can cross midnight). */
export async function loadLogEvents(night, date, root = runsDir()) {
  const events = [];
  for (const day of [...new Set([night, date].filter(Boolean))]) {
    let text;
    try {
      text = await readFile(path.join(root, day, 'night.log.jsonl'), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event && typeof event.agent === 'string') events.push(event);
      } catch {
        // a line torn by a kill; ignore it
      }
    }
  }
  return events.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
}

function entriesForNight(ledger, night, date) {
  return (ledger ?? []).filter((entry) => {
    if (!entry || typeof entry.id !== 'string') return false;
    if (entry.night) return entry.night === night;
    const day = localDate(new Date(entry.at));
    return day === night || day === date;
  });
}

// ---------------------------------------------------------------------------
// Facts (all computed here, in code)

const HEX = '0123456789abcdefABCDEF';

/** Split a CI Watcher line "fork@sha: message" into [label, rest], or null. */
export function parseCiLabel(message) {
  const text = String(message ?? '');
  const colon = text.indexOf(': ');
  if (colon <= 0) return null;
  const label = text.slice(0, colon);
  const at = label.lastIndexOf('@');
  if (at <= 0 || at === label.length - 1) return null;
  const repo = label.slice(0, at);
  const sha = label.slice(at + 1);
  if (repo.includes('@') || /\s/.test(repo)) return null;
  for (const ch of sha) if (!HEX.includes(ch)) return null;
  return [label, text.slice(colon + 2)];
}

const isCiStart = (rest) => rest.startsWith('watching runs') || rest.startsWith('re-polling saved runs');
const isCiEnd = (rest) =>
  (rest.startsWith('all ') && rest.includes(' jobs passed')) ||
  (/^\d+ (?:failed|cancelled|of)\b/.test(rest) && rest.includes(' jobs')) ||
  rest.startsWith('no CI ran') ||
  rest.startsWith('CI still running');

/** Sum of CI wait intervals in minutes, paired from the CI Watcher's log lines. */
export function ciMinutesFrom(events) {
  const open = new Map();
  let ms = 0;
  for (const event of events) {
    if (event.agent !== 'ci') continue;
    const match = parseCiLabel(event.message);
    if (!match) continue;
    const [label, rest] = match;
    const t = Date.parse(event.ts);
    if (Number.isNaN(t)) continue;
    if (isCiStart(rest)) {
      if (!open.has(label)) open.set(label, t);
    } else if (isCiEnd(rest) && open.has(label)) {
      ms += Math.max(0, t - open.get(label));
      open.delete(label);
    }
  }
  return Math.round(ms / 60_000);
}

const SCOUT_LINE = /^([\w.-]+)#(\d+)\b/;
const END_CHANGE = /^end time changed from (\d\d:\d\d) to (\d\d:\d\d) at (\d\d:\d\d)/;
const FIXER_HANDOFF = /^([\w.-]+#\S+) attempt \d+: handing (the upgrade|the base CI) to Tirion/;

/**
 * Build the night's facts. Inputs: ledger entries (all), log events, job
 * states keyed by stateKeyOf(id), the learned-on-night memory summary, and
 * optional repoNames for ordering. Returns a plain object, also used to check
 * any model prose.
 */
export function computeFacts({ night, date, ledger = [], logEvents: allLogEvents = [], states = {}, learned = { fixes: [], lessons: [] }, repoNames = [], endedAt = null, stopped = null, demo = false, startedAt = null, queue = [] } = {}) {
  // startedAt (night.json): only what happened in this shift counts, not the whole date.
  // Without it (an old night.json) everything of the night's dates counts, as before.
  // Nothing logged after endedAt counts either (a later stop of the idle process is not this shift's).
  const since = startedAt === null || startedAt === undefined || !Number.isFinite(new Date(startedAt).getTime()) ? null : new Date(startedAt).getTime();
  const until = endedAt === null || endedAt === undefined || !Number.isFinite(new Date(endedAt).getTime()) ? null : new Date(endedAt).getTime();
  const inShift = (when) => since === null || !Number.isFinite(Date.parse(when)) || Date.parse(when) >= since;
  const logEvents = allLogEvents.filter((e) => inShift(e.ts) && (until === null || !(Date.parse(e.ts) > until)));
  const entries = entriesForNight(ledger, night, date).filter((e) => inShift(e.at));
  const latest = new Map();
  for (const entry of entries) latest.set(entry.id, entry);
  const finalEntries = [...latest.values()];

  const names = new Set(repoNames);
  for (const entry of finalEntries) {
    const repo = repoOfId(entry.id);
    if (repo) names.add(repo);
  }
  const redByRepo = new Map();
  const addRed = (repo, pr) => {
    if (!repo || pr === null || pr === undefined) return;
    if (!redByRepo.has(repo)) redByRepo.set(repo, new Set());
    redByRepo.get(repo).add(Number(pr));
  };
  const handedUpgrades = new Set();
  const handedBase = new Set();
  const stops = [];
  const resumes = [];
  const timelineItems = [];
  let sonarSentBack = 0;
  let policyRejected = 0;
  // crew's `until`: "end time changed from 06:00 to 07:00 at 23:40".
  const endTimeChanges = [];
  // Repos the Scout looked at in this shift (or whose PRs the ledger shows were worked on).
  const scouted = new Set();

  for (const event of logEvents) {
    const message = String(event.message ?? '');
    const change = event.agent === 'crew' ? END_CHANGE.exec(message) : null;
    if (change) endTimeChanges.push({ from: change[1], to: change[2], at: change[3] });
    if (event.agent === 'scout') {
      const named = /^([\w.-]+)[:#]/.exec(message);
      if (named) scouted.add(named[1]);
      const m = SCOUT_LINE.exec(message);
      if (m && !message.includes('skipped')) addRed(m[1], m[2]);
    } else if (event.agent === 'fixer') {
      const m = FIXER_HANDOFF.exec(message);
      if (m) (m[2] === 'the base CI' ? handedBase : handedUpgrades).add(m[1]);
    } else if (event.agent === 'gate') {
      if (message.includes('SonarQube quality gate failed')) sonarSentBack++;
      if (message.includes('policy-rejected:')) policyRejected++;
    } else if (event.agent === 'night') {
      const at = Date.parse(event.ts);
      if (message.includes('process stopped')) {
        const line = `${hhmm(event.ts)} ${message}`.trim();
        stops.push(line);
        timelineItems.push({ ms: Number.isFinite(at) ? at : 0, line });
      }
      if (message.includes('picked up again')) {
        const line = `${hhmm(event.ts)} ${message}`.trim();
        resumes.push(line);
        timelineItems.push({ ms: Number.isFinite(at) ? at : 0, line });
      }
    }
  }
  // Fallback: if no scout lines were logged, the ledger still names the PRs that were worked on.
  for (const entry of finalEntries) {
    if (isBaseId(entry.id)) continue;
    const m = /^([\w.-]+)#(\d+)@/.exec(entry.id);
    if (m) {
      addRed(m[1], m[2]);
      scouted.add(m[1]);
    }
  }

  const baseFixRepos = new Set();
  const repos = [...names].map((name) => {
    const baseEntry = finalEntries.find((e) => isBaseId(e.id) && repoOfId(e.id) === name) ?? null;
    const baseState = states[`${name}#base`] ?? null;
    const baseAttempts = (baseState?.attempts ?? []).filter((a) => inShift(a?.at));
    // Only this shift's final result counts: a base that pushed fixes but then gave up was not fixed.
    const baseFix = Boolean(baseEntry && (baseEntry.status === 'passed' || (baseEntry.status === 'needs-human' && baseAttempts.some((a) => a.status === 'pushed'))));
    if (baseFix) baseFixRepos.add(name);
    const upgradeEntries = finalEntries.filter((e) => !isBaseId(e.id) && repoOfId(e.id) === name);
    const meta = (entry) => states[stateKeyOf(entry.id)] ?? null;
    const pushedAttempts = (entry) => (meta(entry)?.attempts ?? []).some((a) => a.status === 'pushed');
    const greenAlone = upgradeEntries.filter((e) => e.status === 'passed' && !pushedAttempts(e)).length;
    const fixedByTirion = upgradeEntries.filter((e) => e.status === 'passed' && pushedAttempts(e)).length;
    const needsHuman = upgradeEntries.filter((e) => e.status === 'needs-human');
    const gaveUp = upgradeEntries.filter((e) => e.status === 'gave-up');
    return {
      name,
      scouted: scouted.has(name),
      redPrs: [...(redByRepo.get(name) ?? [])].sort((a, b) => a - b),
      redPrCount: (redByRepo.get(name) ?? new Set()).size,
      baseFix,
      baseStatus: baseEntry?.status ?? null,
      basePrUrl: baseEntry?.prUrl ?? baseState?.prUrl ?? null,
      baseReason: baseEntry?.reason ?? '',
      baseNeedsHuman: baseState?.needsHuman ?? (baseEntry?.status === 'needs-human' ? baseEntry.reason : null),
      baseHealthy: baseEntry?.status === 'healthy',
      passed: upgradeEntries.filter((e) => e.status === 'passed').length,
      greenAlone,
      fixedByTirion,
      needsHuman: needsHuman.length,
      gaveUp: gaveUp.length,
      waiting: upgradeEntries.filter((e) => e.status === 'waiting').length,
      total: upgradeEntries.length,
    };
  });
  // A base needs-human whose CI is green still counts as a base fix (fix exists, human decides on Node).
  for (const repo of repos) if (repo.baseFix && repo.baseNeedsHuman) baseFixRepos.add(repo.name);

  const upgrades = finalEntries.filter((e) => !isBaseId(e.id));
  const upgradeState = (entry) => states[stateKeyOf(entry.id)] ?? null;
  const attemptsOf = (entry) => upgradeState(entry)?.attempts ?? [];
  const gaveUp = upgrades
    .filter((e) => e.status === 'gave-up')
    .map((e) => ({ id: e.id, prUrl: e.prUrl ?? null, reason: oneLine(e.reason), attempts: attemptsOf(e).length }));
  const needsHuman = finalEntries
    .filter((e) => e.status === 'needs-human')
    .map((e) => ({ id: e.id, prUrl: e.prUrl ?? null, reason: oneLine(e.reason) }));
  const waiting = finalEntries
    .filter((e) => e.status === 'waiting')
    .map((e) => ({ id: e.id, prUrl: e.prUrl ?? null, reason: oneLine(e.reason) }));
  const otherFailures = finalEntries
    .filter((e) => !['passed', 'healthy', 'needs-human', 'waiting', 'gave-up'].includes(e.status))
    .map((e) => ({ id: e.id, status: e.status, prUrl: e.prUrl ?? null, reason: oneLine(e.reason) }));
  const ready = finalEntries
    .filter((e) => e.status === 'passed')
    .map((e) => ({ id: e.id, prUrl: e.prUrl ?? null }));

  const greenAlone = upgrades.filter((e) => e.status === 'passed' && !(upgradeState(e)?.attempts ?? []).some((a) => a.status === 'pushed') && baseFixRepos.has(repoOfId(e.id))).length;
  const proven = upgrades.filter((e) => e.status === 'passed').length;
  const fixedByTirion = upgrades.filter((e) => e.status === 'passed' && (upgradeState(e)?.attempts ?? []).some((a) => a.status === 'pushed')).length;
  const baseFixedByTirion = repos.filter((r) => {
    if (!r.baseFix) return false;
    const baseState = states[`${r.name}#base`] ?? null;
    return (baseState?.attempts ?? []).some((a) => a.status === 'pushed');
  }).length;

  // The Reviewer: every review saved in the state files of this night's upgrades.
  const reviewsOf = (state) => state?.reviews ?? (state?.review ? [state.review] : []);
  const reviewTotals = { approved: 0, rejected: 0, skipped: 0 };
  const reviewedPrs = [];
  for (const entry of upgrades) {
    const list = reviewsOf(upgradeState(entry)).filter((r) => r && r.status in reviewTotals);
    if (list.length === 0) continue;
    for (const r of list) reviewTotals[r.status]++;
    const rejected = list.some((r) => r.status === 'rejected');
    const last = list.at(-1).status;
    let outcome;
    if (last === 'approved') outcome = rejected ? 'rejected, then fixed and approved' : 'approved';
    else if (last === 'rejected') outcome = 'rejected';
    else outcome = rejected ? 'rejected, then fixed (the last review was skipped)' : 'not reviewed (skipped)';
    reviewedPrs.push({ id: entry.id, outcome, reviews: list.length });
  }

  // Tirion cost: every attempted run (and review) recorded in the state files of jobs in this night's ledger.
  let cost = 0;
  let costKnown = false;
  // Tirion sessions: every counted Fixer attempt, and every review Tirion ran (a review
  // skipped before Tirion started has no cost and is not one).
  let tirionSessions = 0;
  for (const id of new Set(finalEntries.map((e) => stateKeyOf(e.id)))) {
    // A state file can outlive a shift: only this shift's attempts and reviews count.
    const attempts = (states[id]?.attempts ?? []).filter((a) => inShift(a?.at));
    const reviews = reviewsOf(states[id]).filter((r) => r && inShift(r.at));
    tirionSessions += attempts.length;
    tirionSessions += reviews.filter((r) => r.status !== 'skipped' || typeof r.costUsd === 'number').length;
    for (const attempt of [...attempts, ...reviews]) {
      if (typeof attempt.costUsd === 'number' && Number.isFinite(attempt.costUsd)) {
        cost += attempt.costUsd;
        costKnown = true;
      }
    }
  }

  // Shift duration from startedAt (else the first log line) to endedAt (else the last log line).
  const times = logEvents.map((e) => Date.parse(e.ts)).filter((t) => Number.isFinite(t));
  const startMs = since ?? (times.length > 0 ? Math.min(...times) : Number.NaN);
  const endMs = endedAt !== null && endedAt !== undefined ? new Date(endedAt).getTime() : times.length > 0 ? Math.max(...times) : Number.NaN;
  const hasShift = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs;
  const minutes = hasShift ? Math.round((endMs - startMs) / 60_000) : 0;
  const shift = {
    minutes,
    hours: Math.floor(minutes / 60),
    mins: minutes % 60,
    text: `${Math.floor(minutes / 60)}h ${pad2(minutes % 60)}m`,
    startTime: hasShift ? hhmm(startMs) : '',
    endTime: hasShift ? hhmm(endMs) : '',
  };

  const redPrsTotal = repos.reduce((n, r) => n + r.redPrCount, 0);
  // Only the checks that really ran are claimed: demo mode runs local tests and no SonarQube.
  const isDemo = Boolean(demo) || logEvents.some((e) => e.agent === 'gate' && String(e.message ?? '').includes('skipped in demo mode'));
  const facts = {
    night,
    date,
    checks: isDemo
      ? { demo: true, ci: 'local tests', proof: 'local tests (SonarQube skipped in demo mode)', sonar: 'SonarQube skipped in demo mode' }
      : { demo: false, ci: 'CI', proof: 'CI + SonarQube gate', sonar: 'SonarQube quality gate' },
    shift,
    // From the real end of the shift: the stop time for an early stop (endedAt).
    greeting: greetingFor(Number.isFinite(endMs) ? endMs : null),
    repos,
    repoCount: repos.length,
    redPrsTotal,
    baseFixes: repos.filter((r) => r.baseFix).length,
    greenFromBaseAlone: greenAlone,
    handedToTirion: { upgrades: handedUpgrades.size, base: handedBase.size },
    proven,
    fixedByTirion,
    baseFixedByTirion,
    gaveUp,
    needsHuman,
    waiting,
    otherFailures,
    ready,
    sonarSentBack,
    policyRejected,
    reviews: { ...reviewTotals, prs: reviewedPrs },
    stops,
    resumes,
    endTimeChanges,
    timeline: timelineItems.sort((a, b) => a.ms - b.ms).map((item) => item.line),
    // The night stopped early (config error, unexpected error): when and why.
    stopped: stopped ? { time: hhmm(stopped.at), reason: oneLine(stopped.reason, 300) } : null,
    tirionSessions,
    tirionCostUsd: Math.round(cost * 100) / 100,
    tirionCostKnown: costKnown,
    tirionCostText: costKnown ? `$${(Math.round(cost * 100) / 100).toFixed(2)}` : 'unknown',
    ciMinutes: ciMinutesFrom(logEvents),
    learned: {
      // This shift's items only, each repo + package + version bump once.
      fixes: [...new Map((learned?.fixes ?? []).filter((f) => inShift(f?.at)).map((f) => [`${f.repo}|${f.package}|${f.from ?? ''}|${f.to ?? ''}`, f])).values()].map((f) => ({ package: f.package, from: f.from ?? null, to: f.to ?? null, repo: f.repo, summary: oneLine(f.summary, 160) })),
      lessons: (learned?.lessons ?? []).filter((l) => inShift(l?.at)).map((l) => ({ repo: l.repo, pr: l.pr ?? null, content: oneLine(l.content, 200) })),
    },
  };
  const ctx = { states, logEvents, queue, finalEntries, inShift };
  facts.wentWrong = wentWrongByRepo(ctx, repos.map((r) => r.name));
  facts.whatWentWrong = facts.wentWrong.flatMap((g) => g.items.map((item) => `${g.repo} ${item.targets}: ${item.text}`));
  facts.needsYou = needsYouLines(ctx, [...ready, ...needsHuman, ...waiting]);
  const gaveUpAll = finalEntries.filter((e) => e.status === 'gave-up').length;
  const toReview = facts.needsYou.filter((n) => n.prUrl).length;
  const failedJobs = facts.wentWrong.reduce((n, g) => n + g.items.reduce((m, item) => m + item.targets.split(', ').length, 0), 0);
  facts.result = { ready: ready.length, gaveUp: gaveUpAll, toReview, failed: failedJobs };
  facts.resultLine = `In short: ${ready.length} ready, ${gaveUpAll} gave up, ${toReview} PR${toReview === 1 ? '' : 's'} to review.`;
  facts.diary = nightDiary(logEvents, { repoCount: repos.length, finalEntries });
  // Upgrades and base repairs are counted apart. A base whose check started no CI is not a failure.
  const failures = finalEntries.filter((e) => isFailure(e));
  const basesAll = finalEntries.filter((e) => isBaseId(e.id));
  facts.counts = {
    upgrades: upgrades.length,
    upgradesReady: upgrades.filter((e) => e.status === 'passed').length,
    upgradesFailed: upgrades.filter((e) => isFailure(e)).length,
    baseRepairs: basesAll.filter((e) => e.status === 'passed').length,
    basesFailed: basesAll.filter((e) => isFailure(e)).length,
    ready: ready.length,
    beatUs: failures.length,
  };
  facts.view = storyOf(facts, ctx, failures);
  facts.results = jobResults(ctx);
  return facts;
}

// ---------------------------------------------------------------------------
// results.json: one entry per finished job of the shift, ids and outcomes only
// (no log text, no excerpts, no tokens, no user ids). A value not saved is null.

/** "2 failed, 1 cancelled of 14 jobs" / "all 5 jobs passed" of the last CI run on `sha`, from the CI Watcher's log line. */
export function ciJobCounts(repo, sha, logEvents) {
  const empty = { passed: null, failed: null, cancelled: null, total: null };
  if (!repo || !sha) return empty;
  const label = new RegExp(`/${reEscape(repo)}@${reEscape(String(sha).slice(0, 7))}: `);
  const ends = logEvents.filter((e) => e.agent === 'ci' && label.test(String(e.message ?? '')) && / jobs\b/.test(String(e.message)) && /(?:passed|failed|cancelled|of \d+ jobs)/.test(String(e.message)));
  const last = ends.at(-1);
  if (!last) return empty;
  const rest = String(last.message).slice(String(last.message).indexOf(': ') + 2);
  const all = /^all (\d+) jobs passed/.exec(rest);
  if (all) return { passed: Number(all[1]), failed: 0, cancelled: 0, total: Number(all[1]) };
  const total = /of (\d+) jobs/.exec(rest);
  if (!total) return empty;
  const failed = Number(/(\d{1,6}) failed/.exec(rest)?.[1] ?? 0);
  const cancelled = Number(/(\d{1,6}) cancelled/.exec(rest)?.[1] ?? 0);
  // The older "1 of 10 jobs failed" form.
  const older = /^(\d+) of (\d+) jobs failed/.exec(rest);
  const failedAll = older ? Number(older[1]) : failed;
  return { passed: Number(total[1]) - failedAll - cancelled, failed: failedAll, cancelled, total: Number(total[1]) };
}

const STATUS_REASON = { healthy: 'the base CI passes as it is', waiting: 'waiting on the SonarQube quality gate' };

/** Why a job that is not ready ended, in fixed plain words; null when no reason was saved. */
function plainReason(entry, ctx) {
  if (entry.status === 'passed') return null;
  if (STATUS_REASON[entry.status]) return STATUS_REASON[entry.status];
  if (entry.status === 'needs-human') {
    const head = oneLine(entry.reason ?? '', 400).split(':')[0].trim().slice(0, 120);
    return head ? `needs a person: ${head}` : null;
  }
  if (entry.status === 'no-ci') return isBaseId(entry.id) && otherCiRuns(repoOfId(entry.id), ctx.logEvents) ? NO_CI_BASE : 'no CI ran on the fork';
  const key = causeKey(entry, ctx);
  if (key === 'unknown') return null;
  return CAUSES[key]?.one ?? STATUS_TEXT[entry.status] ?? null;
}

const shaOrNull = (sha) => (typeof sha === 'string' && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null);

function jobResults(ctx) {
  const { states, logEvents, finalEntries, inShift } = ctx;
  return finalEntries.map((entry) => {
    const repo = repoOfId(entry.id);
    const state = states[stateKeyOf(entry.id)] ?? null;
    const headSha = shaOrNull(state?.headSha);
    const attempts = state ? (state.attempts ?? []).filter((a) => inShift(a?.at)) : null;
    const reviewSaved = state?.review && inShift(state.review.at) ? state.review : null;
    const gateSaved = state?.gate && inShift(state.gate.at) ? state.gate : null;
    const ciSha = shaOrNull(state?.ci?.headSha);
    const ci = state?.ci && headSha && ciSha === headSha ? state.ci : null;
    const reviews = (state?.reviews ?? (state?.review ? [state.review] : [])).filter((r) => r && inShift(r.at));
    const sessions = [...(attempts ?? []), ...reviews];
    const costs = sessions.map((s) => s.costUsd).filter((c) => typeof c === 'number' && Number.isFinite(c));
    let costUsd = null;
    if (state && sessions.length === 0) costUsd = 0;
    else if (costs.length > 0) costUsd = Math.round(costs.reduce((a, b) => a + b, 0) * 100) / 100;
    return {
      id: entry.id,
      kind: isBaseId(entry.id) ? 'base' : 'upgrade',
      status: entry.status ?? null,
      ready: entry.status === 'passed',
      reason: plainReason(entry, ctx),
      attempts: attempts ? attempts.length : null,
      tirionChanged: attempts ? attempts.some((a) => a.status === 'pushed') : null,
      headSha,
      ci: {
        conclusion: ci?.conclusion ?? null,
        sha: ci ? ciSha : null,
        jobs: ci ? ciJobCounts(repo, headSha, logEvents) : { passed: null, failed: null, cancelled: null, total: null },
      },
      review: { status: reviewSaved?.status ?? null, sha: shaOrNull(reviewSaved?.sha) },
      gate: { status: gateSaved?.status ?? null, sha: shaOrNull(gateSaved?.headSha) },
      costUsd,
    };
  });
}

// ---------------------------------------------------------------------------
// Needs you, What went wrong, Night diary (fixed rules and templates over the facts)

const BASE_BRANCH = 'night-shift/base'; // prep.mjs: upgrades of a repaired base build on it
const STILL_FAILING = /^still failing after \d+ Tirion attempts?:\s*/;
// Tirion's own words ("I made no changes.", "I'm finishing a check ...") are not a reason.
const FIRST_PERSON = /^I(?:\b|['’])/;
const STATUS_TEXT = { 'gave-up': 'gave up', 'no-ci': 'no CI ran', 'ci-cancelled': 'CI cancelled', 'base-broken': 'the base is broken', error: 'crashed', timeout: 'CI did not finish in time', budget: 'out of Tirion budget' };

const NO_CI_BASE = 'the base check started no CI, so its upgrades were tested on their own';
const reEscape = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Did CI run for any other commit of this repo's fork in the shift? */
const otherCiRuns = (repo, logEvents) => logEvents.some((e) => e.agent === 'ci' && new RegExp(`/${reEscape(repo)}@[0-9a-f]+: (?:watching runs|re-polling saved runs)`).test(String(e.message ?? '')));
/** A job that beat us. A base whose health-check commit started no CI is not one (its upgrades still ran). */
const isFailure = (e) => !['passed', 'healthy', 'needs-human', 'waiting'].includes(e.status) && !(isBaseId(e.id) && e.status === 'no-ci');
const targetOf = (id) => (isBaseId(id) ? 'base' : `#${/#(\d+)@/.exec(id)?.[1] ?? '?'}`);
const labelOf = (id) => `${repoOfId(id)} ${targetOf(id)}`;

/** The packages of a job: from the queue, else from the Scout's log line. "chai 4.5.0 → 6.3.0" or ''. */
function packagesOf(id, { queue, logEvents }) {
  const job = (queue ?? []).find((j) => j?.id === id);
  if (Array.isArray(job?.packages) && job.packages.length > 0) {
    return job.packages.map((p) => `${p.name}${p.from ? ` ${p.from}` : ''}${p.to ? ` → ${p.to}` : ''}`).join(', ');
  }
  const key = stateKeyOf(id);
  const line = logEvents.find((e) => e.agent === 'scout' && String(e.message ?? '').startsWith(`${key} `));
  return line ? String(line.message).slice(key.length + 1).replace(/, red since .*$/, '').trim() : '';
}

/** Why a job failed, in plain words: the ledger reason, else the key error line, else the last CI run. */
export function causeOf(entry, { states, logEvents }) {
  const reason = oneLine(entry.reason ?? '', 400).replace(STILL_FAILING, '').trim();
  if (reason && !FIRST_PERSON.test(reason)) return oneLine(reason, 200);
  const state = states[stateKeyOf(entry.id)] ?? {};
  if (state.keyLine) return oneLine(state.keyLine, 200);
  const sha = String(state.headSha ?? '').slice(0, 7);
  const repo = repoOfId(entry.id);
  if (sha) {
    const ci = logEvents.filter((e) => e.agent === 'ci' && new RegExp(`/${repo}@${sha}: \\d+ (?:failed|cancelled)`).test(String(e.message ?? ''))).at(-1);
    const rest = ci ? String(ci.message).slice(String(ci.message).indexOf(': ') + 2) : '';
    if (/^\d+ cancelled of /.test(rest)) return 'the last CI run only had cancelled jobs, none failed';
    if (rest) return oneLine(`the last CI run had ${rest}`, 200);
  }
  const job = state.ci?.failedJobs?.[0]?.name;
  if (job) return oneLine(`the last CI run failed in "${job}"`, 200);
  return 'reason not recorded';
}

/** What went wrong, per repo (base first), the jobs with the same outcome and cause on one line. */
function wentWrongByRepo(ctx, repoOrder) {
  const { states, logEvents, queue, finalEntries, inShift } = ctx;
  const failed = finalEntries.filter((e) => !['passed', 'healthy', 'needs-human', 'waiting'].includes(e.status));
  const skippedRepos = new Set(logEvents.filter((e) => e.agent === 'night' && /skipping its upgrades tonight/.test(String(e.message ?? ''))).map((e) => /^([\w.-]+):/.exec(e.message)?.[1]));
  const groups = new Map();
  for (const entry of failed) {
    const repo = repoOfId(entry.id);
    const attempts = (states[stateKeyOf(entry.id)]?.attempts ?? []).filter((a) => inShift(a?.at)).length;
    const what = `${STATUS_TEXT[entry.status] ?? entry.status}${entry.status === 'gave-up' && attempts > 0 ? ` after ${attempts} Tirion attempt${attempts === 1 ? '' : 's'}` : ''}`;
    let cause = causeOf(entry, ctx);
    // "no CI ran — no CI ran: enable Actions" says it twice.
    if (cause.toLowerCase().startsWith(`${what.toLowerCase()}:`)) cause = cause.slice(what.length + 1).trim() || cause;
    let text = `${what} — ${cause}`;
    // Other CI ran for this fork in the shift: Actions are on, the health-check commit just started none.
    if (isBaseId(entry.id) && entry.status === 'no-ci' && otherCiRuns(repo, logEvents)) text = NO_CI_BASE;
    if (isBaseId(entry.id) && skippedRepos.has(repo)) {
      const known = new Set(finalEntries.map((e) => stateKeyOf(e.id)));
      const skipped = (queue ?? []).filter((j) => j?.repo === repo && !known.has(stateKeyOf(j.id ?? ''))).length;
      text += skipped > 0 ? `; ${skipped} upgrade${skipped === 1 ? ' was' : 's were'} skipped because of it` : '; its upgrades were skipped tonight (how many is not known: none were queued)';
    }
    if (!groups.has(repo)) groups.set(repo, new Map());
    const byText = groups.get(repo);
    const key = `${isBaseId(entry.id) ? 0 : 1}|${text}`;
    if (!byText.has(key)) byText.set(key, { targets: [], text });
    byText.get(key).targets.push(targetOf(entry.id));
  }
  const order = [...repoOrder, ...groups.keys()];
  return [...new Set(order)]
    .filter((repo) => groups.has(repo))
    .map((repo) => ({
      repo,
      items: [...groups.get(repo).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, g]) => ({ targets: g.targets.join(', '), text: g.text })),
    }));
}

/** One line per PR that needs you: base repairs first (with the upgrades built on them), then the rest. */
function needsYouLines(ctx, list) {
  const { states, finalEntries } = ctx;
  const { inShift } = ctx;
  const attemptsOf = (id) => (states[stateKeyOf(id)]?.attempts ?? []).filter((a) => inShift(a?.at));
  const pushed = (id) => attemptsOf(id).filter((a) => a.status === 'pushed').length;
  const onBase = (id) => states[stateKeyOf(id)]?.baseRef === BASE_BRANCH;
  const lines = list.map((item) => {
    const entry = finalEntries.find((e) => e.id === item.id) ?? item;
    const base = isBaseId(entry.id);
    const n = pushed(entry.id);
    let done;
    let kind = 'green';
    const review = states[stateKeyOf(entry.id)]?.review?.status;
    const tries = attemptsOf(entry.id).length;
    const dependents = base ? finalEntries.filter((e) => !isBaseId(e.id) && repoOfId(e.id) === repoOfId(entry.id) && onBase(e.id)) : [];
    const readyDependents = dependents.filter((e) => e.status === 'passed').length;
    if (base) {
      kind = 'base';
      done = n > 0 ? 'base CI repaired by Tirion' : 'base CI checked';
      if (dependents.length > 0) done += `; ${dependents.map((e) => targetOf(e.id)).join(', ')} build on it, merge it first`;
    } else if (entry.status === 'passed' && n > 0) {
      kind = 'tirion';
      done = `fixed by Tirion in ${tries} attempt${tries === 1 ? '' : 's'}${review === 'approved' ? ', Reviewer approved' : ''}`;
    } else if (entry.status === 'passed') {
      done = onBase(entry.id) ? 'green on the repaired base, no code change' : 'green with no code change';
    } else done = '';
    if (entry.status === 'needs-human') {
      kind = 'human';
      done = `${done ? `${done}; ` : ''}draft, needs a human: ${oneLine(entry.reason, 120) || 'reason not recorded'}`;
    }
    if (entry.status === 'waiting') {
      kind = 'waiting';
      done = 'waiting on SonarQube';
    }
    const packages = base ? '' : packagesOf(entry.id, ctx);
    const text = `${labelOf(entry.id)}: ${packages ? `${packages}, ` : ''}${done}`;
    const prNumber = /\/pull\/(\d+)$/.exec(entry.prUrl ?? '')?.[1] ?? null;
    return { id: entry.id, base, kind, label: labelOf(entry.id), packages, done, tries, approved: review === 'approved', readyDependents, prUrl: entry.prUrl ?? null, prNumber, text };
  });
  const rank = { base: 0, tirion: 1, green: 2, human: 3, waiting: 4 };
  return lines.map((l, i) => [l, i]).sort(([a, i], [b, j]) => (a.base ? 0 : rank[a.kind]) - (b.base ? 0 : rank[b.kind]) || i - j).map(([l]) => l);
}

/**
 * 6 to 8 short diary lines from real log events, one fixed template each; an
 * event that did not happen gives no line. The jokes are about the crew only.
 */
export function nightDiary(logEvents, { repoCount = 0, finalEntries = [] } = {}) {
  const msg = (e) => String(e.message ?? '');
  const first = (agent, pattern) => logEvents.find((e) => e.agent === agent && pattern.test(msg(e)));
  // A label from a log id: "passport-saml#1004" or "x#base@2026-12-22" -> "passport-saml #1004".
  const label = (raw) => {
    const id = String(raw).replace(/:$/, '');
    return /#base(?:@|$)/.test(id) ? `${repoOfId(id)} base` : `${repoOfId(id) ?? id} #${/#(\d+)/.exec(id)?.[1] ?? '?'}`;
  };
  const picks = [];
  // priority: the lower, the more it is wanted when there are more than 8 lines.
  const add = (event, priority, emoji, text) => {
    if (event) picks.push({ ts: event.ts, priority, emoji, time: hhmm(event.ts), agent: event.agent, text });
  };
  add(first('night', /^shift started/), 0, '🌙', `Clocked in with ${repoCount} repo${repoCount === 1 ? '' : 's'} on the list and a fresh pot of virtual coffee.`);
  const fix = first('fixer', /^\S+ attempt \d+: pushed [0-9a-f]{7}/);
  if (fix) add(fix, 2, '🔧', `First fix of the night pushed for ${label(msg(fix).split(' ')[0])}. Now the long stare at CI.`);
  const restart = first('night', /^picked up again from step \d+/);
  if (restart) add(restart, 3, '🔌', `Someone pulled the plug; back on our feet at step ${/step (\d+)/.exec(msg(restart))[1]}. Nothing done twice.`);
  const stop = first('night', /process stopped/);
  if (stop && !restart) add(stop, 3, '🔌', 'The process was stopped. Unplanned coffee break.');
  const rejected = first('reviewer', /^\S+: rejected:/);
  if (rejected) add(rejected, 4, '🕵️', `The Reviewer sent ${label(msg(rejected).split(':')[0])} back for another pass. Tough but fair.`);
  const blocked = first('gate', /^\S+: policy-rejected:/);
  if (blocked) add(blocked, 5, '🚧', `Blocked a change to ${label(msg(blocked).split(':')[0])} that touched files outside the allowed folders. Rules are rules.`);
  const ids = new Map(finalEntries.map((e) => [e.id, e.status]));
  // A base the crew repaired (a healthy base ends as "healthy", never "passed").
  const baseRepaired = logEvents.find((e) => e.agent === 'night' && /^\S+#base@\S+ passed$/.test(msg(e)));
  if (baseRepaired) add(baseRepaired, 6, '🏗️', `${label(msg(baseRepaired).split(' ')[0])} repaired and green. Its upgrades can build on it now.`);
  const firstReady = logEvents.find((e) => e.agent === 'night' && /^\S+#\d+@\S+ passed$/.test(msg(e)));
  if (firstReady) add(firstReady, 7, '✅', `${label(msg(firstReady).split(' ')[0])} is the first upgrade ready for review.`);
  const change = first('crew', END_CHANGE);
  if (change) {
    const [, from, to] = END_CHANGE.exec(msg(change));
    add(change, 8, '⏰', `End time moved from ${from} to ${to}. The crew resets its alarm.`);
  }
  const last = logEvents.filter((e) => e.agent === 'night' && ids.has(msg(e).split(/[ :]/)[0])).at(-1);
  if (last && last !== firstReady && last !== baseRepaired) {
    const id = msg(last).split(/[ :]/)[0];
    add(last, 1, '🌅', `Last job of the night: ${label(id)} (${STATUS_TEXT[ids.get(id)] ?? ids.get(id)}). Lights off.`);
  }
  return picks
    .sort((a, b) => a.priority - b.priority)
    .slice(0, 8)
    .sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
    .map(({ emoji, time, agent, text, priority }) => ({ emoji, time, agent, text, priority }));
}

// ---------------------------------------------------------------------------
// The story: one view of the facts for markdown, HTML and Discord. Fixed
// templates only; the words come from here, the numbers from the facts.

const GREETING_EMOJI = { 'Good morning': '🌅', 'Good afternoon': '☀️', 'Good evening': '🌆', Hello: '🌙' };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Why a job beat us, in plain words (never raw error text): {key, one, many(n)}.
const CAUSES = {
  cancelled: { one: 'ended with cancelled CI jobs, no test failed', many: (n) => `${n} ended with cancelled CI jobs, no test failed` },
  policy: { one: 'needed files outside the allowed folders', many: (n) => `${n} needed files outside the allowed folders` },
  failing: { one: "still failed CI after Tirion's tries", many: (n) => `${n} still failed CI after Tirion's tries` },
  unknown: { one: 'gave up, reason not recorded', many: (n) => `${n} gave up, reason not recorded` },
};

function causeKey(entry, ctx) {
  if (entry.status === 'ci-cancelled') return 'cancelled';
  if (entry.status !== 'gave-up') return `status:${entry.status}`;
  const cause = causeOf(entry, ctx);
  if (/only had cancelled jobs/.test(cause)) return 'cancelled';
  if (/changes files outside/.test(cause)) return 'policy';
  if (cause === 'reason not recorded') return 'unknown';
  return 'failing';
}
const causeWords = (key) => CAUSES[key] ?? { one: STATUS_TEXT[key.slice(7)] ?? key.slice(7), many: (n) => `${n}: ${STATUS_TEXT[key.slice(7)] ?? key.slice(7)}` };

function storyOf(facts, ctx, failures) {
  const { logEvents } = ctx;
  const c = facts.counts;
  const shift = facts.shift ?? { text: '0h 00m' };
  const greeting = facts.greeting ?? 'Hello';
  const opening = `${GREETING_EMOJI[greeting] ?? '🌙'} **${greeting}! The night crew is clocking out.**`;
  const times = shift.startTime && shift.endTime ? ` (${shift.startTime} → ${shift.endTime})` : '';
  const sentence = `We took on ${plural(c.upgrades, 'broken upgrade')} in ${shift.text}${times}.`;
  const split = (upgrades, bases, word) => (bases > 0 ? ` (${upgrades} upgrade${upgrades === 1 ? '' : 's'} + ${bases} base${word})` : '');
  const numbers = `✅ **${c.ready} ready**${split(c.upgradesReady, c.baseRepairs, ' repair')} · 💥 **${c.beatUs} beat us**${split(c.upgradesFailed, c.basesFailed, c.basesFailed === 1 ? '' : 's')} · 💸 **${facts.tirionCostKnown ? facts.tirionCostText : 'cost unknown'}**`;

  const list = facts.needsYou ?? [];
  // Star: the best proven Tirion fix, else a base repair, else a restart the crew came back from.
  const resumes = (facts.resumes ?? []).map((line) => ({ time: line.slice(0, 5), step: /step (\d+)/.exec(line)?.[1] ?? null })).filter((r) => r.step);
  let star = null;
  const fixed = list.filter((l) => l.kind === 'tirion').sort((a, b) => Number(b.approved) - Number(a.approved) || a.tries - b.tries)[0];
  const repaired = list.find((l) => l.kind === 'base');
  if (fixed) star = `Tirion fixed ${fixed.label}${fixed.packages ? ` (${firstPackage(fixed.packages)})` : ''} in ${plural(fixed.tries, 'attempt')}${fixed.approved ? ', and the Reviewer approved it' : ''}.`;
  else if (repaired) star = `Tirion repaired the ${repaired.label} CI${repaired.readyDependents > 0 ? `, and ${plural(repaired.readyDependents, 'upgrade')} went green on it` : ''}.`;
  else if (resumes.length > 0) star = `Someone pulled the plug at step ${resumes[0].step}, and we carried on.`;
  const starIsRestart = !fixed && !repaired && resumes.length > 0;

  // Villain: the biggest shared cause, when at least 3 failed jobs share it.
  const byCause = new Map();
  for (const e of failures) {
    const key = causeKey(e, ctx);
    byCause.set(key, (byCause.get(key) ?? 0) + 1);
  }
  const [topKey, topCount] = [...byCause.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  let villain = null;
  if (topCount >= 3) {
    villain =
      topKey === 'cancelled'
        ? `${topCount} of ${failures.length} failed jobs ended with cancelled CI jobs, not failing tests.`
        : `${topCount} of ${failures.length} failed jobs share one cause: they ${causeWords(topKey).one}.`;
  }

  // Caught: the first reviewer rejection or diff-policy block, in one plain sentence.
  const msg = (e) => String(e.message ?? '');
  const catchEvent = logEvents.find((e) => (e.agent === 'reviewer' && /^\S+: rejected:/.test(msg(e))) || (e.agent === 'gate' && /^\S+: policy-rejected:/.test(msg(e))));
  let caught = null;
  if (catchEvent) {
    const raw = msg(catchEvent).split(':')[0];
    const who = /#base(?:@|$)/.test(raw) ? `${repoOfId(raw)} base` : `${repoOfId(raw) ?? raw} #${/#(\d+)/.exec(raw)?.[1] ?? '?'}`;
    const node = /remov\w*\s+Node(?:\.js)?\s+(\d+)/i.exec(msg(catchEvent));
    let text;
    if (catchEvent.agent === 'gate') text = `a fix for ${who} that changed files outside the allowed folders. Blocked and sent back.`;
    else if (node) text = `a fix for ${who} that made Node ${node[1]} pass by removing the Node ${node[1]} tests. Nice try. Sent back.`;
    else text = `a fix for ${who} that the Reviewer did not trust. Sent back.`;
    caught = { time: hhmm(catchEvent.ts), text };
  }

  // Restarts and early stops are always said, in one line.
  const notes = [];
  if (resumes.length > 0 && !starIsRestart) {
    notes.push(`🔌 Someone pulled the plug at step ${resumes[0].step}; we picked up again at ${resumes[0].time} with nothing done twice${resumes.length > 1 ? ` (${resumes.length} restarts)` : ''}.`);
  } else if (resumes.length === 0 && (facts.stops ?? []).length > 0) {
    notes.push(`🔌 The process was stopped at ${facts.stops[0].slice(0, 5)}.`);
  }
  // A stop someone asked for gives its reason; an error's text stays out of the short version.
  if (facts.stopped) {
    const reason = facts.stopped.reason ?? '';
    const plain = reason && !/error|fail|exception/i.test(reason);
    notes.push(`🛑 The shift stopped early at ${facts.stopped.time || '?'}${plain ? `: ${reason}` : '.'}`);
  }

  // What beat us: one row per repo, how many and why in plain words.
  const beat = [];
  for (const repo of facts.repos.map((r) => r.name)) {
    const mine = failures.filter((e) => repoOfId(e.id) === repo);
    const noCiBase = ctx.finalEntries.find((e) => isBaseId(e.id) && repoOfId(e.id) === repo && e.status === 'no-ci');
    if (mine.length === 0) continue;
    const why = [];
    const base = mine.find((e) => isBaseId(e.id));
    if (base) why.push(`the base check ${causeWords(causeKey(base, ctx)).one}, so its upgrades were skipped`);
    const counts = new Map();
    for (const e of mine.filter((x) => !isBaseId(x.id))) counts.set(causeKey(e, ctx), (counts.get(causeKey(e, ctx)) ?? 0) + 1);
    for (const [key, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) why.push(mine.length === 1 ? causeWords(key).one : causeWords(key).many(n));
    if (noCiBase && otherCiRuns(repo, logEvents)) why.push(NO_CI_BASE);
    beat.push({ repo, count: mine.length, why: why.join('; ') });
  }
  const testedAlone = facts.repos.filter((r) => r.baseStatus === 'no-ci' && otherCiRuns(r.name, logEvents)).map((r) => r.name);
  return { opening, sentence, numbers, notes, list, star, villain, caught, diary: facts.diary ?? [], beat, testedAlone };
}

const firstPackage = (packages) => {
  const all = String(packages).split(', ');
  return all.length > 1 ? `${all[0]} and ${all.length - 1} more` : all[0];
};

/**
 * The report greeting from the local time the shift really ended (or stopped):
 * 05:00-11:59 "Good morning", 12:00-16:59 "Good afternoon", 17:00-21:59
 * "Good evening", otherwise (or an unknown time) "Hello". The one function for
 * Discord, markdown and HTML.
 */
export function greetingFor(ms) {
  const d = new Date(ms);
  if (ms === null || ms === undefined || Number.isNaN(d.getTime())) return 'Hello';
  const h = d.getHours();
  if (h >= 5 && h < 12) return 'Good morning';
  if (h >= 12 && h < 17) return 'Good afternoon';
  if (h >= 17 && h < 22) return 'Good evening';
  return 'Hello';
}

// "🌅 **Good morning! The night crew is clocking out.**", and the older "Good morning. Shift ...".
const REPORT_OPENING = /^(?:(?:Good (?:morning|afternoon|evening)|Hello)\. |\S+ \*\*(?:Good (?:morning|afternoon|evening)|Hello)! The night crew is clocking out\.)/u;

/**
 * True for the first line of a finished report, with any greeting greetingFor()
 * gives, in the current opening and the older ones. Never true for "Progress
 * so far" or "Last report", which crew posts on request.
 */
export function isReportOpening(text) {
  return REPORT_OPENING.test(String(text ?? ''));
}

/** Visible lines of a markdown report: a closed <details> block counts as its one summary line. */
export function visibleLines(markdown) {
  let inside = false;
  let count = 0;
  let text = String(markdown ?? '');
  while (text.endsWith('\n')) text = text.slice(0, -1);
  for (const line of text.split('\n')) {
    if (line.startsWith('<details')) {
      count += 1;
      inside = true;
    } else if (line.startsWith('</details>')) inside = false;
    else if (!inside) count += 1;
  }
  return count;
}
export const MAX_VISIBLE_LINES = 45;

const mdLink = (item) => (item.prUrl ? ` [PR ${item.prNumber ?? 'link'}](${item.prUrl})` : '');
const cell = (text) => String(text ?? '').replaceAll('|', '\\|');
/** One coffee-break line: "**repo #12** chai 4.5.0 → 6.3.0: fixed by Tirion in 1 attempt. [PR 9](url)". */
export function listLine(item) {
  return `**${item.label}**${item.packages ? ` ${item.packages}` : ''}: ${doneText(item)}.${mdLink(item)}`;
}
/** What the crew did for a PR: "fixed by Tirion in 1 attempt", "base CI repaired by Tirion; merge it first, ...". */
export function doneText(item) {
  if (item.kind !== 'base') return item.done;
  return `${item.done.split(';')[0]}; merge it first${item.readyDependents > 0 ? `, ${plural(item.readyDependents, 'ready upgrade')} build${item.readyDependents === 1 ? 's' : ''} on it` : ''}`;
}
const details = (summary, lines) => [`<details><summary>${summary}</summary>`, '', ...lines, '', '</details>'];

/** The full report in GitHub markdown: the story up top (45 lines at most), the rest in closed <details>. */
export function renderTemplate(facts) {
  const v = facts.view;
  const checks = facts.checks ?? { demo: false, proof: 'CI + SonarQube gate' };
  const head = [v.opening, v.sentence, '', v.numbers, ...(facts.omegaScore ? [facts.omegaScore] : [])];
  // The full version says why an early stop happened; Discord only says when.
  const stoppedWhy = (n) => (n.startsWith('🛑') && facts.stopped?.reason && !n.includes(facts.stopped.reason) ? n.replace(/\.$/, `: ${facts.stopped.reason}`) : n);
  const notes = [...v.notes.map(stoppedWhy), ...(checks.demo ? ['🧪 Demo mode: fixes were checked by local tests (node --test) and the diff policy; SonarQube skipped in demo mode.'] : [])];
  if (notes.length > 0) head.push('', ...notes.map((n) => `- ${n}`));
  const star = [];
  if (v.star) star.push(`- ⭐ **Star of the night**: ${v.star}`);
  if (v.villain) star.push(`- 🦹 **Villain of the night**: ${v.villain}`);
  if (v.caught) star.push(`- 🕵️ **Caught at ${v.caught.time}**: ${v.caught.text}`);
  const starPart = star.length > 0 ? ['', '## ⭐ Star and villain', ...star] : [];
  // Short of room, the diary drops its least wanted lines first (never below 6).
  let diary = v.diary;
  const diaryPart = () => (diary.length > 0 ? ['', '## 📓 Night diary', ...diary.map((d) => `- ${d.emoji} ${d.time} ${d.agent}: ${d.text}`)] : []);
  const beatPart = ['', '## 💥 What beat us'];
  if (v.beat.length === 0) beatPart.push('Nothing beat us: every job that reached the crew was proven or is waiting.');
  else beatPart.push('| Repo | How many | Why |', '|---|---:|---|', ...v.beat.map((r) => `| ${cell(r.repo)} | ${r.count} | ${cell(r.why)} |`));

  const blocks = [];
  const raw = facts.whatWentWrong ?? [];
  if (raw.length > 0) blocks.push(details('Raw errors', ['```text', ...raw.map((l) => l.replaceAll('```', "'''")), '```']));
  const reviews = facts.reviews ?? { approved: 0, rejected: 0, skipped: 0, prs: [] };
  if (reviews.prs.length > 0) blocks.push(details('Reviewer results', [`- Reviewer (a second Tirion session): ${reviews.approved} approved, ${reviews.rejected} rejected, ${reviews.skipped} skipped.`, ...reviews.prs.map((pr) => `- ${labelOf(pr.id)}: ${pr.outcome}`)]));
  const learnedLines = [];
  for (const f of facts.learned?.fixes ?? []) {
    const bump = f.from && f.to ? `${f.from} → ${f.to}` : f.to ? `→ ${f.to}` : '';
    learnedLines.push(`- Fix hint: ${f.package}${bump ? ` ${bump}` : ''} in ${f.repo} — ${f.summary}`);
  }
  for (const l of facts.learned?.lessons ?? []) learnedLines.push(`- Lesson for ${l.repo}${l.pr !== null && l.pr !== undefined ? ` (PR #${l.pr})` : ''}: ${l.content}`);
  blocks.push(details('What we learned', learnedLines.length > 0 ? learnedLines : ['- Nothing new was stored in memory.']));
  blocks.push(details('Costs and numbers per repo', numbersLines(facts)));

  // The coffee-break list gets the lines left over; the rest of it goes in a closed block.
  const items = v.list.map((item, i) => `${i + 1}. ${listLine(item)}`);
  const listHead = ['', '## ☕ Your coffee-break list'];
  let shown = items.length === 0 ? ['Nothing is ready for review this time.'] : items;
  const fixedLines = () => head.length + listHead.length + starPart.length + diaryPart().length + beatPart.length + 1 + blocks.length;
  while (fixedLines() + shown.length > MAX_VISIBLE_LINES && diary.length > 6) {
    const drop = diary.reduce((worst, d) => ((d.priority ?? 0) > (worst.priority ?? 0) ? d : worst));
    diary = diary.filter((d) => d !== drop);
  }
  const fixed = fixedLines();
  if (fixed + shown.length > MAX_VISIBLE_LINES) {
    const room = Math.max(1, MAX_VISIBLE_LINES - fixed - 1);
    blocks.unshift(details(`${items.length - room} more PRs`, items.slice(room)));
    shown = items.slice(0, room);
  }
  return [...head, ...listHead, ...shown, ...starPart, ...diaryPart(), ...beatPart, '', ...blocks.flat(), ''].join('\n');
}

/** The numbers behind the story, per repo and for the night (inside a closed block). */
function numbersLines(facts) {
  const lines = [];
  const checks = facts.checks ?? { demo: false, proof: 'CI + SonarQube gate' };
  const shift = facts.shift;
  const c = facts.counts;
  lines.push(`- Shift ${shift.startTime || '?'} → ${shift.endTime || '?'} (${shift.text}), ${facts.repoCount} repo${facts.repoCount === 1 ? '' : 's'}, ${facts.redPrsTotal} red Dependabot PR${facts.redPrsTotal === 1 ? '' : 's'}.`);
  lines.push(`- Upgrades: ${c.upgradesReady} of ${c.upgrades} ready, ${c.upgradesFailed} beat us. Base repairs: ${c.baseRepairs} ready, ${c.basesFailed} failed.`);
  for (const ch of facts.endTimeChanges ?? []) lines.push(`- The end time changed from ${ch.from} to ${ch.to} at ${ch.at}.`);
  if (facts.stopped) lines.push(`- The shift stopped early at ${facts.stopped.time || '?'}: ${facts.stopped.reason}`);
  for (const repo of facts.repos) {
    const bits = [];
    bits.push(repo.scouted === false ? 'not checked this shift' : `${repo.redPrCount} red PR${repo.redPrCount === 1 ? '' : 's'}`);
    if (repo.baseFix) {
      const why = repo.baseNeedsHuman ? ` (needs a human: ${repo.baseNeedsHuman}${repo.basePrUrl ? `, ${repo.basePrUrl}` : ''})` : repo.basePrUrl ? ` (${repo.basePrUrl})` : '';
      bits.push(`base CI fixed${why}`);
    } else if (repo.baseHealthy) bits.push('base CI healthy');
    else if (repo.baseStatus === 'no-ci' && facts.view?.testedAlone?.includes(repo.name)) bits.push('base check started no CI (upgrades tested on their own)');
    else if (repo.baseStatus) bits.push(`base CI: ${STATUS_TEXT[repo.baseStatus] ?? repo.baseStatus}`);
    if (repo.greenAlone > 0) bits.push(`${repo.greenAlone} went green with no code change`);
    if (repo.fixedByTirion > 0) bits.push(`${repo.fixedByTirion} fixed by Tirion and proven`);
    if (repo.needsHuman > 0) bits.push(`${repo.needsHuman} draft${repo.needsHuman === 1 ? '' : 's'} need${repo.needsHuman === 1 ? 's' : ''} a human`);
    if (repo.gaveUp > 0) bits.push(`${repo.gaveUp} gave up`);
    if (repo.waiting > 0) bits.push(`${repo.waiting} still waiting on SonarQube`);
    lines.push(`- ${repo.name}: ${bits.join('; ')}.`);
  }
  lines.push(
    `- ${facts.handedToTirion.upgrades} code break${facts.handedToTirion.upgrades === 1 ? '' : 's'} handed to Tirion: ${facts.fixedByTirion} fixed and proven on ${checks.proof} · ${facts.gaveUp.length} gave up (see below)`,
  );
  lines.push(`- ${facts.baseFixes} base fix${facts.baseFixes === 1 ? '' : 'es'} (${facts.baseFixedByTirion} by Tirion); ${facts.greenFromBaseAlone} PR${facts.greenFromBaseAlone === 1 ? '' : 's'} went green from the base fix alone.`);
  const rejected = `the Gatekeeper rejected ${facts.policyRejected} change${facts.policyRejected === 1 ? '' : 's'} by diff policy.`;
  if (checks.demo) lines.push(`- SonarQube skipped in demo mode; ${rejected}`);
  else lines.push(`- SonarQube sent ${facts.sonarSentBack} fix${facts.sonarSentBack === 1 ? '' : 'es'} back; ${rejected}`);
  if (facts.stops.length > 0 || facts.resumes.length > 0) {
    lines.push(`- ${facts.stops.length} stop${facts.stops.length === 1 ? '' : 's'} and ${facts.resumes.length} restart${facts.resumes.length === 1 ? '' : 's'} (no finished work repeated):`);
    for (const line of facts.timeline ?? [...facts.stops, ...facts.resumes]) lines.push(`  - ${line}`);
  }
  lines.push(`- Tirion sessions: ${facts.tirionSessions} · Tirion spend: ${facts.tirionCostText} · CI minutes waited: ${facts.ciMinutes} · shift length: ${facts.shift.text}`);
  return lines;
}

const escapeHtml = (text) =>
  String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

// Short link text: "PR #12" for a pull request, else the URL itself.
const linkify = (escaped) =>
  escaped.replace(/https?:\/\/[^\s<()]*[^\s<().,;:!?]/g, (url) => {
    const pr = /\/pull\/(\d+)$/.exec(url);
    return `<a href="${url}">${pr ? `PR #${pr[1]}` : url}</a>`;
  });

/**
 * A self-contained one-page HTML dashboard of the morning report: big numbers
 * from the facts, then the report's sections (the night diary as a timeline).
 * No external files or scripts; every piece of text is escaped. Works on a phone.
 */
export function renderHtml(markdown, facts) {
  if (facts?.view) return dashboardHtml(facts);
  const body = [];
  const open = [];
  const closeTo = (depth) => {
    while (open.length > depth) body.push(open.pop());
  };
  let section = '';
  for (const raw of String(markdown ?? '').split('\n')) {
    const line = raw.trimEnd();
    const item = /^( *)- (.*)$/.exec(line);
    if (item) {
      const depth = item[1].length >= 2 ? 2 : 1;
      if (open.length < depth) {
        // A nested list goes inside the item before it.
        if (depth === 2 && body.at(-1)?.endsWith('</li>')) body[body.length - 1] = body.at(-1).slice(0, -'</li>'.length);
        body.push(depth === 1 && section === 'Night diary' ? '<ul class="timeline">' : '<ul>');
        open.push(depth === 2 ? '</ul></li>' : '</ul>');
      }
      closeTo(depth);
      body.push(`<li>${linkify(escapeHtml(item[2]))}</li>`);
      continue;
    }
    closeTo(0);
    if (line === '') continue;
    const heading = /^(Needs you|What went wrong|Night diary|Learned tonight|Details):$/.exec(line);
    if (heading) {
      section = heading[1];
      body.push(`<h2>${escapeHtml(line)}</h2>`);
    } else if (isReportOpening(line)) body.push(`<p class="lead">${escapeHtml(line)}</p>`);
    else if (line.startsWith('  ')) body.push(`<p class="repo">${linkify(escapeHtml(line.trim()))}</p>`);
    else body.push(`<p>${linkify(escapeHtml(line.replace(/^#+\s*/, '')))}</p>`);
  }
  closeTo(0);
  const tiles = facts?.result
    ? [
        [facts.result.ready, 'ready'],
        [facts.result.gaveUp, 'gave up'],
        [facts.result.toReview, 'PRs to review'],
        [facts.tirionCostText ?? 'unknown', 'Tirion cost'],
        [facts.shift?.text ?? '', 'shift'],
      ]
    : [];
  const stats = tiles.length > 0 ? `<div class="stats">${tiles.map(([n, label]) => `<div class="stat"><b>${escapeHtml(n)}</b><span>${escapeHtml(label)}</span></div>`).join('')}</div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Morning report — ${escapeHtml(facts?.date ?? '')}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 40px 20px; font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background: #f5f4ef; color: #1d2330; }
  main { max-width: 760px; margin: 0 auto; background: #fff; border: 1px solid #ddd8cc; border-radius: 14px; padding: 34px 38px; box-shadow: 0 10px 30px rgba(20, 25, 40, .06); }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 10px; margin: 18px 0 8px; }
  .stat { background: #faf8f1; border: 1px solid #ece8dd; border-radius: 10px; padding: 12px; text-align: center; }
  .stat b { display: block; font-size: 30px; line-height: 1.1; }
  .stat span { color: #6b6455; font-size: 13px; }
  .timeline { list-style: none; padding-left: 14px; border-left: 3px solid #d4a72c; }
  .timeline li { position: relative; padding-left: 8px; }
  .timeline li::before { content: ""; position: absolute; left: -22px; top: .55em; width: 11px; height: 11px; border-radius: 50%; background: #d4a72c; }
  @media (max-width: 560px) { body { padding: 12px 8px; } main { padding: 18px 16px; border-radius: 10px; } .stat b { font-size: 24px; } }
  .lead { font-size: 19px; font-weight: 650; margin-top: 0; }
  h2 { font-size: 14px; letter-spacing: .06em; text-transform: uppercase; color: #6b6455; margin: 28px 0 8px; border-top: 1px solid #ece8dd; padding-top: 16px; }
  .repo { background: #faf8f1; border-left: 3px solid #d4a72c; padding: 8px 12px; margin: 6px 0; border-radius: 0 8px 8px 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  p { margin: 6px 0; }
  ul { margin: 4px 0 0; padding-left: 22px; }
  li { margin: 5px 0; overflow-wrap: anywhere; }
  a { color: #0b63c5; }
  footer { max-width: 760px; margin: 16px auto 0; color: #8a8476; font-size: 12px; text-align: center; }
</style>
</head>
<body>
<main>
<h1 style="display:none">Morning report ${escapeHtml(facts?.date ?? '')}</h1>
${body.length > 0 && body[0].startsWith('<p class="lead">') ? body.shift() : ''}
${stats}
${body.join('\n')}
</main>
<footer>Upgrade Night Crew · every number computed from the night's ledger and log</footer>
</body>
</html>
`;
}

/** The project on GitHub, linked from the page's footer. */
export const PROJECT_URL = 'https://github.com/Aryan7098/upgrade-night-crew';

/**
 * The page's colours. Every piece of text sits on an opaque colour from this list
 * (cards, notes, the night band behind the header, the footer), never on the
 * night-to-sunrise gradient itself, so each pair below is the real contrast.
 */
export const PAGE_COLORS = Object.freeze({
  ink: '#1d2330',
  muted: '#5b5446',
  link: '#0b4fa0',
  card: '#ffffff',
  note: '#fff3d6',
  night: '#0b1633',
  dusk: '#1d3466',
  skyText: '#f4f1ff',
  skySub: '#c9d3f2',
  page: '#fff7ec',
});
/** [text, background, where]: each must reach 4.5:1. */
export const PAGE_CONTRAST = Object.freeze([
  ['ink', 'card', 'card text'],
  ['muted', 'card', 'labels in cards'],
  ['link', 'card', 'links in cards'],
  ['ink', 'note', 'notes'],
  ['skyText', 'night', 'heading, top of the night band'],
  ['skyText', 'dusk', 'heading, bottom of the night band'],
  ['skySub', 'night', 'sentence, top of the night band'],
  ['skySub', 'dusk', 'sentence, bottom of the night band'],
  ['muted', 'page', 'footer'],
  ['link', 'page', 'footer links'],
]);

/** "Good morning! 8 ready, 14 beat us, $9.58, 9h 59m": the page's description, from the facts. */
export function pageSummary(facts) {
  const c = facts.counts ?? {};
  const cost = facts.tirionCostKnown ? facts.tirionCostText : 'cost unknown';
  return `${facts.greeting ?? 'Hello'}! ${c.ready ?? 0} ready, ${c.beatUs ?? 0} beat us, ${cost}, ${facts.shift?.text ?? '0h 00m'}`;
}

const prLink = (item) => (/^https:\/\//.test(item.prUrl ?? '') ? ` <a class="pr" href="${escapeHtml(item.prUrl)}">PR ${escapeHtml(item.prNumber ?? 'link')}</a>` : '');

/**
 * The morning report as one self-contained page: a night-blue header fading
 * into a sunrise, big numbers, a card per PR, the diary as a timeline, and the
 * rest in closed <details>. No scripts or external files; all text is escaped.
 */
function dashboardHtml(facts) {
  const v = facts.view;
  const c = facts.counts;
  const md = renderTemplate(facts);
  const tiles = [
    [c.ready, 'ready', c.baseRepairs > 0 ? `${c.upgradesReady} upgrades + ${c.baseRepairs} base` : ''],
    [c.beatUs, 'beat us', c.basesFailed > 0 ? `${c.upgradesFailed} upgrades + ${c.basesFailed} base${c.basesFailed === 1 ? '' : 's'}` : ''],
    [facts.tirionCostKnown ? facts.tirionCostText : '?', 'Tirion cost', ''],
    [facts.shift?.text ?? '', 'on shift', ''],
  ];
  const stats = tiles.map(([n, label, sub]) => `<div class="stat"><b>${escapeHtml(n)}</b><span>${escapeHtml(label)}</span>${sub ? `<small>${escapeHtml(sub)}</small>` : ''}</div>`).join('');
  const cards = v.list.length === 0 ? '<p class="empty">Nothing is ready for review this time.</p>' : v.list.map((item) => `<li class="card ${escapeHtml(item.kind)}"><b>${escapeHtml(item.label)}</b>${item.packages ? ` <span>${escapeHtml(item.packages)}</span>` : ''}<p>${escapeHtml(doneText(item))}.${prLink(item)}</p></li>`).join('\n');
  const highlights = [
    v.star ? `<li><b>⭐ Star of the night</b> ${escapeHtml(v.star)}</li>` : '',
    v.villain ? `<li><b>🦹 Villain of the night</b> ${escapeHtml(v.villain)}</li>` : '',
    v.caught ? `<li><b>🕵️ Caught at ${escapeHtml(v.caught.time)}</b> ${escapeHtml(v.caught.text)}</li>` : '',
  ].filter(Boolean);
  const diary = v.diary.map((d) => `<li><time>${escapeHtml(d.time)}</time> <span class="emoji">${escapeHtml(d.emoji)}</span> <i>${escapeHtml(d.agent)}</i> ${escapeHtml(d.text)}</li>`).join('\n');
  const beat = v.beat.length === 0 ? '<p>Nothing beat us: every job that reached the crew was proven or is waiting.</p>' : `<table><thead><tr><th>Repo</th><th>How many</th><th>Why</th></tr></thead><tbody>${v.beat.map((r) => `<tr><td>${escapeHtml(r.repo)}</td><td>${r.count}</td><td>${escapeHtml(r.why)}</td></tr>`).join('')}</tbody></table>`;
  // The closed blocks of the markdown, as native <details> (lines escaped one by one).
  const blocks = [];
  const re = /<details><summary>([^<]*)<\/summary>\n\n([\s\S]*?)\n\n<\/details>/g;
  for (const m of md.matchAll(re)) {
    const lines = m[2].split('\n').filter((l) => !l.startsWith('```'));
    blocks.push(`<details><summary>${escapeHtml(m[1])}</summary><ul>${lines.map((l) => `<li>${linkify(escapeHtml(l.replace(/^\s*(?:- |\d+\. )/, '')))}</li>`).join('')}</ul></details>`);
  }
  const notes = v.notes.map((n) => `<p class="note">${escapeHtml(n)}</p>`).join('');
  const P = PAGE_COLORS;
  const title = `Morning report ${facts.night ?? facts.date ?? ''}: ${c.ready} ready, ${c.beatUs} beat us`;
  const description = pageSummary(facts);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:type" content="article">
<meta name="theme-color" content="${P.night}">
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { max-width: 100%; }
  body { margin: 0; font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: ${P.ink}; background: linear-gradient(180deg, ${P.dusk} 0, #f3b27a 320px, #fde6c8 560px, ${P.page} 900px) no-repeat, ${P.page}; min-height: 100vh; }
  /* Text never sits on the gradient: the header has its own night band, everything else an opaque box. */
  .sky { background: linear-gradient(180deg, ${P.night}, ${P.dusk}); }
  header { color: ${P.skyText}; padding: 36px 20px 22px; max-width: 820px; margin: 0 auto; overflow-wrap: anywhere; }
  header h1 { font-size: 26px; margin: 0 0 6px; }
  header p { margin: 0; color: ${P.skySub}; }
  main { max-width: 820px; margin: 0 auto; padding: 14px 20px 40px; overflow-wrap: anywhere; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 0 0 18px; }
  .stat { background: ${P.card}; border-radius: 14px; padding: 14px; text-align: center; box-shadow: 0 6px 20px rgba(10, 20, 50, .18); min-width: 0; }
  .stat b { display: block; font-size: 38px; line-height: 1.1; }
  .stat span { display: block; color: ${P.muted}; font-weight: 600; }
  .stat small { color: ${P.muted}; }
  section { background: ${P.card}; border-radius: 14px; padding: 18px 20px; margin: 14px 0; box-shadow: 0 4px 16px rgba(80, 50, 20, .08); }
  h2 { font-size: 18px; margin: 0 0 10px; }
  .note { background: ${P.note}; border-radius: 10px; padding: 8px 12px; margin: 6px 0; }
  .cards { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
  .card { border: 1px solid #efe4d2; border-left: 5px solid #e6a04a; border-radius: 10px; padding: 10px 12px; }
  .card.base { border-left-color: #3b6fd8; } .card.tirion { border-left-color: #2f9e5b; } .card.human, .card.waiting { border-left-color: #c2554a; }
  .card span { color: ${P.muted}; } .card p { margin: 4px 0 0; }
  .pr { white-space: nowrap; font-weight: 600; }
  .highlights { list-style: none; padding: 0; margin: 0; } .highlights li { margin: 8px 0; }
  .timeline { list-style: none; margin: 0; padding-left: 16px; border-left: 3px solid #e6a04a; }
  .timeline li { position: relative; margin: 10px 0; padding-left: 6px; }
  .timeline li::before { content: ""; position: absolute; left: -24px; top: .5em; width: 13px; height: 13px; border-radius: 50%; background: #e6a04a; border: 2px solid #fff; }
  time { font-variant-numeric: tabular-nums; font-weight: 700; }
  i { color: ${P.muted}; }
  table { border-collapse: collapse; width: 100%; table-layout: fixed; } th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #efe4d2; vertical-align: top; overflow-wrap: anywhere; } th:nth-child(2), td:nth-child(2) { text-align: right; width: 5.5em; } th:first-child { width: 34%; }
  details { margin: 8px 0; } summary { cursor: pointer; font-weight: 600; } details ul { padding-left: 20px; } details li { overflow-wrap: anywhere; font-size: 14px; }
  a { color: ${P.link}; }
  footer { background: ${P.page}; text-align: center; color: ${P.muted}; font-size: 13px; padding: 12px 16px 24px; overflow-wrap: anywhere; }
  @media (max-width: 560px) { header { padding: 22px 14px 14px; } header h1 { font-size: 21px; } main { padding: 12px 10px 24px; } section { padding: 14px 12px; } .stat b { font-size: 28px; } .stats { grid-template-columns: 1fr 1fr; } }
</style>
</head>
<body>
<div class="sky"><header><h1>${escapeHtml(v.opening.replaceAll('**', ''))}</h1><p>${escapeHtml(v.sentence)}</p></header></div>
<main>
<div class="stats">${stats}</div>
${facts.omegaScore ? `<p class="note score">${escapeHtml(facts.omegaScore)}</p>` : ''}
${notes}
<section><h2>☕ Your coffee-break list</h2><ul class="cards">
${cards}
</ul></section>
${highlights.length > 0 ? `<section><h2>⭐ Star and villain</h2><ul class="highlights">${highlights.join('')}</ul></section>` : ''}
${diary ? `<section><h2>📓 Night diary</h2><ul class="timeline">
${diary}
</ul></section>` : ''}
<section><h2>💥 What beat us</h2>${beat}</section>
<section><h2>More</h2>${blocks.join('\n')}</section>
</main>
<footer>Upgrade Night Crew · every number computed from the night's ledger, log and state<br><a href="morning-report.md">The report as markdown</a> · <a href="${PROJECT_URL}">The project on GitHub</a></footer>
</body>
</html>
`;
}

/** Every number in `text` must appear in the facts (a cheap anti-invention check). */
export function numbersMatch(text, facts) {
  const haystack = JSON.stringify(facts);
  const numbers = String(text ?? '').match(/\d+(?:\.\d+)?/g) ?? [];
  const bad = numbers.filter((n) => !haystack.includes(n));
  return { ok: bad.length === 0, bad };
}

/** Default prose source: no model wired here, so the template is used and the log says why. */
async function defaultGenerate() {
  return {
    text: null,
    reason: 'no Omega model provider is configured for the Reporter; numbers and the plain template were computed in code',
  };
}

async function inferNight(date, ledger) {
  const prev = localDate(new Date(new Date(`${date}T12:00:00`).getTime() - 86_400_000));
  const meta = await readJson(path.join(stateDir(), 'night.json'), null);
  if (meta?.night && (meta.night === date || meta.night === prev)) return meta.night;
  if (ledger.some((e) => e.night === prev)) return prev;
  if (ledger.some((e) => e.night === date)) return date;
  if (meta?.night) return meta.night;
  return date;
}

async function readTargets() {
  try {
    const targets = JSON.parse(await readFile(path.resolve('targets.json'), 'utf8'));
    return Array.isArray(targets) ? targets.map((t) => t.name) : [];
  } catch {
    return [];
  }
}

/**
 * Build and write the morning report for a night. Called at SHIFT_END by
 * night.mjs (date = the morning date, folder = the shift date) and by the CLI.
 * The files go to runs/<folder>/ (default: runs/<date>/). Resolves the facts.
 */
export async function report(options = {}) {
  const logger = options.logger ?? log;
  const date = options.date ?? localDate();
  const ledger = options.ledger ?? (await readLedger());
  const night = options.night ?? (await inferNight(date, ledger));
  const logEvents = options.logEvents ?? (await loadLogEvents(night, date));
  const states = options.states ?? (await loadStateFiles());
  // The shift's own record, when it is this night's: its repos and when it started.
  const meta = await readJson(path.join(stateDir(), 'night.json'), null);
  const own = meta?.night === night ? meta : null;
  const repoNames = options.repoNames ?? (Array.isArray(own?.repos) ? own.repos : await readTargets());
  const startedAt = options.startedAt ?? own?.startedAt ?? null;
  let learned = options.learned;
  if (!learned) {
    try {
      learned = await learnedOn([night, date]);
    } catch (err) {
      logger('reporter', `could not read state/memory (${err.message}), reporting no learned items`);
      learned = { fixes: [], lessons: [] };
    }
  }
  // The queue names each job's packages and versions (Needs you) and the upgrades a failed base held back.
  const queued = options.queue ?? (await readJson(queuePath(), []));
  const queue = Array.isArray(queued) ? queued : [];
  const facts = computeFacts({ night, date, ledger, logEvents, states, learned, repoNames, endedAt: options.endedAt ?? null, stopped: options.stopped ?? null, demo: options.demo === true, startedAt, queue });

  const folder = options.folder ?? date;
  const dir = path.join(options.runsDir ?? runsDir(), folder);
  mkdirSync(dir, { recursive: true });
  const { writeFile } = await import('node:fs/promises');
  // results.json and Omega's score (eval.json) next to the report. Neither can stop the report.
  const results = { night, folder, attemptLimit: Number.isInteger(options.attemptLimit) ? options.attemptLimit : null, jobs: facts.results };
  try {
    await writeFile(path.join(dir, 'results.json'), `${JSON.stringify(results, null, 2)}\n`, 'utf8');
    const score = await (options.scoreFolder ?? scoreFolder)(dir, { root: options.runsDir ?? runsDir() });
    facts.omegaScore = scoreLine(score);
    logger('reporter', `${facts.omegaScore} (runs/${folder}/eval.json)`);
  } catch (err) {
    logger('reporter', `could not score the night with Omega (${err?.message ?? err}), going on without the score`);
  }

  let text = null;
  let why = '';
  const generate = options.generate === undefined ? defaultGenerate : options.generate;
  if (generate) {
    try {
      const result = await generate(facts);
      if (result?.text) {
        const check = numbersMatch(result.text, facts);
        const claimsSonar = facts.checks?.demo && /sonar/i.test(result.text) && !/skipped in demo mode/i.test(result.text);
        if (claimsSonar) why = 'the model mentioned SonarQube, which does not run in demo mode';
        else if (check.ok) text = result.text.trim();
        else why = `the model used numbers that are not in the facts (${check.bad.slice(0, 5).join(', ')})`;
      } else {
        why = result?.reason || 'the model returned no text';
      }
    } catch (err) {
      why = err.message;
    }
  }
  let usedTemplate = false;
  if (!text) {
    text = renderTemplate(facts);
    usedTemplate = true;
    logger('reporter', `morning report for ${date}: ${why ? `model unavailable (${why}), ` : ''}using the plain template`);
  } else {
    logger('reporter', `morning report for ${date}: written by the Omega model`);
  }

  const mdPath = path.join(dir, 'morning-report.md');
  const htmlPath = path.join(dir, 'morning-report.html');
  await writeFile(mdPath, `${text}\n`, 'utf8');
  // The dashboard is built from the facts; model prose gets the plain page of its own text.
  const html = renderHtml(text, usedTemplate ? facts : { ...facts, view: undefined });
  await writeFile(htmlPath, html, 'utf8');
  logger('reporter', `wrote runs/${folder}/morning-report.md and morning-report.html (${usedTemplate ? 'template' : 'model'})`);
  // REPORT_REPO (off by default): publish the markdown once per shift; never throws, never waits long.
  const reportUrl = options.publish === false ? null : await publishReport({ folder, markdown: `${text}\n`, html, env: options.env ?? process.env, gh: options.publishGh ?? null, site: options.publishSite ?? {}, logger, root: options.runsDir ?? runsDir() });
  return { ...facts, reportText: text, usedTemplate, reportUrl };
}

async function main(argv) {
  const date = argv[0] ?? localDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('usage: node src/agents/reporter.mjs [YYYY-MM-DD]');
  const facts = await report({ date });
  console.log(facts.reportText);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`reporter: ${err.message}`);
    process.exitCode = 1;
  });
}
