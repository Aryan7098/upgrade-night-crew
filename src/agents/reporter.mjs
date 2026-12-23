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
  return facts;
}

// ---------------------------------------------------------------------------
// Needs you, What went wrong, Night diary (fixed rules and templates over the facts)

const BASE_BRANCH = 'night-shift/base'; // prep.mjs: upgrades of a repaired base build on it
const STILL_FAILING = /^still failing after \d+ Tirion attempts?:\s*/;
// Tirion's own words ("I made no changes.", "I'm finishing a check ...") are not a reason.
const FIRST_PERSON = /^I(?:\b|['’])/;
const STATUS_TEXT = { 'gave-up': 'gave up', 'no-ci': 'no CI ran', 'ci-cancelled': 'CI cancelled', 'base-broken': 'the base is broken', error: 'crashed', timeout: 'CI did not finish in time', budget: 'out of Tirion budget' };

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
    if (base) {
      done = n > 0 ? 'base CI repaired by Tirion' : 'base CI checked';
      const dependents = finalEntries.filter((e) => !isBaseId(e.id) && repoOfId(e.id) === repoOfId(entry.id) && onBase(e.id)).map((e) => targetOf(e.id));
      if (dependents.length > 0) done += `; ${dependents.join(', ')} build on it, merge it first`;
    } else if (entry.status === 'passed' && n > 0) {
      const review = states[stateKeyOf(entry.id)]?.review?.status;
      const tries = attemptsOf(entry.id).length;
      done = `fixed by Tirion in ${tries} attempt${tries === 1 ? '' : 's'}${review === 'approved' ? ', Reviewer approved' : ''}`;
    } else if (entry.status === 'passed') {
      done = onBase(entry.id) ? 'green on the repaired base, no code change' : 'green with no code change';
    } else done = '';
    if (entry.status === 'needs-human') done = `${done ? `${done}; ` : ''}draft, needs a human: ${oneLine(entry.reason, 120) || 'reason not recorded'}`;
    if (entry.status === 'waiting') done = 'waiting on SonarQube';
    const packages = base ? '' : packagesOf(entry.id, ctx);
    const text = `${labelOf(entry.id)}: ${packages ? `${packages}, ` : ''}${done}`;
    return { id: entry.id, base, prUrl: entry.prUrl ?? null, text };
  });
  return [...lines.filter((l) => l.base), ...lines.filter((l) => !l.base)];
}

/**
 * 6 to 8 short diary lines from real log events, one fixed template each; an
 * event that did not happen gives no line. The jokes are about the crew only.
 */
export function nightDiary(logEvents, { repoCount = 0, finalEntries = [] } = {}) {
  const msg = (e) => String(e.message ?? '');
  const first = (agent, pattern) => logEvents.find((e) => e.agent === agent && pattern.test(msg(e)));
  const picks = [];
  const add = (event, text) => {
    if (event) picks.push({ ts: event.ts, time: hhmm(event.ts), agent: event.agent, text });
  };
  add(first('night', /^shift started/), `Clocked in with ${repoCount} repo${repoCount === 1 ? '' : 's'} on the list and a fresh pot of virtual coffee.`);
  const fix = first('fixer', /^\S+ attempt \d+: pushed [0-9a-f]{7}/);
  if (fix) {
    const [, id, sha] = /^(\S+) attempt \d+: pushed ([0-9a-f]{7})/.exec(msg(fix));
    add(fix, `First fix of the night pushed for ${id} (${sha}). Now the long stare at CI.`);
  }
  const ready = first('night', /^\S+#\S+ passed$/);
  if (ready) add(ready, `${labelOf(msg(ready).split(' ')[0])} is ready for review. First green of the night!`);
  const rejected = first('reviewer', /^\S+: rejected:/);
  if (rejected) add(rejected, `The Reviewer sent ${msg(rejected).split(':')[0]} back for another pass. Tough but fair.`);
  const blocked = first('gate', /^\S+: policy-rejected:/);
  if (blocked) add(blocked, `Blocked a change to ${msg(blocked).split(':')[0]} that touched files outside the allowed folders. Rules are rules.`);
  const restart = first('night', /^picked up again/);
  if (restart) add(restart, `Back on my feet after a restart, ${msg(restart).replace(/\s*\(.*$/, '')}. Nothing done twice.`);
  const change = first('crew', END_CHANGE);
  if (change) {
    const [, from, to] = END_CHANGE.exec(msg(change));
    add(change, `End time moved from ${from} to ${to}. The night shift resets its alarm.`);
  }
  const ids = new Map(finalEntries.map((e) => [e.id, e.status]));
  const last = logEvents.filter((e) => e.agent === 'night' && ids.has(msg(e).split(/[ :]/)[0])).at(-1);
  if (last && last !== ready) {
    const id = msg(last).split(/[ :]/)[0];
    add(last, `Last job of the night: ${labelOf(id)} (${STATUS_TEXT[ids.get(id)] ?? ids.get(id)}). Lights off.`);
  }
  return picks.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0)).map(({ time, agent, text }) => ({ time, agent, text }));
}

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

const REPORT_OPENING = /^(?:Good (?:morning|afternoon|evening)|Hello)\. /;

/**
 * True for the first line of a finished report, with any greeting greetingFor()
 * gives (and the old "Good morning"). Never true for "Progress so far" or
 * "Last report", which crew posts on request.
 */
export function isReportOpening(text) {
  return REPORT_OPENING.test(String(text ?? ''));
}

/** The plain, honest template. Every number here comes from `facts`. */
export function renderTemplate(facts) {
  const lines = [];
  const shift = facts.shift;
  lines.push(
    `${facts.greeting ?? 'Hello'}. Shift ${shift.startTime || '?'} → ${shift.endTime || '?'} (${shift.text}), ${facts.repoCount} repo${facts.repoCount === 1 ? '' : 's'}, ${facts.redPrsTotal} red Dependabot PR${facts.redPrsTotal === 1 ? '' : 's'}.`,
  );
  if (facts.resultLine) lines.push(facts.resultLine);
  if (facts.stopped) lines.push(`The shift stopped early at ${facts.stopped.time || '?'}: ${facts.stopped.reason}`);
  for (const c of facts.endTimeChanges ?? []) lines.push(`The end time changed from ${c.from} to ${c.to} at ${c.at}.`);
  const checks = facts.checks ?? { demo: false, proof: 'CI + SonarQube gate' };
  if (checks.demo) lines.push('Demo mode: fixes were checked by local tests (node --test) and the diff policy; SonarQube skipped in demo mode.');
  lines.push('');
  lines.push('Needs you:');
  const needsYou = facts.needsYou ?? [];
  if (needsYou.length === 0) lines.push('- Nothing right now.');
  for (const n of needsYou) lines.push(`- ${n.text}${n.prUrl ? ` — ${n.prUrl}` : ''}`);
  lines.push('');
  lines.push('What went wrong:');
  const wrong = facts.wentWrong ?? [];
  if (wrong.length === 0) lines.push('- Nothing broke: every job that reached the crew was proven or is waiting.');
  for (const group of wrong) {
    if (group.items.length === 1) lines.push(`- ${group.repo} ${group.items[0].targets}: ${group.items[0].text}`);
    else {
      lines.push(`- ${group.repo}:`);
      for (const item of group.items) lines.push(`  - ${item.targets}: ${item.text}`);
    }
  }
  const diary = facts.diary ?? [];
  if (diary.length > 0) {
    lines.push('');
    lines.push('Night diary:');
    for (const d of diary) lines.push(`- ${d.time} ${d.agent}: ${d.text}`);
  }
  lines.push('');
  lines.push('Learned tonight:');
  const fixes = facts.learned?.fixes ?? [];
  const lessons = facts.learned?.lessons ?? [];
  if (fixes.length === 0 && lessons.length === 0) lines.push('- Nothing new was stored in memory.');
  for (const f of fixes) {
    const bump = f.from && f.to ? `${f.from} → ${f.to}` : f.to ? `→ ${f.to}` : '';
    lines.push(`- Fix hint: ${f.package}${bump ? ` ${bump}` : ''} in ${f.repo} — ${f.summary}`);
  }
  for (const l of lessons) lines.push(`- Lesson for ${l.repo}${l.pr !== null && l.pr !== undefined ? ` (PR #${l.pr})` : ''}: ${l.content}`);
  lines.push('');
  lines.push('Details:');
  for (const repo of facts.repos) {
    const bits = [];
    bits.push(repo.scouted === false ? 'not checked this shift' : `${repo.redPrCount} red PR${repo.redPrCount === 1 ? '' : 's'}`);
    if (repo.baseFix) {
      const why = repo.baseNeedsHuman ? ` (needs a human: ${repo.baseNeedsHuman}${repo.basePrUrl ? `, ${repo.basePrUrl}` : ''})` : repo.basePrUrl ? ` (${repo.basePrUrl})` : '';
      bits.push(`base CI fixed${why}`);
    } else if (repo.baseHealthy) bits.push('base CI healthy');
    else if (repo.baseStatus) bits.push(`base CI: ${STATUS_TEXT[repo.baseStatus] ?? repo.baseStatus}`);
    if (repo.greenAlone > 0) bits.push(`${repo.greenAlone} went green with no code change`);
    if (repo.fixedByTirion > 0) bits.push(`${repo.fixedByTirion} fixed by Tirion and proven`);
    if (repo.needsHuman > 0) bits.push(`${repo.needsHuman} draft${repo.needsHuman === 1 ? '' : 's'} need${repo.needsHuman === 1 ? 's' : ''} a human`);
    if (repo.gaveUp > 0) bits.push(`${repo.gaveUp} gave up`);
    if (repo.waiting > 0) bits.push(`${repo.waiting} still waiting on SonarQube`);
    lines.push(`  ${repo.name}: ${bits.join('; ')}.`);
  }
  lines.push('');
  lines.push(
    `  ${facts.handedToTirion.upgrades} code break${facts.handedToTirion.upgrades === 1 ? '' : 's'} handed to Tirion: ${facts.fixedByTirion} fixed and proven on ${checks.proof} · ${facts.gaveUp.length} gave up (see below)`,
  );
  lines.push(`  ${facts.baseFixes} base fix${facts.baseFixes === 1 ? '' : 'es'} (${facts.baseFixedByTirion} by Tirion); ${facts.greenFromBaseAlone} PR${facts.greenFromBaseAlone === 1 ? '' : 's'} went green from the base fix alone.`);
  const rejected = `the Gatekeeper rejected ${facts.policyRejected} change${facts.policyRejected === 1 ? '' : 's'} by diff policy.`;
  if (checks.demo) lines.push(`  SonarQube skipped in demo mode; ${rejected}`);
  else lines.push(`  SonarQube sent ${facts.sonarSentBack} fix${facts.sonarSentBack === 1 ? '' : 'es'} back; ${rejected}`);
  const reviews = facts.reviews ?? { approved: 0, rejected: 0, skipped: 0, prs: [] };
  if (reviews.prs.length > 0) {
    lines.push(`  Reviewer (a second Tirion session): ${reviews.approved} approved, ${reviews.rejected} rejected, ${reviews.skipped} skipped.`);
    for (const pr of reviews.prs) lines.push(`  ${pr.id}: ${pr.outcome}`);
  }
  if (facts.stops.length > 0 || facts.resumes.length > 0) {
    lines.push(`  ${facts.stops.length} stop${facts.stops.length === 1 ? '' : 's'} and ${facts.resumes.length} restart${facts.resumes.length === 1 ? '' : 's'} (no finished work repeated):`);
    for (const line of facts.timeline ?? [...facts.stops, ...facts.resumes]) lines.push(`  ${line}`);
  }
  lines.push(`  Tirion spend: ${facts.tirionCostText} · CI minutes waited: ${facts.ciMinutes} · shift length: ${facts.shift.text}`);
  lines.push('');
  return `${lines.join('\n')}`;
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

  const folder = options.folder ?? date;
  const dir = path.join(options.runsDir ?? runsDir(), folder);
  mkdirSync(dir, { recursive: true });
  const mdPath = path.join(dir, 'morning-report.md');
  const htmlPath = path.join(dir, 'morning-report.html');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(mdPath, `${text}\n`, 'utf8');
  await writeFile(htmlPath, renderHtml(text, facts), 'utf8');
  logger('reporter', `wrote runs/${folder}/morning-report.md and morning-report.html (${usedTemplate ? 'template' : 'model'})`);
  return { ...facts, reportText: text, usedTemplate };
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
