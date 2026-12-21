// Git runner for the crew.
//
// Pushes and fetches authenticate with GITHUB_TOKEN through an
// http.extraheader passed in the environment (GIT_CONFIG_COUNT/KEY/VALUE), so
// the token is never in a remote URL, in .git/config, on the command line or
// in a log. The credential helper is switched off so git never prompts.

import { execFile } from 'node:child_process';

const MAX_BUFFER = 64 * 1024 * 1024;
const ERROR_TAIL_CHARS = 600;
export const COMMIT_NAME = 'Upgrade Night Crew';
export const COMMIT_EMAIL = 'night-shift@users.noreply.github.com';

export class GitError extends Error {
  constructor(command, code, detail) {
    const suffix = detail ? `: ${detail}` : '';
    super(`${command} failed (exit ${code})${suffix}`);
    this.name = 'GitError';
    this.code = code;
  }
}

function basicHeader(token) {
  const credentials = Buffer.from(`x-access-token:${token}`).toString('base64');
  return `AUTHORIZATION: basic ${credentials}`;
}

/** Environment for one git call: auth header, no prompts, a fixed identity. */
export function gitEnv(token, base = process.env) {
  const env = {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_AUTHOR_NAME: COMMIT_NAME,
    GIT_AUTHOR_EMAIL: COMMIT_EMAIL,
    GIT_COMMITTER_NAME: COMMIT_NAME,
    GIT_COMMITTER_EMAIL: COMMIT_EMAIL,
  };
  const config = [['credential.helper', '']];
  if (token) config.push(['http.https://github.com/.extraheader', basicHeader(token)]);
  env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** Run the real git binary. Resolves {code, stdout, stderr}. */
export function execGit(args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    // git comes from the user's PATH on purpose: the CLI is cross-platform and
    // should use the git the user already has.
    execFile('git', args, { cwd, env, maxBuffer: MAX_BUFFER, windowsHide: true }, (err, stdout, stderr) => { // NOSONAR
      if (err && typeof err.code !== 'number') {
        reject(err); // git could not start at all
      } else {
        resolve({ code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });
}

/**
 * Create a git function: git(args, {cwd, allowFail}) resolves
 * {code, stdout, stderr}. A non-zero exit throws a GitError unless allowFail.
 */
export function createGit({ token = process.env.GITHUB_TOKEN, run = execGit } = {}) {
  const secrets = token ? [token, basicHeader(token).split(' ').pop()] : [];
  const redact = (text) => secrets.reduce((out, secret) => out.split(secret).join('***'), String(text));

  return async function git(args, { cwd = undefined, allowFail = false } = {}) {
    const result = await run(args, { cwd, env: gitEnv(token) });
    if (result.code !== 0 && !allowFail) {
      const detail = String(result.stderr || result.stdout || '').trim().slice(-ERROR_TAIL_CHARS);
      throw new GitError(redact(`git ${args.join(' ')}`), result.code, redact(detail));
    }
    return result;
  };
}
