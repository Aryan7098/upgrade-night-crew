#!/usr/bin/env node
// night-shift command line: scan / demo / run (see README "Use it on your own repo").

import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { loadEnv } from './env.mjs';
import { createGitHub } from './github.mjs';
import { formatScanTable, NO_TOKEN_HELP, parseRepoSlug, scanRepo } from './scan.mjs';

export const USAGE = [
  'usage: night-shift <command> [options]',
  '',
  '  scan <owner/repo>   read-only: list red Dependabot PRs, triage each from its CI log',
  '  demo                local demo with no accounts (same as npm run demo)',
].join('\n');

async function scanCommand(argv, { print, printErr, gh, env, loadEnvFile = loadEnv }) {
  if (argv.includes('--help') || argv.includes('-h')) {
    print(USAGE);
    return 0;
  }
  const arg = argv.find((part) => !part.startsWith('-'));
  if (!arg) {
    printErr('usage: night-shift scan <owner/repo>');
    return 1;
  }
  let repo;
  try {
    repo = parseRepoSlug(arg);
  } catch (err) {
    printErr(`night-shift: ${err.message}`);
    return 1;
  }
  let tokenEnv = env;
  if (!tokenEnv) {
    loadEnvFile();
    tokenEnv = process.env;
  }
  if (!tokenEnv.GITHUB_TOKEN) {
    print(NO_TOKEN_HELP);
    return 1;
  }
  const client = gh ?? createGitHub({ token: tokenEnv.GITHUB_TOKEN, logger: () => {} });
  print(`Scanning ${repo} (read-only; no fork, no pushes)...`);
  const scan = await scanRepo(repo, { gh: client, logger: (agent, message) => printErr(`${agent}: ${message}`) });
  print(formatScanTable(scan));
  return 0;
}

/**
 * Run the CLI. Resolves the exit code. Options exist for tests:
 * print, printErr, gh, env, loadEnvFile, demo.
 */
export async function main(argv = process.argv.slice(2), options = {}) {
  const print = options.print ?? ((line) => console.log(line));
  const printErr = options.printErr ?? ((line) => console.error(line));
  const [command, ...rest] = argv;
  try {
    if (!command || command === '--help' || command === '-h' || command === 'help') {
      print(USAGE);
      return 0;
    }
    if (command === 'scan') return await scanCommand(rest, { ...options, print, printErr });
    if (command === 'demo') {
      const runDemoCli = options.demo ?? (await import('./demo.mjs')).runDemoCli;
      return await runDemoCli();
    }
    printErr(`night-shift: unknown command "${command}"`);
    printErr(USAGE);
    return 1;
  } catch (err) {
    printErr(`night-shift: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`night-shift: ${err?.message ?? err}`);
      process.exitCode = 1;
    });
}
