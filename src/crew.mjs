// Discord control ("npm run crew"): type a command in one channel, log off, and
// get the morning report in the same channel.
//
//   start [repo ...] [until <time>]  no repos = every repo in targets.json, no time = SHIFT_END
//                                    (<time>: 6, 06:30, 6.30, 18:45, 6am, 6:30 pm; see parseClock)
//   status                           current job, counts, waiting gates, end time
//   stop                             finish the current job, write the report, end the shift
//   until <time>                     move the running shift's end (the next time the clock shows it)
//   report                           "Progress so far" during a shift, else the "Last report" again
//   repos                            each repo in targets.json and what it is doing in this shift
//   help
//
// Every 10 s crew reads the channel with discord_read_messages (Omega's
// connector, see discord.mjs). Only messages from DISCORD_ALLOWED_USER_IDS
// count, never a bot's. Message text is only compared with the words above and
// the repo names in targets.json: it never reaches a prompt, a shell or a path.
//
// Crash safety: state/crew.json holds the last handled message id and the
// shift (its repos, end time, what was posted). A start is saved together with
// its message id in one atomic write, so a restart never runs a message twice.
// A restart resumes an unfinished shift by itself (night.mjs resumes its own
// checkpoint). The report is marked "sending" before it goes out; after a kill
// in between, crew looks in the channel for its report (any greeting) before sending
// again, so it is never posted twice.
//
// Discord runs beside the shift, never in its way: a failed call is logged once,
// retried later with a growing pause, and the shift goes on.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { computeFacts, doneText, greetingFor, isReportOpening, loadLogEvents, loadStateFiles } from './agents/reporter.mjs';
import { DEMO_TARGET, runDemoShift } from './demo.mjs';
import { channelPermissions, createDiscord, PERMISSIONS } from './discord.mjs';
import { loadEnv, registerSecret, settings } from './env.mjs';
import { localDate, log, runsDir } from './log.mjs';
import { readReportLink } from './publish.mjs';
import { handleSignals, nightPath, runNight, shiftEndAfter } from './night.mjs';
import { checkpointPath, queuePath, readJson, readLedger, stateDir, writeJsonAtomic } from './state.mjs';

export const POLL_MS = 10_000;
export const MAX_BACKOFF_MS = 5 * 60_000;
export const DISCORD_LIMIT = 2000;
export const STOP_REASON = 'stop asked in Discord';
export const crewPath = () => path.join(stateDir(), 'crew.json');

const COMMANDS = ['start', 'status', 'stop', 'until', 'report', 'repos', 'help'];
export const MIN_END_MS = 10 * 60_000;
export const MAX_END_MS = 24 * 60 * 60_000;
// Room kept free in the morning report, so "Last report" can repost it with a title.
const LAST_REPORT_ROOM = 100;
export const PROGRESS_TITLE = 'Progress so far';
export const LAST_REPORT_TITLE = 'Last report';
const DIGITS = /^\d{5,25}$/;
const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
const cut = (text, max) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
/** Discord ids are snowflakes: compare them as numbers, not strings. */
const newer = (a, b) => b === null || b === undefined || BigInt(a) > BigInt(b);

export const HELP_TEXT = [
  'Night crew commands:',
  '`start [repo ...] [until <time>]` start a shift (no repos = all of them, no time = SHIFT_END; time like 6:30, 18:45 or 6:30 pm)',
  '`status` what the shift is doing',
  '`stop` finish the current job, write the report, end the shift',
  '`until <time>` move the end of the running shift (earlier or later)',
  '`report` progress so far, or the last report when no shift runs',
  '`repos` each repo and what it is doing in this shift',
  '`help` this list',
].join('\n');

// ---------------------------------------------------------------------------
// Settings and commands

/**
 * The crew settings from the environment, with plain-words problems (crew
 * cannot run) and warnings. Never holds anything derived from the token but
 * the token itself.
 */
export function crewSettings(env = process.env, { demo = false } = {}) {
  const problems = [];
  const warnings = [];
  const token = env.DISCORD_BOT_TOKEN || '';
  const channelId = (env.DISCORD_CHANNEL_ID || '').trim();
  const guildId = (env.DISCORD_GUILD_ID || '').trim();
  if (!token) problems.push('DISCORD_BOT_TOKEN is not set: copy the bot token from the Discord Developer Portal (Bot → Reset Token) into .env.');
  if (!channelId) problems.push('DISCORD_CHANNEL_ID is not set: right-click the channel in Discord → Copy Channel ID (turn on Developer Mode first).');
  else if (!DIGITS.test(channelId)) problems.push('DISCORD_CHANNEL_ID must be the channel\'s number id (right-click the channel → Copy Channel ID), not its name.');
  if (!guildId) problems.push('DISCORD_GUILD_ID is not set: right-click the server icon → Copy Server ID.');
  else if (!DIGITS.test(guildId)) problems.push('DISCORD_GUILD_ID must be the server\'s number id (right-click the server icon → Copy Server ID).');
  const allowed = String(env.DISCORD_ALLOWED_USER_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.some((id) => !DIGITS.test(id))) problems.push('DISCORD_ALLOWED_USER_IDS must be user ids separated by commas (right-click a user → Copy User ID).');
  if (allowed.length === 0) warnings.push('DISCORD_ALLOWED_USER_IDS is empty: nobody can give the crew commands.');
  // --demo runs the local demo job: no GitHub, no SonarQube.
  if (!demo && !env.GITHUB_TOKEN) problems.push('GITHUB_TOKEN is not set: the shift needs it to work on the forks.');
  let shiftEnd = { hour: 6, minute: 30 };
  try {
    shiftEnd = settings(env).shiftEnd;
  } catch (err) {
    problems.push(err.message);
  }
  return { token, channelId, guildId, allowed: new Set(allowed.filter((id) => DIGITS.test(id))), shiftEnd, problems, warnings, demo };
}

/**
 * The one time parser for `start ... until <time>` and `until <time>`: 6, 06,
 * 6:30, 06:30, 6.30, 18:45, 6am, 6 am, 6:30am, 6:30 PM (also a.m./p.m.).
 * Without am/pm it is 24-hour time (6 = 06:00). Resolves {hour, minute} or
 * null for anything else (25:00, 6:75, 13pm, 0am, "morning").
 */
export function parseClock(text) {
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/.exec(String(text ?? '').trim().toLowerCase());
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  if (minute > 59) return null;
  if (m[3]) {
    if (hour < 1 || hour > 12) return null;
    const pm = m[3].startsWith('p');
    hour = (hour % 12) + (pm ? 12 : 0);
  } else if (hour > 23) return null;
  return { hour, minute };
}
const parseTime = parseClock;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** The exact local end date and time, e.g. "Wed 23 Dec, 06:30". */
export function endLabel(ms) {
  const d = new Date(ms);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}, ${hhmm(ms)}`;
}

const TIME_EXAMPLES = '`6`, `06:30`, `6.30`, `18:45`, `6am`, `6:30 pm`';

/**
 * Match a message against the commands. Resolves null (not a command), or
 * {kind: 'help'|'status'|'stop'|'report'|'repos'}, {kind: 'start', repos, until},
 * {kind: 'until', until}, or
 * {kind: 'invalid', reply}. `repoNames` are the names in targets.json; the
 * result only ever holds those names, never the message's own words.
 */
export function parseCommand(text, repoNames) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const command = words[0].toLowerCase();
  if (!COMMANDS.includes(command)) return null;
  if (command === 'until') {
    const time = words.length >= 2 ? parseTime(words.slice(1).join(' ')) : null;
    if (!time) return { kind: 'invalid', reply: `\`until <time>\` moves the end of the running shift. Write the time like ${TIME_EXAMPLES} (without am/pm it is 24-hour time), e.g. \`until 7:00\` or \`until 7am\`. Nothing was changed.` };
    return { kind: 'until', until: time };
  }
  if (command !== 'start') return words.length === 1 ? { kind: command } : { kind: 'invalid', reply: `\`${command}\` takes nothing after it. ${HELP_TEXT}` };

  const rest = words.slice(1);
  let until = null;
  const at = rest.findIndex((w) => w.toLowerCase() === 'until');
  if (at !== -1) {
    // Everything after `until` is the time ("6:30 pm" is two words).
    const time = at < rest.length - 1 ? parseTime(rest.slice(at + 1).join(' ')) : null;
    if (!time) return { kind: 'invalid', reply: `The end time must come last as \`until <time>\`, written like ${TIME_EXAMPLES} (without am/pm it is 24-hour time), e.g. \`start until 6:30\` or \`start leasot until 7am\`. Nothing was started.` };
    until = time;
    rest.splice(at);
  }
  const byLower = new Map(repoNames.map((name) => [name.toLowerCase(), name]));
  const picked = new Set();
  for (const word of rest) {
    const name = byLower.get(word.toLowerCase());
    if (!name) return { kind: 'invalid', reply: `Unknown repo. Valid repos: ${repoNames.join(', ')}. Example: \`start ${repoNames[0] ?? 'repo'} until 06:30\`. Nothing was started.` };
    picked.add(name);
  }
  // targets.json order, each repo once.
  const repos = picked.size === 0 ? [...repoNames] : repoNames.filter((name) => picked.has(name));
  return { kind: 'start', repos, until };
}

// ---------------------------------------------------------------------------
// Messages built from the saved state only

/** One line for a ledger entry that is ready or needs a human, or null. */
export function prLine(entry) {
  const link = entry.prUrl ? ` ${entry.prUrl}` : '';
  if (entry.status === 'passed') return cut(`✅ Ready for review: ${entry.id}${link}`, 400);
  if (entry.status === 'needs-human') return cut(`🙋 Needs a human: ${entry.id}${link}${entry.reason ? ` (${cut(entry.reason, 160)})` : ''}`, 400);
  return null;
}

/** Why a new end time is refused (null when it is fine): at least 10 minutes and at most 24 hours away. */
export function endTimeProblem(nowMs, endMs) {
  const away = endMs - nowMs;
  if (away < MIN_END_MS) return `${endLabel(endMs)} is only ${Math.max(0, Math.round(away / 60_000))} minutes away: the end must be at least 10 minutes from now. Nothing was changed.`;
  if (away > MAX_END_MS) return `${endLabel(endMs)} is more than 24 hours away: a shift can end at most 24 hours from now. Nothing was changed.`;
  return null;
}

/**
 * The end-of-shift report ("Good morning", "Good evening", ...) from computeFacts() (ledger, log, state files),
 * under `limit` characters: ready PRs with links, what needs a human, what
 * failed, then hours, Tirion sessions and cost. A section that does not fit
 * ends with "…and N more". kind 'progress' is the mid-shift "Progress so far":
 * it never starts with a greeting, so it is never taken for the end-of-shift report.
 */
export function renderDiscordReport(facts, { limit = DISCORD_LIMIT - 1, folder = facts.night, reportPath = `runs/${folder}/morning-report.md`, reportUrl = null, kind = 'morning', until = null } = {}) {
  if (kind !== 'progress' && facts.view) return renderStory(facts, { limit, reportPath, reportUrl });
  const shift = facts.shift ?? { text: '0h 00m' };
  const repos = `${facts.repoCount} repo${facts.repoCount === 1 ? '' : 's'}`;
  const progress = kind === 'progress';
  const head = [progress ? `${PROGRESS_TITLE}: shift started ${shift.startTime || '?'}, ends ${until || '?'}, ${repos}.` : `${facts.greeting ?? 'Hello'}. Shift ${shift.startTime || '?'} → ${shift.endTime || '?'}, ${repos}.`];
  // The result first: ready, gave up, PRs to review.
  if (facts.resultLine) head.push(facts.resultLine);
  if (facts.stopped) head.push(`Stopped early at ${facts.stopped.time || '?'}: ${cut(facts.stopped.reason, 160)}`);
  for (const c of facts.endTimeChanges ?? []) head.push(`End time changed from ${c.from} to ${c.to} at ${c.at}.`);
  // Only the checks that really ran.
  head.push(facts.checks?.demo ? 'Checked by: local tests (demo mode); SonarQube skipped in demo mode.' : 'Checked by: CI and the SonarQube quality gate.');
  const cost = facts.tirionCostKnown ? facts.tirionCostText : 'unknown';
  const stats = `Tirion sessions: ${facts.tirionSessions ?? 0} · Tirion cost: ${cost}`;
  const foot = progress ? [`Hours so far: ${shift.text} · ${stats}`] : [`Hours: ${shift.text} · ${stats}`, `Full report: ${reportPath}`];

  // Base repairs first: the upgrades built on them need them merged first.
  const isBase = (r) => /#base(?:@|$)/.test(r.id);
  const readyList = facts.ready ?? [];
  const ready = [...readyList.filter(isBase), ...readyList.filter((r) => !isBase(r))].map((r) => `- ${r.id}${isBase(r) ? ' (base repair, merge first)' : ''}${r.prUrl ? ` ${r.prUrl}` : ''}`);
  const human = [
    ...(facts.needsHuman ?? []).map((r) => `- ${r.id}${r.prUrl ? ` ${r.prUrl}` : ''}${r.reason ? ` (${cut(r.reason, 120)})` : ''}`),
    ...(facts.waiting ?? []).map((r) => `- ${r.id}${r.prUrl ? ` ${r.prUrl}` : ''} (still waiting on SonarQube)`),
  ];
  // Failures grouped by repo and cause (computeFacts), else one per job.
  const failedCount = facts.result?.failed ?? (facts.gaveUp ?? []).length + (facts.otherFailures ?? []).length;
  const failed = facts.whatWentWrong
    ? facts.whatWentWrong.map((line) => `- ${cut(line, 160)}`)
    : [
        ...(facts.gaveUp ?? []).map((g) => `- ${g.id}: gave up${g.reason ? ` (${cut(g.reason, 120)})` : ''}`),
        ...(facts.otherFailures ?? []).map((f) => `- ${f.id}: ${f.status}${f.reason ? ` (${cut(f.reason, 120)})` : ''}`),
      ];
  const sections = [
    [`Ready for review (${ready.length}):`, ready],
    [`Needs a human (${human.length}):`, human],
    [`Failed (${facts.whatWentWrong ? failedCount : failed.length}):`, failed],
  ];

  const size = (lines) => lines.join('\n').length;
  const out = [...head, ''];
  // Room for the remaining headings, the footer and one "…and N more" per section.
  const reserve = (fromSection) => size(['', ...foot]) + sections.slice(fromSection).reduce((n, [title]) => n + title.length + 1 + 24, 0);
  sections.forEach(([title, items], index) => {
    out.push(items.length === 0 ? `${title.replace(/:$/, '')}: none.` : title);
    for (let i = 0; i < items.length; i++) {
      if (size([...out, items[i]]) + reserve(index + 1) + 24 > limit) {
        out.push(`- …and ${items.length - i} more`);
        break;
      }
      out.push(items[i]);
    }
  });
  out.push('', ...foot);
  let text = out.join('\n');
  if (text.length > limit) text = `${text.slice(0, limit - 1)}…`;
  return text;
}

/** The end-of-shift Discord message is short: at most this many characters. */
export const STORY_LIMIT = 1200;

/**
 * The end-of-shift message from facts.view (reporter.mjs), at most 1200
 * characters: greeting and one sentence, the numbers, restarts or an early
 * stop, a coffee-break list of 3 items at most, star, villain, caught, and the
 * link to the full story. No raw error text, commit SHAs or job ids.
 */
function renderStory(facts, { limit, reportPath, reportUrl }) {
  const v = facts.view;
  const max = Math.min(limit, STORY_LIMIT);
  const masked = (item) => (item.prUrl ? ` [PR ${item.prNumber ?? 'link'}](<${item.prUrl}>)` : '');
  const firstPackage = (packages) => {
    const all = String(packages ?? '').split(', ').filter(Boolean);
    return all.length > 1 ? `${all[0]} and ${all.length - 1} more` : (all[0] ?? '');
  };
  const coffee = (item) => `**${item.label}**${item.packages ? ` ${firstPackage(item.packages)}` : ''}: ${doneText(item)}.${masked(item)}`;
  const READY = new Set(['base', 'tirion', 'green']);
  const ready = v.list.filter((l) => READY.has(l.kind));
  const rest = (items) => {
    const n = (kind) => items.filter((l) => l.kind === kind).length;
    const parts = [
      n('base') && `${n('base')} more base repair${n('base') === 1 ? '' : 's'}`,
      n('tirion') && `${n('tirion')} more fixed by Tirion`,
      n('green') && `${n('green')} green with no code change`,
      n('human') && `${n('human')} draft${n('human') === 1 ? '' : 's'} needing a human`,
      n('waiting') && `${n('waiting')} waiting on SonarQube`,
    ].filter(Boolean);
    return `${items.length} more PR${items.length === 1 ? '' : 's'}: ${parts.join(', ')}. All in the full story.`;
  };
  // `room`: how many PRs get their own line before the "N more" line (fewer when the message is too long).
  const listFor = (room) => {
    if (ready.length === 0) return null;
    if (v.list.length <= 3 && room >= 3) return v.list.map((item, i) => `${i + 1}. ${coffee(item)}`);
    const shown = v.list.filter((l) => l.kind === 'base' || l.kind === 'tirion').slice(0, Math.min(2, room));
    return [...shown.map((item, i) => `${i + 1}. ${coffee(item)}`), `${shown.length + 1}. ${rest(v.list.filter((l) => !shown.includes(l)))}`];
  };
  let list;
  if (ready.length === 0) {
    const others = v.list.length;
    list = ['Nothing is ready for review this time.', ...(others > 0 ? [`${others} draft${others === 1 ? '' : 's'} still need${others === 1 ? 's' : ''} a human or SonarQube; see the full story.`] : [])];
  } else if (v.list.length <= 3) {
    list = v.list.map((item, i) => `${i + 1}. ${coffee(item)}`);
  } else {
    // A base repair first, then Tirion's fixes, then one line for the rest.
    const shown = v.list.filter((l) => l.kind === 'base' || l.kind === 'tirion').slice(0, 2);
    list = [...shown.map((item, i) => `${i + 1}. ${coffee(item)}`), `${shown.length + 1}. ${rest(v.list.filter((l) => !shown.includes(l)))}`];
  }
  // The published page (REPORT_SITE) or the markdown file on GitHub, else the local path.
  const link = reportUrl ? `[${/\.html$/.test(reportUrl) ? 'the morning report page' : 'morning-report.md'}](<${reportUrl}>)` : `\`${reportPath}\``;
  // Optional lines, dropped from the end of this list first when the message is too long.
  const optional = [
    v.star ? ['star', `⭐ **Star of the night**: ${v.star}`] : null,
    v.villain ? ['villain', `🦹 **Villain of the night**: ${v.villain}`] : null,
    v.caught ? ['caught', `🕵️ **Caught at ${v.caught.time}**: ${v.caught.text}`] : null,
    ...(facts.endTimeChanges ?? []).map((c) => ['end', `⏰ End time moved from ${c.from} to ${c.to} at ${c.at}.`]),
  ].filter(Boolean);
  const build = (keep) => {
    const pick = (name) => keep.filter(([n]) => n === name).map(([, line]) => line);
    const lines = [v.opening, v.sentence, v.numbers, ...v.notes, ...pick('end')];
    if (facts.checks?.demo) lines.push('🧪 Checked by: local tests (demo mode); SonarQube skipped in demo mode.');
    lines.push('', '☕ **Your coffee-break list**', ...list);
    const highlights = [...pick('star'), ...pick('villain'), ...pick('caught')];
    if (highlights.length > 0) lines.push('', ...highlights);
    lines.push('', `📖 **Read the full story**: ${link}`);
    return lines.join('\n');
  };
  let keep = optional;
  let text = build(keep);
  const dropOrder = ['end', 'caught', 'villain', 'star'];
  for (const name of dropOrder) {
    if (text.length <= max) break;
    keep = keep.filter(([n]) => n !== name);
    text = build(keep);
  }
  // Still too long: fewer PRs on lines of their own (the count line covers them), star back if it fits.
  for (const room of [1, 0]) {
    if (text.length <= max || ready.length === 0) break;
    list = listFor(room);
    text = build(keep);
    const withStar = build([...keep, ...optional.filter(([n]) => n === 'star' && !keep.some(([k]) => k === 'star'))]);
    if (withStar.length <= max) text = withStar;
  }
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The status reply, from night.json, the checkpoint and the ledger. */
export async function statusText(shift, { maxFixes } = {}) {
  if (!shift || shift.status !== 'running') return 'No shift is running. Send `start` to begin one, or `help`.';
  const meta = await readJson(nightPath(), null);
  const same = meta?.shiftId === shift.id;
  const checkpoint = await readJson(checkpointPath(), null);
  const latest = new Map();
  if (same) for (const e of await readLedger()) if (e.night === meta.night && Date.parse(e.at) >= shift.startedAt) latest.set(e.id, e);
  const entries = [...latest.values()];
  const count = (status) => entries.filter((e) => e.status === status).length;
  const waiting = entries.filter((e) => e.status === 'waiting').map((e) => e.id);
  const known = ['passed', 'needs-human', 'waiting', 'gave-up', 'healthy'];
  const lines = [
    `Shift running on ${shift.repos.length} repo${shift.repos.length === 1 ? '' : 's'} (${shift.repos.join(', ')}), ends ${shift.until}.${shift.stopRequested ? ' Stopping after the current job.' : ''}`,
    `Now: ${checkpoint?.jobId ? `working on ${checkpoint.jobId}` : 'between jobs'}.`,
    `Done: ${count('passed')} ready, ${count('needs-human')} need a human, ${waiting.length} waiting on a gate, ${count('gave-up')} gave up, ${entries.filter((e) => !known.includes(e.status)).length} failed, ${count('healthy')} healthy bases.`,
    `Waiting gates: ${waiting.length === 0 ? 'none' : cut(waiting.join(', '), 600)}.`,
  ];
  if (same) lines.push(`Tirion runs used: ${meta.fixesUsed ?? 0}${maxFixes !== undefined ? ` of ${maxFixes}` : ''}.`);
  return lines.join('\n');
}

// Base check results whose upgrades go on (night.mjs: green, or no CI at all).
const BASE_GOES_ON = new Set(['healthy', 'passed', 'needs-human', 'no-ci']);
const repoOfId = (id) => String(id).slice(0, String(id).indexOf('#'));

/**
 * The repos reply: every name in targets.json, and during a shift what each is
 * doing, from the checkpoint, the ledger and the queue: base check, working,
 * waiting, done, skipped, or not in this shift.
 */
export async function reposText(shift, repoNames) {
  if (!shift || shift.status !== 'running') return `Repos in targets.json: ${repoNames.join(', ')}. No shift is running.`;
  const meta = await readJson(nightPath(), null);
  const same = meta?.shiftId === shift.id;
  const checkpoint = await readJson(checkpointPath(), null);
  const ledger = await readLedger();
  const doneIds = new Set(ledger.map((e) => e.id));
  const latest = new Map();
  for (const e of ledger) latest.set(e.id, e);
  const queue = await readJson(queuePath(), []);
  const lines = repoNames.map((name) => {
    if (!shift.repos.includes(name)) return `- ${name}: not in this shift`;
    if (same && checkpoint?.jobId && repoOfId(checkpoint.jobId) === name) {
      return /#base@/.test(checkpoint.jobId) ? `- ${name}: base check` : `- ${name}: working on ${checkpoint.jobId}`;
    }
    const base = same ? latest.get(`${name}#base@${meta.night}`) : null;
    if (!base) return `- ${name}: waiting`;
    if (!BASE_GOES_ON.has(base.status)) return `- ${name}: skipped (base CI ${base.status})`;
    const left = (Array.isArray(queue) ? queue : []).filter((j) => j.repo === name && !doneIds.has(j.id)).length;
    if (!meta.scouted || left > 0) return `- ${name}: waiting${left > 0 ? ` (${left} queued)` : ''}`;
    const mine = [...latest.values()].filter((e) => repoOfId(e.id) === name && !/#base@/.test(e.id) && e.night === meta.night && Date.parse(e.at) >= shift.startedAt);
    const count = (status) => mine.filter((e) => e.status === status).length;
    const bits = [
      [count('passed'), 'ready'],
      [count('needs-human'), 'need a human'],
      [count('waiting'), 'waiting on a gate'],
      [mine.length - count('passed') - count('needs-human') - count('waiting'), 'failed'],
    ].filter(([n]) => n > 0);
    return `- ${name}: done (${bits.length === 0 ? 'no red PRs' : bits.map(([n, what]) => `${n} ${what}`).join(', ')})`;
  });
  return cut(`Repos in this shift (ends ${shift.until}):`, 200) + '\n' + lines.join('\n');
}

/** The facts of a crew shift (finished, or up to `at` while it runs), computed from the saved state only. */
export async function shiftFacts(shift, { demo = false, at = null } = {}) {
  const meta = await readJson(nightPath(), null);
  if (!meta || meta.shiftId !== shift.id) return null;
  const endedAt = at ?? meta.endedAt ?? meta.shiftEndAt;
  const date = localDate(new Date(endedAt));
  const [ledger, logEvents, states, queue] = await Promise.all([readLedger(), loadLogEvents(meta.night, date), loadStateFiles(), readJson(queuePath(), [])]);
  return computeFacts({ night: meta.night, date, ledger, logEvents, states, queue: Array.isArray(queue) ? queue : [], repoNames: meta.repos ?? shift.repos, endedAt, stopped: meta.stopped ?? null, demo, startedAt: meta.startedAt ?? null });
}

// ---------------------------------------------------------------------------
// The Discord setup check (crew's start and `npm run check`): read-only.

const describeFailure = (res) => (res.status ? `answered HTTP ${res.status}` : res.kind === 'unavailable' ? 'is not reachable' : `failed (${res.kind})`);

/**
 * Read the channel and list the server's channels. Resolves {ok, pending,
 * problems, warnings, channelName, unreachable}: `pending` (with `unreachable`,
 * the failed call) when Discord is down or rate limited, which is not a setup
 * problem. Nothing in the result is derived from the token.
 */
export async function checkDiscordSetup(discord, config) {
  const problems = [];
  const warnings = [];
  const res = await discord.read({ limit: 25 });
  if (!res.ok) {
    if (res.kind === 'unauthorized') problems.push('Discord rejected the bot token (DISCORD_BOT_TOKEN): copy a fresh one from the Developer Portal (Bot → Reset Token).');
    else if (res.kind === 'forbidden') problems.push(`The bot has no access to channel ${config.channelId}: invite it to the server and allow View Channel, Read Message History and Send Messages there.`);
    else if (res.kind === 'not_found') problems.push(`Channel ${config.channelId} does not exist or the bot cannot see it: check DISCORD_CHANNEL_ID.`);
    else {
      warnings.push(`Discord ${describeFailure(res)}: crew keeps trying every few seconds, and a shift runs anyway.`);
      return { ok: true, pending: true, problems, warnings, unreachable: res };
    }
    return { ok: false, problems, warnings };
  }
  const human = (res.content?.messages ?? []).filter((m) => !m.author?.bot);
  if (human.length > 0 && human.every((m) => m.content === '' && (m.attachments ?? []).length === 0)) {
    problems.push('Messages arrive with empty text: turn on Message Content Intent (Developer Portal → your app → Bot → Privileged Gateway Intents).');
    return { ok: false, problems, warnings };
  }
  const list = await discord.listChannels(config.guildId);
  if (!list.ok) {
    if (list.kind === 'unauthorized') problems.push('Discord rejected the bot token (DISCORD_BOT_TOKEN).');
    else if (list.kind === 'forbidden' || list.kind === 'not_found') problems.push(`The bot cannot see server ${config.guildId}: check DISCORD_GUILD_ID and that the bot was invited there.`);
    else warnings.push(`Discord ${describeFailure(list)} when listing the channels.`);
    if (problems.length > 0) return { ok: false, problems, warnings };
  }
  const channels = list.ok ? (list.content?.channels ?? []) : [];
  const channel = channels.find((c) => c.id === config.channelId);
  if (list.ok && !channel && !list.content?.truncated) {
    problems.push(`Channel ${config.channelId} is not in server ${config.guildId}: check DISCORD_CHANNEL_ID and DISCORD_GUILD_ID.`);
    return { ok: false, problems, warnings };
  }
  const channelName = channel?.name ?? config.channelId;
  // Read-only: nothing is posted to find out whether posting works.
  const send = await checkSendPermission(discord, config, channelName);
  if (send.problem) {
    problems.push(send.problem);
    return { ok: false, problems, warnings };
  }
  if (send.warning) warnings.push(send.warning);
  return { ok: true, pending: false, problems, warnings, channelName };
}

/** The plain-words fix for a bot that may not post in the channel. */
export const sendPermissionHelp = (channelName) =>
  `the bot's role needs the Send Messages permission in #${channelName} (Server Settings → Roles → the bot's role → Send Messages, and nothing denying it under the channel's Edit Channel → Permissions)`;

/**
 * Can the bot post in the channel? Computed from its roles and the channel's
 * overwrites (read-only, nothing is posted). Resolves {ok}, {problem} when
 * Send Messages is missing, or {warning} when the check itself could not run.
 */
export async function checkSendPermission(discord, config, channelName = config.channelId) {
  const couldNot = (res) => ({ ok: true, warning: `Could not check whether the bot may post in #${channelName} (Discord ${res.status ? `answered HTTP ${res.status}` : res.kind}); crew finds out at its first post.` });
  const me = await discord.botUser();
  if (!me.ok || !me.content?.id) return couldNot(me);
  const channel = await discord.getChannel(config.channelId);
  if (!channel.ok) return couldNot(channel);
  const member = await discord.getMember(config.guildId, me.content.id);
  if (!member.ok) return couldNot(member);
  const roles = await discord.listRoles(config.guildId);
  if (!roles.ok) return couldNot(roles);
  const perms = channelPermissions({
    guildId: channel.content.guildId || config.guildId,
    userId: me.content.id,
    memberRoles: member.content.roles ?? [],
    roles: roles.content.roles ?? [],
    overwrites: channel.content.permissionOverwrites ?? [],
  });
  const has = (bit) => (perms & bit) === bit;
  if (!has(PERMISSIONS.VIEW_CHANNEL) || !has(PERMISSIONS.SEND_MESSAGES)) {
    return { ok: false, problem: `The bot cannot post in #${channelName}: ${sendPermissionHelp(channelName)}. Nothing was posted to check this.` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// The crew

/** The real shift: night.mjs with the chosen repos and end time. */
function defaultRunShift({ targets, shiftEndAt, shiftId, shouldStop, sleep, endTime, control, startedAt }) {
  return runNight({ targets, shiftEndAt, shiftId, shouldStop, sleep, endTime, control, startedAt });
}

/**
 * options: config (crewSettings()), targets, fetch (for Discord), discord
 * (instead of fetch), runShift, now, logger, maxFixes.
 * Returns {setup, tick, run, shiftDone, state}.
 */
export function createCrew(options) {
  const config = options.config;
  const targets = options.targets;
  const repoNames = targets.map((t) => t.name);
  const now = options.now ?? Date.now;
  const logger = options.logger ?? log;
  const runShift = options.runShift ?? defaultRunShift;
  const discord = options.discord ?? createDiscord({ token: config.token, channelId: config.channelId, fetch: options.fetch });

  let state = { lastMessageId: null, initialized: false, shift: null };
  let shiftPromise = null;
  let running = false;
  // What the running night handed back: syncEnd() copies crew's end time into night.json.
  let control = {};
  const replies = [];
  const wakers = new Set();
  // Reading and posting fail apart (a bot can read a channel it may not post in):
  // each has its own growing pause and logs its outage once.
  const reading = { what: 'reading', failures: 0, retryAt: 0, outage: false, logged: false };
  const posting = { what: 'posting', failures: 0, retryAt: 0, outage: false, logged: false };
  let channelName = config.channelId;
  let intentWarned = false;
  let listening = false;
  const strangers = new Set();

  const save = () => writeJsonAtomic(crewPath(), state);
  const setShift = async (fields) => {
    state = { ...state, shift: { ...state.shift, ...fields } };
    await save();
  };

  /** A sleep for the night loop that a stop wakes at once. */
  const sleep = (ms) =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      wakers.add(done);
    });

  // --- Discord health: one log line per outage, then a growing pause ---------
  const describe = (res) => (res.status ? `answered HTTP ${res.status}` : res.kind === 'unavailable' ? 'is not reachable' : `failed (${res.kind})`);
  function failed(res, what, health = reading) {
    health.failures += 1;
    const wait = Math.min(POLL_MS * 2 ** health.failures, MAX_BACKOFF_MS);
    health.retryAt = now() + wait;
    const again = `trying again in ${Math.round(wait / 1000)} s`;
    if (!health.outage) {
      // Discord unreachable for both: the reading line already said so.
      const sameOutage = health === posting && !res.status && reading.outage;
      if (health === posting && res.status === 403) {
        logger('crew', `Discord refused a post (HTTP 403) while ${what}: ${sendPermissionHelp(channelName)}. Commands are still read and the shift goes on; ${again}`);
        health.logged = true;
      } else if (!sameOutage) {
        const goesOn = health === posting ? 'commands are still read and the shift goes on' : 'the shift goes on';
        logger('crew', `Discord ${describe(res)} while ${what}: ${goesOn}, ${again}`);
        health.logged = true;
      }
    }
    health.outage = true;
    return false;
  }
  function reachable(health = reading) {
    if (health.outage && health.logged) logger('crew', health === posting ? 'Discord accepts posts again' : 'Discord is reachable again');
    Object.assign(health, { outage: false, logged: false, failures: 0, retryAt: 0 });
    return true;
  }
  async function send(text, what) {
    const res = await discord.send(text);
    if (res.ok) return reachable(posting);
    if (res.kind === 'refused') {
      logger('crew', `Omega refused a Discord post (${res.error})`);
      return false;
    }
    return failed(res, what, posting);
  }

  // --- The shift ----------------------------------------------------------------
  /** A log line that can never throw (a full disk must not turn into a rejection). */
  const safeLog = (message) => {
    try {
      logger('crew', message);
    } catch {
      // nothing left to tell
    }
  };

  /**
   * Run the shift beside the poll loop. The returned promise never rejects:
   * a failing shift or a failing state save is logged and crew keeps listening.
   * Callers do not await it (shiftDone() does, for tests and main()).
   */
  function launch(shift) {
    const chosen = targets.filter((t) => shift.repos.includes(t.name));
    running = true;
    control = {};
    shiftPromise = (async () => {
      try {
        await runShift({
          targets: chosen,
          shiftEndAt: shift.shiftEndAt,
          shiftId: shift.id,
          startedAt: shift.startedAt,
          shouldStop: () => (state.shift?.id === shift.id && state.shift.stopRequested ? STOP_REASON : null),
          // crew.json holds the end time; the night follows it, also after a kill.
          endTime: () => (state.shift?.id === shift.id ? { shiftEndAt: state.shift.shiftEndAt, until: state.shift.until, endChanges: state.shift.endChanges ?? [] } : null),
          control,
          sleep,
        });
      } catch (err) {
        safeLog(`the shift failed: ${err?.message ?? err}`);
      }
      try {
        // setShift updates the state in memory before it saves, so the report still goes out.
        if (state.shift?.id === shift.id) await setShift({ status: 'ended', endedAt: now() });
        safeLog(`shift ${shift.id} ended, the report goes to Discord next`);
      } catch (err) {
        safeLog(`shift ${shift.id} ended, but saving crew.json failed (${err?.message ?? err}); crew keeps listening and saves again at the next change`);
      } finally {
        running = false;
        control = {};
      }
    })();
    return shiftPromise;
  }

  /** Resume an unfinished shift after a restart: only if night.json says it has not ended. */
  async function resume() {
    const shift = state.shift;
    if (!shift || shift.status !== 'running') return;
    const meta = await readJson(nightPath(), null);
    if (meta?.shiftId === shift.id && meta.endedAt) {
      await setShift({ status: 'ended', endedAt: meta.endedAt });
      logger('crew', `shift ${shift.id} had already ended before the restart, posting what is left`);
      return;
    }
    // A kill between the two writes of an `until`: crew.json wins.
    if (meta?.shiftId === shift.id && meta.shiftEndAt !== shift.shiftEndAt) await writeNightEnd(shift);
    logger('crew', `picking up the unfinished shift ${shift.id} (${shift.repos.join(', ')}, ends ${shift.until})`);
    // Not awaited on purpose: the shift runs beside the poll loop; launch() never rejects.
    void launch(shift);
  }

  /** night.json gets crew's end time (no running night to do it, or a resume). */
  async function writeNightEnd(shift) {
    const meta = await readJson(nightPath(), null);
    if (!meta || meta.shiftId !== shift.id || meta.endedAt) return;
    const endChanges = shift.endChanges ?? [];
    await writeJsonAtomic(nightPath(), { ...meta, shiftEndAt: shift.shiftEndAt, until: shift.until, endChanges, endChanged: endChanges.length > 0 });
  }

  async function otherNightRunning() {
    const meta = await readJson(nightPath(), null);
    if (!meta || meta.shiftId || meta.endedAt) return null;
    return now() < meta.shiftEndAt ? meta : null;
  }

  // --- Commands -------------------------------------------------------------
  async function handle(message) {
    const author = message.author ?? {};
    // Saved first: a message is never handled twice, whatever happens next.
    const advance = () => ({ ...state, lastMessageId: message.id });
    if (author.bot) {
      state = advance();
      return save();
    }
    if (!config.allowed.has(String(author.id))) {
      if (!strangers.has(author.id)) logger('crew', `ignored a message from user ${author.id}: not in DISCORD_ALLOWED_USER_IDS`);
      strangers.add(author.id);
      state = advance();
      return save();
    }
    if (message.content === '' && (message.attachments ?? []).length === 0) {
      if (!intentWarned) {
        logger('crew', 'a message arrived with empty text: turn on Message Content Intent (Developer Portal → Bot → Privileged Gateway Intents)');
        replies.push('I received a message with no text. Turn on **Message Content Intent** for the bot (Developer Portal → Bot → Privileged Gateway Intents), then send the command again.');
      }
      intentWarned = true;
      state = advance();
      return save();
    }
    const command = parseCommand(message.content, repoNames);
    if (!command) {
      state = advance();
      return save();
    }
    logger('crew', `${command.kind} from user ${author.id}`);
    if (command.kind === 'invalid') {
      replies.push(command.reply);
      state = advance();
      return save();
    }
    if (command.kind === 'help') {
      replies.push(HELP_TEXT);
      state = advance();
      return save();
    }
    if (command.kind === 'status') {
      state = advance();
      await save();
      replies.push(await statusText(state.shift, { maxFixes: options.maxFixes }));
      return undefined;
    }
    if (command.kind === 'until') {
      state = advance();
      const shift = state.shift;
      if (!shift || shift.status !== 'running') {
        replies.push('No shift is running. `start until <time>` (e.g. `start until 6:30`) sets the end time of a new shift.');
        return save();
      }
      const at = now();
      const newEnd = shiftEndAfter(at, command.until);
      const problem = endTimeProblem(at, newEnd);
      if (problem) {
        replies.push(problem);
        return save();
      }
      const from = shift.until;
      const to = hhmm(newEnd);
      const earlier = newEnd < shift.shiftEndAt;
      const change = { from, to, at: hhmm(at) };
      // crew.json first, with the message id: after a kill it wins over night.json.
      state = { ...state, shift: { ...shift, shiftEndAt: newEnd, until: to, endChanges: [...(shift.endChanges ?? []), change] } };
      await save();
      if (control.syncEnd) await control.syncEnd();
      else await writeNightEnd(state.shift);
      logger('crew', `end time changed from ${from} to ${to} at ${change.at} (user ${author.id})`);
      // A sleeping night loop wakes and sleeps again until the new end.
      for (const wake of [...wakers]) wake();
      replies.push(
        `End time changed from ${from} to ${to}: ends ${endLabel(newEnd)}. ${earlier ? 'The current job finishes first, then the full report follows here.' : `The full report now comes here when the shift ends (${endLabel(newEnd)}).`}`,
      );
      return undefined;
    }
    if (command.kind === 'report') {
      state = advance();
      await save();
      replies.push(await reportReply());
      return undefined;
    }
    if (command.kind === 'repos') {
      state = advance();
      await save();
      const text = await reposText(state.shift, repoNames);
      replies.push(text.length <= DISCORD_LIMIT ? text : `${text.slice(0, DISCORD_LIMIT - 1)}…`);
      return undefined;
    }
    if (command.kind === 'stop') {
      const shift = state.shift;
      if (!shift || shift.status !== 'running') {
        replies.push('No shift is running. `start` begins one.');
        state = advance();
        return save();
      }
      state = { ...advance(), shift: { ...shift, stopRequested: true } };
      await save();
      for (const wake of [...wakers]) wake();
      replies.push(shift.stopRequested ? 'Already stopping.' : 'Stopping: the current job finishes, then the report follows here.');
      return undefined;
    }
    // start
    if (state.shift?.status === 'running' || running) {
      replies.push(`A shift is already running (ends ${state.shift?.until ?? '?'}). Send \`stop\` first, or \`status\`.`);
      state = advance();
      return save();
    }
    if (state.shift?.status === 'ended' && state.shift.posted?.report !== 'sent') {
      replies.push('The last shift\'s report is still on its way here. Try `start` again in a minute.');
      state = advance();
      return save();
    }
    const other = await otherNightRunning();
    if (other) {
      replies.push(`An \`npm run night\` shift is running until ${hhmm(other.shiftEndAt)}. Nothing was started.`);
      state = advance();
      return save();
    }
    const startedAt = now();
    const shiftEndAt = shiftEndAfter(startedAt, command.until ?? config.shiftEnd);
    const shift = {
      id: `crew-${message.id}`,
      repos: command.repos,
      until: hhmm(shiftEndAt),
      shiftEndAt,
      startedAt,
      startMessageId: message.id,
      startedBy: String(author.id),
      status: 'running',
      stopRequested: false,
      posted: { started: false, prs: {}, report: 'pending' },
    };
    // The start and its message id in one atomic write.
    state = { ...advance(), shift };
    await save();
    logger('crew', `shift ${shift.id} starting: ${shift.repos.join(', ')}, ends ${shift.until}`);
    // Not awaited on purpose: the shift runs beside the poll loop; launch() never rejects.
    void launch(shift);
    return undefined;
  }

  /**
   * `report`: during a shift "Progress so far" from the saved state; else the
   * last morning report again, titled "Last report". Neither starts with
   * a greeting, so neither is taken for the end-of-shift report.
   */
  async function reportReply() {
    const shift = state.shift;
    if (shift?.status === 'running') {
      const facts = await shiftFacts(shift, { demo: config.demo === true, at: now() });
      if (!facts) return `${PROGRESS_TITLE}: the shift has only just started; nothing is saved yet.`;
      return renderDiscordReport(facts, { kind: 'progress', until: shift.until });
    }
    if (shift?.status === 'ended' && shift.posted?.report !== 'sent') return `${LAST_REPORT_TITLE}: the report of the shift that just ended is on its way here.`;
    const last = state.lastReport;
    if (!last?.text) return 'There is no finished report yet. `start` begins a shift.';
    const text = `${LAST_REPORT_TITLE} (posted ${last.date ? `${last.date} ` : ''}${hhmm(last.at)}):\n${last.text}`;
    return text.length <= DISCORD_LIMIT ? text : `${text.slice(0, DISCORD_LIMIT - 1)}…`;
  }

  async function readCommands() {
    const res = await discord.read({ limit: 25 });
    if (!res.ok) return failed(res, 'reading the channel');
    reachable();
    const messages = (res.content?.messages ?? []).filter((m) => DIGITS.test(String(m.id)));
    if (!state.initialized) {
      // The very first start: older messages are history, not commands.
      const newest = messages.reduce((max, m) => (newer(m.id, max) ? m.id : max), null);
      state = { ...state, initialized: true, lastMessageId: newest };
      await save();
      logger('crew', 'first start: older messages in the channel are ignored');
      return true;
    }
    const fresh = messages.filter((m) => newer(m.id, state.lastMessageId)).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    for (const message of fresh) await handle(message);
    return true;
  }

  // --- Posts ----------------------------------------------------------------
  async function flushReplies() {
    while (replies.length > 0) {
      if (!(await send(replies[0], 'replying'))) return false;
      replies.shift();
    }
    return true;
  }

  async function postShiftNews() {
    const shift = state.shift;
    if (!shift) return true;
    if (!shift.posted.started) {
      const text = `🌙 Shift started on ${shift.repos.length} repo${shift.repos.length === 1 ? '' : 's'} (${shift.repos.join(', ')}), ends ${endLabel(shift.shiftEndAt)}. I will post each PR that is ready or needs a human, and the full report when the shift ends (${endLabel(shift.shiftEndAt)}).`;
      if (!(await send(cut(text, DISCORD_LIMIT), 'posting the shift start'))) return false;
      await setShift({ posted: { ...state.shift.posted, started: true } });
    }
    const meta = await readJson(nightPath(), null);
    if (meta?.shiftId === shift.id) {
      const latest = new Map();
      for (const e of await readLedger()) if (e.night === meta.night && Date.parse(e.at) >= shift.startedAt) latest.set(e.id, e);
      for (const entry of latest.values()) {
        const line = prLine(entry);
        if (!line || state.shift.posted.prs[entry.id] === entry.status) continue;
        if (!(await send(line, 'posting a PR'))) return false;
        await setShift({ posted: { ...state.shift.posted, prs: { ...state.shift.posted.prs, [entry.id]: entry.status } } });
      }
    }
    if (state.shift.status !== 'ended' || state.shift.posted.report === 'sent') return true;
    return postReport();
  }

  async function postReport() {
    const shift = state.shift;
    const markReport = (report) => setShift({ posted: { ...state.shift.posted, report } });
    const facts = await shiftFacts(shift, { demo: config.demo === true });
    const reportPath = facts ? path.relative(process.cwd(), path.join(runsDir(), facts.night, 'morning-report.md')).replaceAll('\\', '/') : '';
    // A little room is left so `report` can repost it under a "Last report" title.
    // The published report (REPORT_REPO), else the local path.
    const reportUrl = facts ? await readReportLink(facts.night) : null;
    const text = facts ? renderDiscordReport(facts, { reportPath, reportUrl, limit: DISCORD_LIMIT - 1 - LAST_REPORT_ROOM }) : `${greetingFor(shift.endedAt ?? now())}. The shift ${shift.id} ended, but its saved state could not be read: see runs/.`;
    // "sent" and the text for `report`, in one write.
    const markSent = async () => {
      state = { ...state, shift: { ...state.shift, posted: { ...state.shift.posted, report: 'sent' } }, lastReport: { shiftId: shift.id, text, at: now(), date: localDate(new Date(now())) } };
      await save();
    };
    if (shift.posted.report === 'sending') {
      // A kill or a lost answer while it went out: is it in the channel already?
      // Only a post opening with a report greeting counts (any of them, also the old "Good morning";
      // never "Progress so far" or "Last report").
      const res = await discord.read({ limit: 50 });
      if (!res.ok) return failed(res, 'checking for the report');
      const there = (res.content?.messages ?? []).some((m) => m.author?.bot && isReportOpening(m.content) && newer(m.id, shift.startMessageId));
      if (there) {
        await markSent();
        logger('crew', 'the morning report was already in Discord, not sending it again');
        return true;
      }
    }
    await markReport('sending');
    const res = await discord.send(text);
    if (res.ok) {
      reachable(posting);
      await markSent();
      logger('crew', `posted the morning report to Discord (${text.length} characters)`);
      return true;
    }
    // An HTTP answer means it was not posted; no answer (timeout, network) may mean it was.
    if (res.status || res.kind === 'refused') await markReport('pending');
    if (res.kind === 'refused') {
      logger('crew', `Omega refused the report post (${res.error})`);
      return false;
    }
    return failed(res, 'posting the report', posting);
  }

  return {
    get state() {
      return state;
    },
    /** Resolves once the running shift (if any) has finished. */
    shiftDone: () => shiftPromise ?? Promise.resolve(),

    /**
     * Load the saved state, resume an unfinished shift, and check the Discord
     * setup. Resolves {ok, problems, warnings, channelName}. A Discord that is
     * down is a warning (it is checked again later); a rejected token, a
     * channel without access or empty message text are problems.
     */
    async setup() {
      state = { ...state, ...(await readJson(crewPath(), {})) };
      for (const warning of config.warnings) logger('crew', warning);
      if (config.problems.length > 0) return { ok: false, problems: config.problems, warnings: config.warnings };
      await resume();
      return this.checkDiscord();
    },

    async checkDiscord() {
      const result = await checkDiscordSetup(discord, config);
      if (result.unreachable) failed(result.unreachable, 'checking the setup');
      if (!result.ok || result.pending) return result;
      channelName = result.channelName;
      if (!listening) logger('crew', `crew is listening in #${channelName}`);
      listening = true;
      reachable();
      return result;
    },

    /**
     * One poll: commands first, then replies, then the shift's posts. Reading and
     * posting pause apart, so commands are still read while posts are refused.
     * Resolves true when both went through. Never throws for Discord.
     */
    async tick() {
      if (!listening) {
        if (now() < reading.retryAt) return false;
        const check = await this.checkDiscord();
        if (!check.ok || check.pending) return false;
      }
      const read = now() >= reading.retryAt ? await readCommands() : false;
      if (now() < posting.retryAt) return false;
      const posted = (await flushReplies()) && (await postShiftNews());
      return read && posted;
    },

    /**
     * Poll every POLL_MS until `signal` aborts (without a signal: until the
     * process ends, as before). A tick that fails is logged and the loop goes on.
     * An abort also ends the wait between polls at once. The running shift is
     * not awaited here.
     */
    async run({ pollMs = POLL_MS, signal = undefined } = {}) {
      while (!signal?.aborted) {
        try {
          await this.tick();
        } catch (err) {
          safeLog(`poll failed: ${err?.message ?? err}`);
        }
        if (signal?.aborted) break;
        await waitOrAbort(pollMs, signal);
      }
    },
  };
}

/** Wait `ms`, or less when `signal` aborts first. Never rejects. */
export function waitOrAbort(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** --demo: the demo crew keeps everything in its own folder under state-demo/. */
export function applyDemoEnv(env = process.env) {
  env.NIGHT_SHIFT_STATE_DIR ??= path.join('state-demo', 'crew');
  env.NIGHT_SHIFT_RUNS_DIR ??= path.join('state-demo', 'crew', 'runs');
  return env;
}

async function main(argv = process.argv.slice(2)) {
  const demo = argv.includes('--demo');
  if (demo) applyDemoEnv();
  loadEnv();
  const config = crewSettings(process.env, { demo });
  // The token stays in crew's memory only: no child process (git, npm, Tirion) inherits it,
  // and the log redacts it wherever it might appear.
  registerSecret(config.token);
  delete process.env.DISCORD_BOT_TOKEN;
  const targets = demo ? [DEMO_TARGET] : JSON.parse(await readFile(path.resolve('targets.json'), 'utf8'));
  handleSignals();
  const crew = createCrew({ config, targets, maxFixes: settings().maxFixes, ...(demo ? { runShift: runDemoShift } : {}) });
  if (demo) log('crew', 'demo mode: `start` runs the local demo job (no GitHub, no SonarQube), state in state-demo/crew');
  const check = await crew.setup();
  if (!check.ok) {
    for (const problem of check.problems) log('crew', `setup: ${problem}`);
    log('crew', 'crew is not listening: fix the setup above and start it again');
    process.exitCode = 1;
    // A resumed shift keeps running; only the Discord side is missing.
    await crew.shiftDone();
    return;
  }
  for (const warning of check.warnings) log('crew', warning);
  await crew.run();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.exitCode = 1;
    try {
      log('crew', `crew failed: ${err?.message ?? err}`);
    } catch {
      console.error(`crew failed: ${err?.message ?? err}`);
    }
  });
}
