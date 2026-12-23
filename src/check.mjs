// "npm run check": a read-only look at everything a real night needs. For each
// item it prints OK, or FIX with the exact thing to change (WARN for what only
// some commands need). It writes nothing (no log file, no state), posts
// nothing, and never prints a secret: every line goes through redact().
//
//   Node.js, git, Tirion (installed, signed in), each .env setting, GitHub
//   access to each fork in targets.json, GitHub Actions enabled on it, its
//   SonarQube Cloud project, and Discord (when DISCORD_ settings are present).
//
// Exit code 1 when anything needs a fix.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { checkDiscordSetup, crewSettings } from './crew.mjs';
import { createDiscord } from './discord.mjs';
import { loadEnv, redact, registerSecret, SECRET_KEYS, settings } from './env.mjs';
import { createGitHub } from './github.mjs';
import { reportRepoSetting, reportSiteSetting, REPORTS_BRANCH } from './publish.mjs';
import { createSonar } from './sonar.mjs';
import { isOwnRepo } from './targets.mjs';

export const MIN_NODE = [22, 18];

/**
 * Find `command` the way a Windows shell would: as given when it has a folder or
 * an extension, else in each PATH folder with each PATHEXT extension. Resolves
 * the full path, or null.
 */
export function whichWindows(command, env = process.env) {
  const exts = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasDir = /[\\/]/.test(command);
  const candidates = path.extname(command) ? [command] : exts.map((ext) => `${command}${ext}`);
  const dirs = hasDir ? [''] : String(env.PATH || env.Path || '').split(';').filter(Boolean);
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = dir ? path.join(dir, name) : path.resolve(name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

// Arguments check passes are fixed words (--version, auth, status): nothing a shell would read.
const PLAIN_ARG = /^[\w.=-]+$/;

/**
 * Run a program without a shell; resolves {code, stdout}. Never throws. On
 * Windows an npm-installed CLI is a .cmd shim, which only cmd.exe can run: the
 * command line is built here (quoted path, plain-word arguments) instead of
 * passing arguments with `shell: true` (Node's DEP0190).
 */
export function defaultExec(command, args, { platform = process.platform, env = process.env } = {}) {
  return new Promise((resolve) => {
    const done = (err, stdout) => {
      if (err && typeof err.code !== 'number') resolve({ code: -1, stdout: '' });
      else resolve({ code: err ? err.code : 0, stdout: String(stdout ?? '') });
    };
    const options = { timeout: 30_000, windowsHide: true };
    if (platform !== 'win32') {
      execFile(command, args, options, done);
      return;
    }
    const file = whichWindows(command, env);
    if (!file || !args.every((a) => PLAIN_ARG.test(a))) {
      resolve({ code: -1, stdout: '' });
      return;
    }
    if (!/\.(cmd|bat)$/i.test(file)) {
      execFile(file, args, options, done);
      return;
    }
    if (file.includes('"')) {
      resolve({ code: -1, stdout: '' });
      return;
    }
    const line = `""${file}" ${args.join(' ')}"`;
    execFile(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { ...options, windowsVerbatimArguments: true }, done);
  });
}

const versionAtLeast = (version, [major, minor]) => {
  const [a, b] = String(version).split('.').map(Number);
  return a > major || (a === major && b >= minor);
};

/**
 * Run every check. options: env, targets, fetch (GitHub, SonarQube, Discord),
 * exec(command, args), nodeVersion, envFileExists.
 * Resolves [{status: 'ok'|'fix'|'warn', name, detail}].
 */
export async function runChecks(options = {}) {
  const env = options.env ?? process.env;
  const exec = options.exec ?? defaultExec;
  const targets = options.targets ?? [];
  const results = [];
  const ok = (name, detail = '') => results.push({ status: 'ok', name, detail });
  const fix = (name, detail) => results.push({ status: 'fix', name, detail });
  const warn = (name, detail) => results.push({ status: 'warn', name, detail });

  // --- Tools ---------------------------------------------------------------
  const node = options.nodeVersion ?? process.versions.node;
  if (versionAtLeast(node, MIN_NODE)) ok('Node.js', node);
  else fix('Node.js', `version ${node} is too old: install Node.js ${MIN_NODE.join('.')} or newer`);

  const git = await exec('git', ['--version']);
  if (git.code === 0) ok('git', git.stdout.trim().replace(/^git version /, ''));
  else fix('git', 'git is not on PATH: install it from https://git-scm.com');

  const tirionBin = env.TIRION_BIN || 'tirion';
  const tirion = await exec(tirionBin, ['--version']);
  if (tirion.code !== 0) fix('Tirion', `"${tirionBin} --version" failed: install the Tirion CLI and make sure it is on PATH (or set TIRION_BIN)`);
  else {
    // Only the exit code: the status text can name the signed-in account.
    const auth = await exec(tirionBin, ['auth', 'status']);
    if (auth.code === 0) ok('Tirion', `${tirion.stdout.trim().split('\n')[0]}, signed in`);
    else fix('Tirion', 'not signed in: run "tirion auth login"');
  }

  // --- .env ------------------------------------------------------------------
  if (options.envFileExists === false) fix('.env', 'there is no .env file: copy .env.example to .env and fill it in');
  const required = {
    GITHUB_TOKEN: 'a fine-grained token for the forks (permissions are listed in .env.example)',
    SONAR_TOKEN: 'a SonarQube Cloud token (My Account → Security)',
    SONAR_ORG: 'your SonarQube Cloud organization key',
  };
  for (const [key, what] of Object.entries(required)) {
    if (env[key]) ok(key, SECRET_KEYS.includes(key) ? 'set' : env[key]);
    else fix(key, `not set: add ${what} to .env`);
  }
  try {
    const s = settings(env);
    ok('SHIFT_END', `${String(s.shiftEnd.hour).padStart(2, '0')}:${String(s.shiftEnd.minute).padStart(2, '0')}${env.SHIFT_END ? '' : ' (default)'}`);
    ok('MAX_FIXES', `${s.maxFixes}${env.MAX_FIXES ? '' : ' (default)'}`);
  } catch (err) {
    fix(/SHIFT_END/.test(err.message) ? 'SHIFT_END' : 'MAX_FIXES', `${err.message}: fix it in .env`);
  }
  if (env.MAX_DIFF_LINES && !(Number.parseInt(env.MAX_DIFF_LINES, 10) > 0)) fix('MAX_DIFF_LINES', 'must be a positive whole number: fix it in .env');
  else ok('MAX_DIFF_LINES', env.MAX_DIFF_LINES || '400 (default)');

  // --- GitHub: each fork, and Actions on it ----------------------------------
  if (env.GITHUB_TOKEN) {
    const gh = createGitHub({ token: env.GITHUB_TOKEN, fetch: options.fetch, logger: () => {}, maxRetries: 0 });
    for (const target of targets) {
      const name = `GitHub ${target.fork}`;
      let repo;
      try {
        repo = await gh.get(`/repos/${target.fork}`);
      } catch (err) {
        if (err.status === 401) fix(name, 'GitHub rejected GITHUB_TOKEN: create a new token and put it in .env');
        else if (err.status === 404 || err.status === 403) {
          fix(name, isOwnRepo(target) ? `the token cannot see ${target.fork}: check "upstream" and "fork" in targets.json and give the token access to that repo` : `the token cannot see ${target.fork}: fork ${target.upstream} to your account, update "fork" in targets.json, and give the token access to that repo`);
        }
        else fix(name, `GitHub answered ${err.status ?? 'nothing'}: try again later`);
        continue;
      }
      if (!repo?.permissions?.push) fix(name, `the token cannot push to ${target.fork}: give it Contents, Pull requests, Workflows and Actions read/write on that repo`);
      else if (isOwnRepo(target)) ok(name, 'push access, your own repo (no fork sync; only night-shift/ branches are written)');
      else if (repo.fork !== true || (repo.parent?.full_name && repo.parent.full_name.toLowerCase() !== String(target.upstream).toLowerCase())) {
        fix(name, `${target.fork} is not a fork of ${target.upstream}: fork the upstream repo and set "fork" in targets.json`);
      } else ok(name, `push access, fork of ${target.upstream}`);

      const actions = `Actions on ${target.fork}`;
      try {
        const perms = await gh.get(`/repos/${target.fork}/actions/permissions`);
        if (perms?.enabled === false) fix(actions, `GitHub Actions is disabled: open https://github.com/${target.fork}/actions and enable workflows`);
        else ok(actions, 'enabled');
      } catch (err) {
        if (err.status === 403 || err.status === 404) {
          warn(actions, `the token cannot read the Actions setting (it needs Administration: read): open https://github.com/${target.fork}/actions once and enable workflows if GitHub asks`);
        } else fix(actions, `GitHub answered ${err.status ?? 'nothing'}: try again later`);
      }
    }
  } else if (targets.length > 0) {
    fix('GitHub forks', 'not checked: set GITHUB_TOKEN first');
  }

  // --- REPORT_REPO: where the morning report is published (optional, off by default) ---
  const reportRepo = reportRepoSetting(env);
  if (!reportRepo) ok('REPORT_REPO', 'not set: the morning report stays local (runs/<shift date>/)');
  else if (reportRepo.error) fix('REPORT_REPO', `${reportRepo.error}: fix it in .env or remove it`);
  else if (!env.GITHUB_TOKEN) fix('REPORT_REPO', 'not checked: set GITHUB_TOKEN first');
  else {
    try {
      const repo = await createGitHub({ token: env.GITHUB_TOKEN, fetch: options.fetch, logger: () => {}, maxRetries: 0 }).get(`/repos/${reportRepo}`);
      // permissions.push is the user's right on the repo, not the token's: a fine-grained
      // token may still be unable to write there. Only the first published report proves it.
      const unproven = `write access cannot be confirmed until the first report is published; for a fine-grained token, add ${reportRepo} under "Repository access" and give it Contents read/write`;
      if (!repo?.permissions?.push) fix('REPORT_REPO', `you cannot push to ${reportRepo}: use a repo you can write to, and give the token Contents read/write on it`);
      else if (repo.private) ok('REPORT_REPO', `${reportRepo} (private): reports go to ${REPORTS_BRANCH}; ${unproven}`);
      else warn('REPORT_REPO', `${reportRepo} is public: anyone can read the morning reports on ${REPORTS_BRANCH}; ${unproven}`);
    } catch (err) {
      if (err.status === 404 || err.status === 403) fix('REPORT_REPO', `the token cannot see ${reportRepo}: create the repo or give the token access to it`);
      else fix('REPORT_REPO', `GitHub answered ${err.status ?? 'nothing'}: try again later`);
    }
  }

  // --- REPORT_SITE: the GitHub Pages address of the reports (optional, off by default) ---
  const reportSite = reportSiteSetting(env);
  if (!reportSite) ok('REPORT_SITE', 'not set: Discord links to the markdown report (or the local path)');
  else if (reportSite.error) fix('REPORT_SITE', `${reportSite.error}: fix it in .env or remove it`);
  else if (!reportRepo || reportRepo.error) warn('REPORT_SITE', `${reportSite} is set, but it does nothing without a valid REPORT_REPO`);
  else ok('REPORT_SITE', `${reportSite}: after each shift Discord links to the page once it answers (turn on Settings > Pages > Deploy from a branch > ${REPORTS_BRANCH} > / (root) in ${reportRepo})`);

  // --- SonarQube Cloud: each project ---------------------------------------------
  const sonar = createSonar({ token: env.SONAR_TOKEN || undefined, fetch: options.fetch });
  for (const target of targets) {
    const name = `SonarQube ${target.sonarProjectKey}`;
    try {
      const res = await sonar.get(`/api/components/show?component=${encodeURIComponent(target.sonarProjectKey)}`);
      if (res.status === 200) ok(name, 'project found');
      else if (res.status === 401) fix(name, 'SonarQube rejected SONAR_TOKEN: create a new token (My Account → Security) and put it in .env');
      else if (res.status === 403) fix(name, `SONAR_TOKEN cannot read ${target.sonarProjectKey}: use a token of a member of organization ${env.SONAR_ORG || '(SONAR_ORG)'}`);
      else if (res.status === 404) fix(name, `no project ${target.sonarProjectKey}: import ${target.fork} in SonarQube Cloud (Automatic Analysis on) and set "sonarProjectKey" in targets.json`);
      else fix(name, `SonarQube answered ${res.status}: try again later`);
    } catch {
      fix(name, 'SonarQube Cloud is not reachable: check the network and try again');
    }
  }

  // --- Discord -------------------------------------------------------------
  const discordKeys = ['DISCORD_BOT_TOKEN', 'DISCORD_CHANNEL_ID', 'DISCORD_GUILD_ID', 'DISCORD_ALLOWED_USER_IDS'];
  if (!discordKeys.some((key) => env[key])) {
    warn('Discord', 'not set up: only "npm run crew" needs it (see README "Try it from Discord")');
  } else {
    const config = crewSettings(env, { demo: true });
    if (config.problems.length > 0) for (const problem of config.problems) fix('Discord', problem);
    else {
      for (const warning of config.warnings) warn('Discord', warning);
      const discord = createDiscord({ token: config.token, channelId: config.channelId, fetch: options.fetch });
      const check = await checkDiscordSetup(discord, config);
      if (!check.ok) for (const problem of check.problems) fix('Discord', problem);
      else if (check.pending) warn('Discord', check.warnings[0] ?? 'Discord is not reachable right now: try again later');
      else {
        for (const warning of check.warnings) warn('Discord', warning);
        ok('Discord', `the bot can read and post in #${check.channelName} (checked from its roles; nothing was posted)`);
      }
    }
  }
  return results;
}

const LABEL = { ok: 'OK  ', fix: 'FIX ', warn: 'WARN' };

/** The printed lines, each passed through redact() so no secret value can appear. */
export function formatResults(results, env = process.env) {
  const lines = results.map((r) => redact(`${LABEL[r.status]}  ${r.name}${r.detail ? `: ${r.detail}` : ''}`, env));
  const fixes = results.filter((r) => r.status === 'fix').length;
  lines.push('', fixes === 0 ? 'Everything a night needs is in place.' : `${fixes} thing${fixes === 1 ? '' : 's'} to fix before "npm run night".`);
  return lines;
}

async function main() {
  const envFileExists = existsSync(path.resolve('.env'));
  loadEnv();
  for (const key of SECRET_KEYS) registerSecret(process.env[key]);
  let targets = [];
  try {
    targets = JSON.parse(await readFile(path.resolve('targets.json'), 'utf8'));
  } catch (err) {
    console.log(`FIX   targets.json: ${err.code === 'ENOENT' ? 'missing' : 'not valid JSON'}: see README "Use it on your own repos"`);
  }
  const results = await runChecks({ targets: Array.isArray(targets) ? targets : [], envFileExists });
  for (const line of formatResults(results)) console.log(line);
  process.exitCode = results.some((r) => r.status === 'fix') ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(redact(`check failed: ${err?.message ?? err}`));
    process.exitCode = 1;
  });
}
