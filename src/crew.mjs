// Discord control ("npm run crew"): type a command in one channel, log off, and
// get the morning report in the same channel.
//
//   start [repo ...] [until HH:MM]   no repos = every repo in targets.json, no time = SHIFT_END
//   status                           current job, counts, waiting gates, end time
//   stop                             finish the current job, write the report, end the shift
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
// in between, crew looks in the channel for its "Good morning" before sending
// again, so it is never posted twice.
//
// Discord runs beside the shift, never in its way: a failed call is logged once,
// retried later with a growing pause, and the shift goes on.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { computeFacts, loadLogEvents, loadStateFiles } from './agents/reporter.mjs';
import { createDiscord } from './discord.mjs';
import { loadEnv, registerSecret, settings } from './env.mjs';
import { localDate, log } from './log.mjs';
import { handleSignals, nightPath, runNight, shiftEndAfter } from './night.mjs';
import { checkpointPath, readJson, readLedger, stateDir, writeJsonAtomic } from './state.mjs';

export const POLL_MS = 10_000;
export const MAX_BACKOFF_MS = 5 * 60_000;
export const DISCORD_LIMIT = 2000;
export const STOP_REASON = 'stop asked in Discord';
export const crewPath = () => path.join(stateDir(), 'crew.json');

const COMMANDS = ['start', 'status', 'stop', 'help'];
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
  '`start [repo ...] [until HH:MM]` start a shift (no repos = all of them, no time = SHIFT_END)',
  '`status` what the shift is doing',
  '`stop` finish the current job, write the report, end the shift',
  '`help` this list',
].join('\n');

// ---------------------------------------------------------------------------
// Settings and commands

/**
 * The crew settings from the environment, with plain-words problems (crew
 * cannot run) and warnings. Never holds anything derived from the token but
 * the token itself.
 */
export function crewSettings(env = process.env) {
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
  if (!env.GITHUB_TOKEN) problems.push('GITHUB_TOKEN is not set: the shift needs it to work on the forks.');
  let shiftEnd = { hour: 6, minute: 30 };
  try {
    shiftEnd = settings(env).shiftEnd;
  } catch (err) {
    problems.push(err.message);
  }
  return { token, channelId, guildId, allowed: new Set(allowed.filter((id) => DIGITS.test(id))), shiftEnd, problems, warnings };
}

const parseTime = (text) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
};

/**
 * Match a message against the commands. Resolves null (not a command), or
 * {kind: 'help'|'status'|'stop'}, {kind: 'start', repos, until}, or
 * {kind: 'invalid', reply}. `repoNames` are the names in targets.json; the
 * result only ever holds those names, never the message's own words.
 */
export function parseCommand(text, repoNames) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const command = words[0].toLowerCase();
  if (!COMMANDS.includes(command)) return null;
  if (command !== 'start') return words.length === 1 ? { kind: command } : { kind: 'invalid', reply: `\`${command}\` takes nothing after it. ${HELP_TEXT}` };

  const rest = words.slice(1);
  let until = null;
  const at = rest.findIndex((w) => w.toLowerCase() === 'until');
  if (at !== -1) {
    const time = at === rest.length - 2 ? parseTime(rest[at + 1]) : null;
    if (!time) return { kind: 'invalid', reply: 'The end time must come last as `until HH:MM` (24-hour, 00:00 to 23:59), e.g. `start until 06:30`. Nothing was started.' };
    until = time;
    rest.splice(at, 2);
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

/**
 * The "Good morning" report from computeFacts() (ledger, log, state files),
 * under `limit` characters: ready PRs with links, what needs a human, what
 * failed, then hours, Tirion sessions and cost. A section that does not fit
 * ends with "…and N more".
 */
export function renderDiscordReport(facts, { limit = DISCORD_LIMIT - 1, folder = facts.night } = {}) {
  const shift = facts.shift ?? { text: '0h 00m' };
  const head = [`Good morning. Night shift ${shift.startTime || '?'} → ${shift.endTime || '?'}, ${facts.repoCount} repo${facts.repoCount === 1 ? '' : 's'}.`];
  if (facts.stopped) head.push(`Stopped early at ${facts.stopped.time || '?'}: ${cut(facts.stopped.reason, 160)}`);
  const cost = facts.tirionCostKnown ? facts.tirionCostText : 'unknown';
  const foot = [`Hours: ${shift.text} · Tirion sessions: ${facts.tirionSessions ?? 0} · Tirion cost: ${cost}`, `Full report: runs/${folder}/morning-report.md`];

  const ready = (facts.ready ?? []).map((r) => `- ${r.id}${r.prUrl ? ` ${r.prUrl}` : ''}`);
  const human = [
    ...(facts.needsHuman ?? []).map((r) => `- ${r.id}${r.prUrl ? ` ${r.prUrl}` : ''}${r.reason ? ` (${cut(r.reason, 120)})` : ''}`),
    ...(facts.waiting ?? []).map((r) => `- ${r.id}${r.prUrl ? ` ${r.prUrl}` : ''} (still waiting on SonarQube)`),
  ];
  const failed = [
    ...(facts.gaveUp ?? []).map((g) => `- ${g.id}: gave up${g.reason ? ` (${cut(g.reason, 120)})` : ''}`),
    ...(facts.otherFailures ?? []).map((f) => `- ${f.id}: ${f.status}${f.reason ? ` (${cut(f.reason, 120)})` : ''}`),
  ];
  const sections = [
    [`Ready for review (${ready.length}):`, ready],
    [`Needs a human (${human.length}):`, human],
    [`Failed (${failed.length}):`, failed],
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

/** The facts of a finished crew shift, computed from the saved state only. */
export async function shiftFacts(shift) {
  const meta = await readJson(nightPath(), null);
  if (!meta || meta.shiftId !== shift.id) return null;
  const endedAt = meta.endedAt ?? meta.shiftEndAt;
  const date = localDate(new Date(endedAt));
  const [ledger, logEvents, states] = await Promise.all([readLedger(), loadLogEvents(meta.night, date), loadStateFiles()]);
  return computeFacts({ night: meta.night, date, ledger, logEvents, states, repoNames: meta.repos ?? shift.repos, endedAt, stopped: meta.stopped ?? null });
}

// ---------------------------------------------------------------------------
// The crew

/** The real shift: night.mjs with the chosen repos and end time. */
function defaultRunShift({ targets, shiftEndAt, shiftId, shouldStop, sleep }) {
  return runNight({ targets, shiftEndAt, shiftId, shouldStop, sleep });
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
  const replies = [];
  const wakers = new Set();
  let failures = 0;
  let retryAt = 0;
  let outage = false;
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
  function failed(res, what) {
    failures += 1;
    const wait = Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS);
    retryAt = now() + wait;
    if (!outage) logger('crew', `Discord ${describe(res)} while ${what}: the shift goes on, trying again in ${Math.round(wait / 1000)} s`);
    outage = true;
    return false;
  }
  function reachable() {
    if (outage) logger('crew', 'Discord is reachable again');
    outage = false;
    failures = 0;
    retryAt = 0;
    return true;
  }
  async function send(text, what) {
    const res = await discord.send(text);
    if (res.ok) return reachable();
    if (res.kind === 'refused') {
      logger('crew', `Omega refused a Discord post (${res.error})`);
      return false;
    }
    return failed(res, what);
  }

  // --- The shift ----------------------------------------------------------------
  function launch(shift) {
    const chosen = targets.filter((t) => shift.repos.includes(t.name));
    running = true;
    shiftPromise = (async () => {
      try {
        await runShift({
          targets: chosen,
          shiftEndAt: shift.shiftEndAt,
          shiftId: shift.id,
          shouldStop: () => (state.shift?.id === shift.id && state.shift.stopRequested ? STOP_REASON : null),
          sleep,
        });
      } catch (err) {
        logger('crew', `the shift failed: ${err?.message ?? err}`);
      }
      try {
        if (state.shift?.id === shift.id) await setShift({ status: 'ended', endedAt: now() });
      } finally {
        running = false;
      }
      logger('crew', `shift ${shift.id} ended, the report goes to Discord next`);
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
    logger('crew', `picking up the unfinished shift ${shift.id} (${shift.repos.join(', ')}, ends ${shift.until})`);
    launch(shift);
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
    if (command.kind === 'stop') {
      const shift = state.shift;
      if (!shift || shift.status !== 'running') {
        replies.push('No shift is running.');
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
    launch(shift);
    return undefined;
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
      const text = `🌙 Shift started on ${shift.repos.length} repo${shift.repos.length === 1 ? '' : 's'} (${shift.repos.join(', ')}), ends ${shift.until}. I will post each PR that is ready or needs a human, and the report in the morning.`;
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
    if (shift.posted.report === 'sending') {
      // A kill or a lost answer while it went out: is it in the channel already?
      const res = await discord.read({ limit: 50 });
      if (!res.ok) return failed(res, 'checking for the report');
      const there = (res.content?.messages ?? []).some((m) => m.author?.bot && String(m.content).startsWith('Good morning') && newer(m.id, shift.startMessageId));
      if (there) {
        await markReport('sent');
        logger('crew', 'the morning report was already in Discord, not sending it again');
        return true;
      }
    }
    const facts = await shiftFacts(shift);
    const text = facts ? renderDiscordReport(facts) : `Good morning. The shift ${shift.id} ended, but its saved state could not be read: see runs/.`;
    await markReport('sending');
    const res = await discord.send(text);
    if (res.ok) {
      reachable();
      await markReport('sent');
      logger('crew', `posted the morning report to Discord (${text.length} characters)`);
      return true;
    }
    // An HTTP answer means it was not posted; no answer (timeout, network) may mean it was.
    if (res.status || res.kind === 'refused') await markReport('pending');
    if (res.kind === 'refused') {
      logger('crew', `Omega refused the report post (${res.error})`);
      return false;
    }
    return failed(res, 'posting the report');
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
      const problems = [];
      const warnings = [];
      const res = await discord.read({ limit: 25 });
      if (!res.ok) {
        if (res.kind === 'unauthorized') problems.push('Discord rejected the bot token (DISCORD_BOT_TOKEN): copy a fresh one from the Developer Portal (Bot → Reset Token).');
        else if (res.kind === 'forbidden') problems.push(`The bot has no access to channel ${config.channelId}: invite it to the server and allow View Channel, Read Message History and Send Messages there.`);
        else if (res.kind === 'not_found') problems.push(`Channel ${config.channelId} does not exist or the bot cannot see it: check DISCORD_CHANNEL_ID.`);
        else {
          warnings.push(`Discord ${describe(res)}: crew keeps trying every few seconds, and a shift runs anyway.`);
          failed(res, 'checking the setup');
        }
        return { ok: problems.length === 0, pending: problems.length === 0, problems, warnings };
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
        else warnings.push(`Discord ${describe(list)} when listing the channels.`);
        if (problems.length > 0) return { ok: false, problems, warnings };
      }
      const channels = list.ok ? (list.content?.channels ?? []) : [];
      const channel = channels.find((c) => c.id === config.channelId);
      if (list.ok && !channel && !list.content?.truncated) {
        problems.push(`Channel ${config.channelId} is not in server ${config.guildId}: check DISCORD_CHANNEL_ID and DISCORD_GUILD_ID.`);
        return { ok: false, problems, warnings };
      }
      const channelName = channel?.name ?? config.channelId;
      if (!listening) logger('crew', `crew is listening in #${channelName}`);
      listening = true;
      reachable();
      return { ok: true, problems, warnings, channelName };
    },

    /** One poll: commands first, then replies, then the shift's posts. Never throws for Discord. */
    async tick() {
      if (now() < retryAt) return false;
      if (!listening) {
        const check = await this.checkDiscord();
        if (!check.ok || check.pending) return false;
      }
      if (!(await readCommands())) return false;
      if (!(await flushReplies())) return false;
      return postShiftNews();
    },

    /** Poll forever, every POLL_MS. A tick that fails is logged and the loop goes on. */
    async run({ pollMs = POLL_MS } = {}) {
      for (;;) {
        try {
          await this.tick();
        } catch (err) {
          logger('crew', `poll failed: ${err?.message ?? err}`);
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    },
  };
}

async function main() {
  loadEnv();
  const config = crewSettings(process.env);
  // The token stays in crew's memory only: no child process (git, npm, Tirion) inherits it,
  // and the log redacts it wherever it might appear.
  registerSecret(config.token);
  delete process.env.DISCORD_BOT_TOKEN;
  const targets = JSON.parse(await readFile(path.resolve('targets.json'), 'utf8'));
  handleSignals();
  const crew = createCrew({ config, targets, maxFixes: settings().maxFixes });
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
