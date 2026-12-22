// Demo mode ("npm run demo"): the same Omega workflow and night loop, fully
// local, with no GitHub or SonarQube account.
//
// The fixture in test/fixtures/demo-repo depends on test/fixtures/greet-lib-1.
// The "Dependabot PR" (upstream refs/pull/1/head) bumps it to greet-lib-2,
// which renamed its export `greet` -> `sayHello`, so the fixture's own
// `node --test` suite fails. Prep builds the local branch night-shift/pr-1,
// "CI" copies that commit to a temp dir and runs the fixture's own node --test
// there (nothing is downloaded), the Fixer and the Reviewer (a second,
// read-only session) still call the real Tirion, and the Gatekeeper runs the
// diff policy and logs "SonarQube: skipped in demo mode". The morning report
// says "local tests" and never claims a SonarQube check.
//
// There is a pause (DEMO_STEP_DELAY_MS, default 3000 ms) before every step, so
// there is time to press Ctrl+C while the crew is waiting on CI and start
// `npm run demo` again: it picks up from the checkpoint without repeating
// finished work. State, logs, the morning report and the local git repos all
// live under state-demo/ (delete that folder to start a fresh demo).
//
//   npm run demo

import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { excerptFromLog } from './agents/ciwatch.mjs';
import { runAttempt } from './agents/fixer.mjs';
import { checkDiffPolicy, DEFAULT_MAX_DIFF_LINES, prepTip } from './agents/gatekeeper.mjs';
import { report } from './agents/reporter.mjs';
import { review } from './agents/reviewer.mjs';
import { createGit } from './git.mjs';
import { localDate, log, runsDir } from './log.mjs';
import { rememberFix } from './memory.mjs';
import { handleSignals, nightPath, runNight } from './night.mjs';
import { queuePath, readJson, stateDir, writeJsonAtomic } from './state.mjs';
import { jobStatePath } from './workflow.mjs';

const SHORT_SHA = 7;
const DEFAULT_STEP_DELAY_MS = 3000;
const TEST_TIMEOUT_MS = 60_000;
const SHIFT_MS = 8 * 60 * 60 * 1000;
const DEMO_JOB_BODY = [
  'Bumps greet-lib from 1.0.0 to 2.0.0.',
  '',
  'Updates `greet-lib` from 1.0.0 to 2.0.0',
  '',
  'Release notes: greet-lib 2.0.0 renamed its export `greet` to `sayHello`. Update imports and calls.',
].join('\n');
const DEMO_PR_BODY = 'Night-shift copy of the demo fixture Dependabot PR: bumps greet-lib from 1.0.0 to 2.0.0.';

export const DEMO_TARGET = Object.freeze({
  name: 'demo',
  upstream: 'demo/upstream',
  fork: 'demo/fork',
  defaultBranch: 'main',
  sonarProjectKey: 'demo',
});

const short = (sha) => String(sha ?? '').slice(0, SHORT_SHA);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long each demo step pauses, from DEMO_STEP_DELAY_MS (default 3000). */
export function stepDelayMs(env = process.env) {
  const raw = env.DEMO_STEP_DELAY_MS;
  if (raw === undefined || raw === '') return DEFAULT_STEP_DELAY_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_STEP_DELAY_MS;
}

/** Test hook: TIRION_BIN + TIRION_ARGS point the Fixer at a stand-in script. */
export function tirionOptions(env = process.env) {
  if (!env.TIRION_BIN) return undefined;
  let args = [];
  if (env.TIRION_ARGS) {
    const parsed = JSON.parse(env.TIRION_ARGS);
    if (!Array.isArray(parsed)) throw new Error('TIRION_ARGS must be a JSON array of arguments');
    args = parsed.map(String);
  }
  return { command: env.TIRION_BIN, args };
}

const fixturesDir = () => path.resolve(process.env.DEMO_FIXTURE_ROOT || path.join('test', 'fixtures'));
export const demoRootDir = () => path.join(stateDir(), 'demo');

/** Where the demo's local git repos and temp CI dir live, under state-demo/demo. */
export function demoPaths(root) {
  return {
    root,
    repo: path.join(root, 'repo'),
    origin: path.join(root, 'origin.git'),
    upstream: path.join(root, 'upstream.git'),
    lib1: path.join(root, 'greet-lib-1'),
    lib2: path.join(root, 'greet-lib-2'),
    ci: path.join(root, 'ci'),
    work: path.join(root, 'work'),
  };
}

function bumpPackageJson(repoDir) {
  const file = path.join(repoDir, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  pkg.dependencies = { ...pkg.dependencies, 'greet-lib': 'file:../greet-lib-2' };
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

async function remoteSha(git, dir, remote, branch) {
  const { stdout } = await git(['ls-remote', '--heads', remote, `refs/heads/${branch}`], { cwd: dir });
  return stdout.trim().split('\t')[0] || null;
}

async function fileAt(git, dir, rev, file) {
  const res = await git(['show', `${rev}:${file}`], { cwd: dir, allowFail: true });
  return res.code === 0 ? res.stdout : '';
}

/**
 * Create the local "upstream" and "fork" bare repos under root, a working clone
 * with the base commit on main, and the bot's bump commit at upstream
 * refs/pull/1/head. Idempotent: a finished setup is kept (so night-shift/pr-1
 * and the Fixer's commit survive a restart).
 */
export async function ensureDemoRepos({ root, git }) {
  const paths = demoPaths(root);
  const marker = path.join(root, 'ready.json');
  if (existsSync(marker) && existsSync(paths.repo)) return paths;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const fixtures = fixturesDir();
  await git(['init', '--quiet', '--bare', paths.origin], { cwd: root });
  await git(['init', '--quiet', '--bare', paths.upstream], { cwd: root });
  cpSync(path.join(fixtures, 'demo-repo'), paths.repo, { recursive: true });
  cpSync(path.join(fixtures, 'greet-lib-1'), paths.lib1, { recursive: true });
  cpSync(path.join(fixtures, 'greet-lib-2'), paths.lib2, { recursive: true });
  await git(['init', '--quiet', '-b', 'main'], { cwd: paths.repo });
  await git(['add', '-A'], { cwd: paths.repo });
  await git(['commit', '--quiet', '-m', 'Initial commit'], { cwd: paths.repo });
  await git(['remote', 'add', 'origin', paths.origin], { cwd: paths.repo });
  await git(['remote', 'add', 'upstream', paths.upstream], { cwd: paths.repo });
  await git(['push', '--quiet', 'origin', 'main'], { cwd: paths.repo });
  await git(['push', '--quiet', 'upstream', 'main'], { cwd: paths.repo });
  await git(['checkout', '--quiet', '-b', 'dependabot/greet-lib-2.0.0'], { cwd: paths.repo });
  bumpPackageJson(paths.repo);
  await git(['commit', '--quiet', '-am', 'Bump greet-lib from 1.0.0 to 2.0.0'], { cwd: paths.repo });
  await git(['push', '--quiet', 'upstream', 'HEAD:refs/pull/1/head'], { cwd: paths.repo });
  await git(['checkout', '--quiet', 'main'], { cwd: paths.repo });
  await git(['branch', '--quiet', '-D', 'dependabot/greet-lib-2.0.0'], { cwd: paths.repo });
  writeFileSync(marker, `${JSON.stringify({ ready: true, fixtures })}\n`, 'utf8');
  return paths;
}

/** Copy the fixture's `file:` dependencies into node_modules (no npm, no network). */
function installFileDependencies(repoDir) {
  const pkg = JSON.parse(readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
  for (const [name, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (!spec.startsWith('file:')) continue;
    const src = path.resolve(repoDir, spec.slice('file:'.length));
    if (!existsSync(src)) throw new Error(`demo CI: dependency ${name} (${spec}) is not at ${src}`);
    cpSync(src, path.join(repoDir, 'node_modules', name), { recursive: true });
  }
}

/** Copy of process.env without node --test's own context (a nested `node --test` would silently run nothing). */
export function ciEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('NODE_TEST_')));
}

function runNodeTest(cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--test'],
      { cwd, env: ciEnv(), timeout: TEST_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(new Error(`demo CI could not run node --test: ${err.message}`));
          return;
        }
        resolve({ code: err ? err.code : 0, output: `${stdout}${stderr}` });
      },
    );
  });
}

/** The demo's "CI": the fixture's own `node --test` in a temp copy of commit `sha`. */
export async function runDemoCi({ paths, git, sha }) {
  rmSync(paths.ci, { recursive: true, force: true });
  mkdirSync(paths.ci, { recursive: true });
  cpSync(paths.lib1, path.join(paths.ci, 'greet-lib-1'), { recursive: true });
  cpSync(paths.lib2, path.join(paths.ci, 'greet-lib-2'), { recursive: true });
  const dir = path.join(paths.ci, 'repo');
  await git(['worktree', 'prune'], { cwd: paths.repo, allowFail: true });
  await git(['worktree', 'add', '--quiet', '--detach', dir, sha], { cwd: paths.repo });
  try {
    installFileDependencies(dir);
    return await runNodeTest(dir);
  } finally {
    await git(['worktree', 'remove', '--force', dir], { cwd: paths.repo, allowFail: true });
  }
}

const maxDiffLines = () => Number.parseInt(process.env.MAX_DIFF_LINES || '', 10) || DEFAULT_MAX_DIFF_LINES;

/**
 * The crew's real agents, swapped for local demo versions: local branches in
 * state-demo/demo, node --test as CI, the real Fixer + Tirion, the diff policy
 * as Gatekeeper (SonarQube skipped), and the real morning report.
 */
export function demoOps({ paths, git, logger = log, pauseMs = stepDelayMs(), tirion = undefined }) {
  const target = DEMO_TARGET;
  const pause = () => (pauseMs > 0 ? sleep(pauseMs) : Promise.resolve());
  const demoGh = {
    get: async (url) => (String(url).includes('/pulls?state=open') ? [{ number: 2, body: DEMO_PR_BODY, html_url: null }] : null),
    patch: async () => ({}),
    getAll: async () => [],
  };

  async function demoCi(sha) {
    const label = `${target.name}@${short(sha)}`;
    logger('ci', `${label}: watching runs: local node --test (no GitHub Actions)`);
    await pause();
    const { code, output } = await runDemoCi({ paths, git, sha });
    if (code === 0) {
      logger('ci', `${label}: all 1 jobs passed`);
      return { conclusion: 'success', failedJobs: [], logExcerpt: '', runIds: [] };
    }
    logger('ci', `${label}: 1 failed of 1 jobs (node --test)`);
    return {
      conclusion: 'failure',
      failedJobs: [{ name: 'node --test', jobId: 0, url: null, runId: null }],
      logExcerpt: excerptFromLog(output),
      runIds: [],
    };
  }

  return {
    async syncFork() {
      logger('prep', 'demo: no fork to sync (local repos under state-demo/demo)');
      await pause();
    },

    async scout() {
      await pause();
      const { stdout } = await git(['ls-remote', 'upstream', 'refs/pull/1/head'], { cwd: paths.repo });
      const headSha = stdout.trim().split('\t')[0];
      if (!headSha) throw new Error('demo scout: upstream refs/pull/1/head is missing; delete state-demo/ and run again');
      const job = {
        id: `${target.name}#1@${short(headSha)}`,
        repo: target.name,
        upstreamPr: 1,
        title: 'Bump greet-lib from 1.0.0 to 2.0.0',
        packages: [{ name: 'greet-lib', from: '1.0.0', to: '2.0.0' }],
        headSha,
        body: DEMO_JOB_BODY,
        createdAt: '2026-12-21T00:00:00Z',
      };
      await writeJsonAtomic(queuePath(), [job]);
      logger('scout', `${target.name}#1 greet-lib 1.0.0 → 2.0.0, red since 2026-12-21`, { id: job.id });
      logger('scout', `${target.name}: 1 red bot PR queued (local demo fixture)`);
      return [job];
    },

    async prep(job) {
      await pause();
      const base = job.base === true;
      const branch = base ? 'night-shift/base' : `night-shift/pr-${job.upstreamPr}`;
      const prNumber = base ? 1 : 2;
      await git(['fetch', '--quiet', '--prune', 'origin'], { cwd: paths.repo });
      let sha = await remoteSha(git, paths.repo, 'origin', branch);
      const reused = Boolean(sha);
      if (sha) {
        logger('prep', `${target.name}: reusing ${branch} at ${short(sha)} (demo)`);
      } else {
        if (base) {
          await git(['checkout', '--quiet', '-B', branch, `origin/${target.defaultBranch}`], { cwd: paths.repo });
          await git(['commit', '--quiet', '--allow-empty', '-m', 'chore: night-shift CI health check'], { cwd: paths.repo });
        } else {
          await git(['fetch', '--quiet', 'upstream', `pull/${job.upstreamPr}/head`], { cwd: paths.repo });
          await git(['checkout', '--quiet', '-B', branch, `origin/${target.defaultBranch}`], { cwd: paths.repo });
          await git(['merge', '--no-edit', 'FETCH_HEAD'], { cwd: paths.repo });
        }
        sha = (await git(['rev-parse', 'HEAD'], { cwd: paths.repo })).stdout.trim();
        await git(['push', '--quiet', 'origin', branch], { cwd: paths.repo });
        logger('prep', `${target.name}: pushed ${branch} at ${short(sha)} (demo, local branch)`);
      }
      logger('prep', `${target.name}: ${reused ? 'reusing' : 'opened'} draft PR #${prNumber} for ${branch} (demo: no GitHub)`);
      return { status: 'ready', branch, baseRef: target.defaultBranch, headSha: sha, pr: { number: prNumber, url: null } };
    },

    waitForCi: (job, sha) => demoCi(sha),

    rerun: async () => ({ ok: false, reason: 'demo CI has nothing to re-run' }),

    async fix(job) {
      await pause();
      const what = job.base === true ? 'base' : String(job.upstreamPr);
      return runAttempt(target, what, {
        git,
        gh: demoGh,
        logger,
        cloneDir: paths.repo,
        workRoot: paths.work,
        ...(tirion ? { tirion } : {}),
      });
    },

    // The real Reviewer: a second, read-only Tirion session on the Fixer's commit,
    // between the local tests and the gate (the workflow's review step).
    async review(job, state) {
      await pause();
      return review(job, {
        target,
        git,
        gh: demoGh,
        logger,
        state,
        statePath: jobStatePath(job),
        cloneDir: paths.repo,
        workRoot: paths.work,
        ...(tirion ? { tirion } : {}),
      });
    },

    async gate(job, ci) {
      await pause();
      const label = `${target.name}#${job.upstreamPr}`;
      const branch = `night-shift/pr-${job.upstreamPr}`;
      await git(['fetch', '--quiet', 'origin'], { cwd: paths.repo });
      const head = (await git(['rev-parse', `origin/${branch}`], { cwd: paths.repo })).stdout.trim();
      const fromRef = `origin/${target.defaultBranch}`;
      const tip = await prepTip(git, paths.repo, fromRef, head);
      const diff = (await git(['diff', '--no-color', '-M', '--unified=0', tip, head], { cwd: paths.repo })).stdout;
      const policy = checkDiffPolicy({
        diff,
        before: await fileAt(git, paths.repo, tip, 'package.json'),
        after: await fileAt(git, paths.repo, head, 'package.json'),
        packages: job.packages ?? [],
        maxLines: maxDiffLines(),
      });
      const reasons = [...policy.reasons];
      if (ci?.conclusion !== 'success') reasons.push(`CI ${ci?.conclusion ?? 'has no result'} on \`${short(head)}\``);
      if (reasons.length > 0) {
        const status = policy.ok ? 'ci-failed' : 'policy-rejected';
        logger('gate', `${label}: ${status}: ${reasons.join('; ')}`);
        return { status, reasons, issues: [], prUrl: null, headSha: head };
      }
      logger('gate', `${label}: SonarQube: skipped in demo mode`);
      logger('gate', `${label}: passed, PR #2 is ready for review (demo: local branch ${branch})`);
      try {
        await rememberFix({
          repo: target.name,
          packages: job.packages ?? [],
          summary: policy.files.length > 0 ? `changed ${policy.files.join(', ')} in ${policy.changedLines} lines` : 'no code change needed',
          filesChanged: policy.files,
          prUrl: null,
          head,
          logger,
        });
      } catch (err) {
        logger('memory', `${label}: could not store the fix hint (${err.message}), going on`);
      }
      return { status: 'passed', reasons: [], issues: [], prUrl: null, headSha: head };
    },
  };
}

/**
 * Run the demo night: ensure the local repos exist, then the real runNight with
 * demoOps. Resolves the exit code (0 when the morning report is written).
 */
export async function runDemo(options = {}) {
  const logger = options.logger ?? log;
  const git = options.git ?? createGit({ token: '' });
  const root = options.root ?? demoRootDir();
  const paths = await ensureDemoRepos({ root, git });
  const ops = demoOps({
    paths,
    git,
    logger,
    pauseMs: options.pauseMs ?? stepDelayMs(),
    tirion: options.tirion ?? tirionOptions(),
  });
  const now = options.now ?? Date.now;
  return runNight({
    targets: [DEMO_TARGET],
    ops,
    logger,
    now,
    sleep: options.sleep,
    shiftEndAt: options.shiftEndAt ?? now() + SHIFT_MS,
    stopWhenIdle: true,
    retry: options.retry,
    ...(options.shiftId ? { shiftId: options.shiftId } : {}),
    ...(options.shouldStop ? { shouldStop: options.shouldStop } : {}),
    ...(options.endTime ? { endTime: options.endTime } : {}),
    ...(options.control ? { control: options.control } : {}),
    ...(options.startedAt !== undefined ? { startedAt: options.startedAt } : {}),
    reporter: async (args) => report({ ...args, repoNames: [DEMO_TARGET.name], demo: true }),
  });
}

/**
 * Before a crew demo shift: a new shift (night.json has another shiftId) gets a
 * fresh demo, so every Discord `start` runs the demo job again; the same shift
 * (crew restarted after a kill) keeps everything and resumes from its
 * checkpoint. Only for crew's own folder (state-demo/crew): every entry there
 * but crew.json and runs/ (earlier reports) is removed. Resolves true when it reset.
 *
 * It deletes only inside state-demo/: when stateDir() is anywhere else (state/,
 * or whatever NIGHT_SHIFT_STATE_DIR says) it throws and deletes nothing. Tests
 * pass a temp folder explicitly as `dir`.
 */
export async function prepareDemoShift(shiftId, { keep = ['crew.json', 'runs'], dir: explicitDir = undefined } = {}) {
  const dir = explicitDir === undefined ? stateDir() : path.resolve(explicitDir);
  if (explicitDir === undefined && !insideDemoState(dir)) {
    throw new Error(`refusing to reset the demo in ${dir}: the demo crew only deletes inside ${demoStateRoot()}`);
  }
  const meta = await readJson(path.join(dir, 'night.json'), null);
  if (meta?.shiftId === shiftId) return false;
  const { readdirSync } = await import('node:fs');
  let names = [];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const name of names) if (!keep.includes(name)) rmSync(path.join(dir, name), { recursive: true, force: true });
  return true;
}

/** state-demo/ in the project folder. */
export const demoStateRoot = () => path.resolve('state-demo');

/** True only for a folder strictly inside state-demo/ (case-insensitive on Windows). */
export function insideDemoState(dir, root = demoStateRoot()) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(root), norm(dir));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * The shift `npm run crew -- --demo` runs: the local demo job, same options as
 * crew's real shift. `resetDir` (tests only) is the folder prepareDemoShift may clear.
 */
export async function runDemoShift({ targets: _targets, shiftId, shiftEndAt, shouldStop, sleep: sleepFn, resetDir = undefined, ...rest } = {}) {
  await prepareDemoShift(shiftId, resetDir === undefined ? {} : { dir: resetDir });
  return runDemo({ shiftId, shiftEndAt, shouldStop, sleep: sleepFn, ...rest });
}

/** `npm run demo` / `night-shift demo`: state and logs live under state-demo/. */
export async function runDemoCli() {
  process.env.NIGHT_SHIFT_STATE_DIR ??= 'state-demo';
  process.env.NIGHT_SHIFT_RUNS_DIR ??= path.join('state-demo', 'runs');
  handleSignals();
  const code = await runDemo();
  if (code === 0) {
    const shiftDate = (await readJson(nightPath(), null))?.night ?? localDate();
    const reportFile = path.join(runsDir(), shiftDate, 'morning-report.md');
    console.log(`\nDemo done. Morning report: ${reportFile}`);
    console.log('Start "npm run demo" again to resume after Ctrl+C; delete state-demo/ to run the demo from scratch.');
  }
  return code;
}

async function main() {
  process.exitCode = await runDemoCli();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`demo: ${err.message}`);
    process.exitCode = 1;
  });
}
