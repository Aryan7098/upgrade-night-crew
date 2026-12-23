import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { EXCERPT_MAX_BYTES, excerptFromLog, rerunFailedJobs, waitForCi } from '../src/agents/ciwatch.mjs';
import { createGitHub } from '../src/github.mjs';
import { stubFetch } from './fixtures/stub-fetch.mjs';

const FORK = 'Aryan7098/barrelsby';
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const CHECKS = `/repos/${FORK}/commits/${SHA}/check-runs?per_page=100`;
const jobsOf = (runId) => `/repos/${FORK}/actions/runs/${runId}/jobs?filter=latest&per_page=100`;
const LOG_9 = `/repos/${FORK}/actions/jobs/9/logs`;
const ESC = String.fromCodePoint(27);

const checkRun = (id, status, conclusion, extra = {}) => ({
  id,
  name: `job ${id}`,
  status,
  conclusion,
  html_url: `https://github.com/${FORK}/actions/runs/111/job/${id}`,
  details_url: `https://github.com/${FORK}/actions/runs/111/job/${id}`,
  app: { slug: 'github-actions' },
  ...extra,
});
const job = (id, status, conclusion) => ({
  id,
  run_id: 111,
  name: `job ${id}`,
  status,
  conclusion,
  html_url: `https://github.com/${FORK}/actions/runs/111/job/${id}`,
});

const runOf = (runId) => `/repos/${FORK}/actions/runs/${runId}`;
const run = (id, status, attempt = 1) => ({ id, status, run_attempt: attempt });
const jobIn = (runId, id, status, conclusion) => ({ id, run_id: runId, name: `job ${id}`, status, conclusion, html_url: `https://github.com/${FORK}/actions/runs/${runId}/job/${id}` });

function setup(routes) {
  const stub = stubFetch(routes);
  const gh = createGitHub({ token: 'test-token', fetch: stub.fetch, logger: () => {} });
  let t = 0;
  const logs = [];
  const options = {
    gh,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    logger: (agent, message) => logs.push(`${agent} ${message}`),
  };
  return { options, calls: stub.calls, logs, elapsedMin: () => t / 60_000 };
}

describe('waitForCi', () => {
  it('returns no-ci when no check run appears within 5 minutes', async () => {
    const { options, logs, elapsedMin } = setup({ [CHECKS]: { body: { check_runs: [] } } });
    const result = await waitForCi(FORK, SHA, options);
    assert.deepEqual(result, { conclusion: 'no-ci', failedJobs: [], logExcerpt: '', runIds: [] });
    assert.equal(elapsedMin(), 5);
    assert.match(logs.at(-1), /^ci Aryan7098\/barrelsby@abcdef0: no CI ran: enable Actions on the fork$/);
  });

  it('polls every 30 s until done; success, neutral and skipped pass; other apps are ignored', async () => {
    const seen = [];
    const { options, elapsedMin } = setup({
      [CHECKS]: [
        { body: { check_runs: [checkRun(1, 'queued', null)] } },
        { body: { check_runs: [checkRun(1, 'in_progress', null)] } },
        {
          body: {
            check_runs: [
              checkRun(1, 'completed', 'success'),
              checkRun(2, 'completed', 'neutral'),
              checkRun(3, 'completed', 'skipped'),
              { id: 4, name: 'SonarCloud', status: 'completed', conclusion: 'failure', app: { slug: 'sonarqubecloud' } },
            ],
          },
        },
      ],
    });
    const result = await waitForCi(FORK, SHA, { ...options, onRunIds: (ids) => seen.push(ids) });
    assert.deepEqual(result, { conclusion: 'success', failedJobs: [], logExcerpt: '', runIds: [111] });
    assert.equal(elapsedMin(), 1);
    assert.deepEqual(seen, [[111]], 'run ids are reported once, as soon as they appear');
  });

  it('reports failed jobs with an excerpt of the first one', async () => {
    const { options } = setup({
      [CHECKS]: { body: { check_runs: [checkRun(8, 'completed', 'success'), checkRun(9, 'completed', 'cancelled')] } },
      [LOG_9]: { body: '2026-07-16T14:23:08.9Z setup\n2026-07-16T14:23:08.9Z ##[error]Cache service responded with 400\n' },
    });
    const result = await waitForCi(FORK, SHA, options);
    assert.equal(result.conclusion, 'failure');
    assert.deepEqual(result.failedJobs, [
      { name: 'job 9', jobId: 9, url: `https://github.com/${FORK}/actions/runs/111/job/9`, runId: 111 },
    ]);
    assert.equal(result.logExcerpt, 'setup\n##[error]Cache service responded with 400');
    assert.equal(result.allCancelled, true, 'the only red job was cancelled');
  });

  it('counts cancelled jobs apart in the log, but as failed in the result', async () => {
    const { options, logs } = setup({
      [CHECKS]: {
        body: {
          check_runs: [
            checkRun(6, 'completed', 'cancelled'),
            checkRun(9, 'completed', 'failure'),
            checkRun(7, 'completed', 'cancelled'),
            checkRun(8, 'completed', 'cancelled'),
          ],
        },
      },
      [LOG_9]: { body: '##[error]Cache service responded with 400\n' },
    });
    const result = await waitForCi(FORK, SHA, options);
    assert.equal(result.conclusion, 'failure');
    assert.equal(result.failedJobs.length, 4);
    assert.equal(result.logExcerpt, '##[error]Cache service responded with 400', 'the excerpt is the real failure');
    assert.equal(result.allCancelled, false, 'one job really failed');
    assert.equal(logs.at(-1), 'ci Aryan7098/barrelsby@abcdef0: 1 failed, 3 cancelled of 4 jobs (job 9)');
  });

  it('re-polls saved runIds instead of waiting for new check runs', async () => {
    const { options, calls, logs } = setup({
      [runOf(111)]: [{ body: run(111, 'in_progress') }, { body: run(111, 'completed') }],
      [jobsOf(111)]: [
        { body: { jobs: [job(9, 'in_progress', null)] } },
        { body: { jobs: [job(9, 'completed', 'failure')] } },
      ],
      [LOG_9]: { body: 'Error: boom\n##[error]Process completed with exit code 1.' },
    });
    const result = await waitForCi(FORK, SHA, { ...options, runIds: [111] });
    assert.equal(result.conclusion, 'failure');
    assert.deepEqual(result.runIds, [111]);
    assert.equal(result.failedJobs[0].jobId, 9);
    assert.ok(!calls.some((call) => call.key.includes('check-runs')), 'no new wait on the commit');
    assert.match(logs[0], /re-polling saved runs 111/);
  });

  it('times out after timeoutMin and keeps the run ids', async () => {
    const { options, elapsedMin } = setup({ [CHECKS]: { body: { check_runs: [checkRun(1, 'in_progress', null)] } } });
    const result = await waitForCi(FORK, SHA, { ...options, timeoutMin: 40 });
    assert.deepEqual(result, { conclusion: 'timeout', failedJobs: [], logExcerpt: '', runIds: [111] });
    assert.equal(elapsedMin(), 40);
  });

  it('rerunFailedJobs notes the attempt, saves it before the POST, posts once and waits for the new attempt', async () => {
    const saved = [];
    const { options, calls } = setup({
      [runOf(111)]: [{ body: run(111, 'completed', 1) }, { body: run(111, 'completed', 1) }, { body: run(111, 'queued', 2) }],
      [`/repos/${FORK}/actions/runs/111/rerun-failed-jobs`]: { status: 201 },
    });
    const result = await rerunFailedJobs(FORK, [111], { ...options, onBefore: (a) => saved.push({ a, posted: calls.some((c) => c.method === 'POST') }) });
    assert.deepEqual(result, { minAttempts: { 111: 2 } });
    assert.deepEqual(saved, [{ a: { 111: 1 }, posted: false }], 'saved before the POST');
    assert.deepEqual(
      calls.map((call) => [call.method, call.key]),
      [['GET', runOf(111)], ['POST', `/repos/${FORK}/actions/runs/111/rerun-failed-jobs`], ['GET', runOf(111)], ['GET', runOf(111)]],
    );
  });
});

describe('waitForCi after a re-run (client_js, 23 Dec)', () => {
  // Run 222: the finished 1-job changelog run. Run 333: the main CI run, re-run from attempt 1.
  const CHANGELOG = { [runOf(222)]: { body: run(222, 'completed', 1) }, [jobsOf(222)]: { body: { jobs: [jobIn(222, 1, 'completed', 'success')] } } };
  const matrix = (status, conclusion) => [jobIn(333, 5, status, conclusion), jobIn(333, 6, status, conclusion)];

  it('an empty job list, then queued, then passed: success only once the re-run finished, never "all 1 jobs passed"', async () => {
    const { options, logs, elapsedMin } = setup({
      ...CHANGELOG,
      [runOf(333)]: [{ body: run(333, 'queued', 2) }, { body: run(333, 'queued', 2) }, { body: run(333, 'completed', 2) }],
      [jobsOf(333)]: [{ body: { jobs: [] } }, { body: { jobs: matrix('queued', null) } }, { body: { jobs: matrix('completed', 'success') } }],
    });
    const result = await waitForCi(FORK, SHA, { ...options, runIds: [222, 333], minAttempts: { 333: 2 } });
    assert.equal(result.conclusion, 'success');
    assert.equal(elapsedMin(), 1, 'two polls of 30 s');
    assert.ok(!logs.some((l) => l.includes('all 1 jobs passed')), logs.join('\n'));
    assert.equal(logs.at(-1), 'ci Aryan7098/barrelsby@abcdef0: all 3 jobs passed');
  });

  it('the same, ending in a failure', async () => {
    const { options, logs } = setup({
      ...CHANGELOG,
      [runOf(333)]: [{ body: run(333, 'queued', 2) }, { body: run(333, 'in_progress', 2) }, { body: run(333, 'completed', 2) }],
      [jobsOf(333)]: [{ body: { jobs: [] } }, { body: { jobs: matrix('queued', null) } }, { body: { jobs: [jobIn(333, 5, 'completed', 'failure'), jobIn(333, 6, 'completed', 'success')] } }],
      [`/repos/${FORK}/actions/jobs/5/logs`]: { body: 'Error: boom\n##[error]Process completed with exit code 1.' },
    });
    const result = await waitForCi(FORK, SHA, { ...options, runIds: [222, 333], minAttempts: { 333: 2 } });
    assert.equal(result.conclusion, 'failure');
    assert.deepEqual(result.failedJobs.map((j) => j.jobId), [5]);
    assert.equal(logs.at(-1), 'ci Aryan7098/barrelsby@abcdef0: 1 failed of 3 jobs (job 5)');
  });

  it('GitHub still shows the old, finished attempt at first: it is never read as the result', async () => {
    const { options } = setup({
      ...CHANGELOG,
      [runOf(333)]: [{ body: run(333, 'completed', 1) }, { body: run(333, 'in_progress', 2) }, { body: run(333, 'completed', 2) }],
      [jobsOf(333)]: [{ body: { jobs: matrix('completed', 'cancelled') } }, { body: { jobs: matrix('in_progress', null) } }, { body: { jobs: matrix('completed', 'success') } }],
    });
    const result = await waitForCi(FORK, SHA, { ...options, runIds: [222, 333], minAttempts: { 333: 2 } });
    assert.equal(result.conclusion, 'success');
  });

  it('a run that stays empty until the timeout is a timeout, never a pass and never "no CI"', async () => {
    const { options, elapsedMin, logs } = setup({ ...CHANGELOG, [runOf(333)]: { body: run(333, 'queued', 2) }, [jobsOf(333)]: { body: { jobs: [] } } });
    const result = await waitForCi(FORK, SHA, { ...options, runIds: [222, 333], minAttempts: { 333: 2 }, timeoutMin: 40 });
    assert.equal(result.conclusion, 'timeout');
    assert.equal(elapsedMin(), 40);
    assert.ok(!logs.some((l) => /jobs passed|no CI ran/.test(l)), logs.join('\n'));
    // Completed on GitHub but with no jobs at all: still never a pass.
    const empty = setup({ [runOf(333)]: { body: run(333, 'completed', 1) }, [jobsOf(333)]: { body: { jobs: [] } } });
    assert.equal((await waitForCi(FORK, SHA, { ...empty.options, runIds: [333], timeoutMin: 5 })).conclusion, 'timeout');
  });

  it('a new attempt GitHub never shows is logged, and the wait that follows does not report success', async () => {
    const { options, logs } = setup({
      ...CHANGELOG,
      [runOf(333)]: { body: run(333, 'completed', 1) },
      [`/repos/${FORK}/actions/runs/333/rerun-failed-jobs`]: { status: 201 },
      [jobsOf(333)]: { body: { jobs: matrix('completed', 'success') } },
    });
    const { minAttempts } = await rerunFailedJobs(FORK, [333], options);
    assert.deepEqual(minAttempts, { 333: 2 });
    assert.match(logs.at(-1), /does not show the new attempt of run 333 after 60 s; the old result never counts/);
    const result = await waitForCi(FORK, SHA, { ...options, runIds: [222, 333], minAttempts, timeoutMin: 10 });
    assert.equal(result.conclusion, 'timeout');
  });

  it('a restart with saved run ids and attempts: a run already re-run is not posted again, and the wait counts the new attempt', async () => {
    const { options, calls } = setup({
      ...CHANGELOG,
      [runOf(333)]: [{ body: run(333, 'queued', 2) }, { body: run(333, 'queued', 2) }, { body: run(333, 'in_progress', 2) }, { body: run(333, 'completed', 2) }],
      [jobsOf(333)]: [{ body: { jobs: [] } }, { body: { jobs: matrix('completed', 'success') } }],
    });
    const { minAttempts } = await rerunFailedJobs(FORK, [333], { ...options, before: { 333: 1 } });
    assert.deepEqual(minAttempts, { 333: 2 });
    assert.ok(!calls.some((c) => c.method === 'POST'), 'not posted twice');
    const result = await waitForCi(FORK, SHA, { ...options, runIds: [222, 333], minAttempts });
    assert.equal(result.conclusion, 'success');
    // Saved, but killed before the POST: GitHub still shows the old attempt, so it is posted now.
    const fresh = setup({ [runOf(333)]: [{ body: run(333, 'completed', 1) }, { body: run(333, 'queued', 2) }], [`/repos/${FORK}/actions/runs/333/rerun-failed-jobs`]: { status: 201 } });
    await rerunFailedJobs(FORK, [333], { ...fresh.options, before: { 333: 1 } });
    assert.equal(fresh.calls.filter((c) => c.method === 'POST').length, 1);
  });
});

describe('excerptFromLog', () => {
  const stamp = '2026-09-27T11:49:21.3921000Z ';
  const numbered = (count) => Array.from({ length: count }, (_, i) => `${stamp}${ESC}[36mline ${i + 1}${ESC}[0m`);

  it('strips ANSI and timestamps and keeps the 80 lines before the first ##[error]', () => {
    const lines = numbered(150);
    lines.splice(120, 0, `${stamp}##[error]first`);
    lines.push(`${stamp}##[error]second`);
    const out = excerptFromLog(lines.join('\r\n')).split('\n');
    assert.equal(out.length, 81);
    assert.equal(out[0], 'line 41');
    assert.equal(out.at(-1), '##[error]first');
    assert.ok(!out.join('\n').includes(ESC) && !out.join('\n').includes('2026-'));
  });

  it('drops git progress lines and collapses repeats before the cap', () => {
    const log = [
      `${stamp}important context`,
      `${stamp}Receiving objects:  42% (420/1000), 1.2 MiB | 3 MiB/s`,
      `${stamp}Resolving deltas: 100% (300/300), done.`,
      `${stamp}remote: Counting objects:  12% (12/100)`,
      `${stamp}remote: Compressing objects: 100% (80/80), done.`,
      `${stamp}Counting objects: 5, done.`,
      `${stamp}Compressing objects: 100% (3/3), done.`,
      ...Array.from({ length: 200 }, () => `${stamp}npm warn deprecated ${'z'.repeat(80)}`),
      `${stamp}remote: Enumerating objects: 5, done.`,
      `${stamp}##[error]boom`,
    ].join('\n');
    assert.deepEqual(excerptFromLog(log).split('\n'), [
      'important context',
      `npm warn deprecated ${'z'.repeat(80)} [repeated 200 times]`,
      '##[error]boom',
    ]);
  });

  it('real barrelsby jest log: failing-test blocks, FAIL lines and summary, no logger noise', async () => {
    const raw = await readFile(new URL('./fixtures/logs/barrelsby-jest-failures.txt', import.meta.url), 'utf8');
    const out = excerptFromLog(raw);
    assert.ok(Buffer.byteLength(out) <= EXCERPT_MAX_BYTES);
    assert.ok(out.includes('expected buildFlatBarrel to be called twice'));
    assert.ok(out.includes('Tests:       8 failed, 72 passed, 80 total'));
    assert.ok(out.includes('Test Suites: 2 failed, 15 passed, 17 total'));
    assert.ok(out.includes('FAIL src/builder.test.ts') && out.includes('FAIL src/purge.test.ts'));
    assert.equal((out.match(/^ {2}● /gm) ?? []).length, 8, 'all 8 failing tests');
    assert.ok(out.endsWith('##[error]Process completed with exit code 1.'));
    assert.doesNotMatch(out, /⬤ {2}debug|✖ {2}error|_a\.forEach|PASS src\//);
  });

  it('a failing-test block keeps its title and first 25 lines; later blocks drop first under the cap', () => {
    const block = (n) => [`  ● suite › test ${n}`, '', `    Error: boom ${n}`, ...Array.from({ length: 40 }, (_, i) => `      ${n}-${i} ${'q'.repeat(60)}`)];
    const log = ['FAIL src/a.test.ts', ...Array.from({ length: 12 }, (_, n) => block(n)).flat(), 'Tests:       12 failed, 1 passed, 13 total', '##[error]Process completed with exit code 1.'];
    const out = excerptFromLog(log.join('\n'));
    assert.ok(Buffer.byteLength(out) <= EXCERPT_MAX_BYTES);
    // 25 lines after the title: the blank line, "Error: boom 0", then 0-0 .. 0-22.
    assert.ok(out.includes('0-22 ') && !out.includes('0-23 '), 'title + 25 lines');
    assert.ok(out.includes('Error: boom 0') && out.includes('● suite › test 11'), 'later blocks keep at least their title');
    assert.ok(out.includes('Tests:       12 failed') && out.endsWith('##[error]Process completed with exit code 1.'));
  });

  it('keeps the last 80 lines when there is no ##[error]', () => {
    const out = excerptFromLog(`${numbered(100).join('\n')}\n\n`).split('\n');
    assert.equal(out.length, 80);
    assert.deepEqual([out[0], out.at(-1)], ['line 21', 'line 100']);
  });

  it('caps the excerpt at 8 KB, keeping the error end', () => {
    const long = Array.from({ length: 80 }, (_, i) => `${i} ${'x'.repeat(300)}`);
    const out = excerptFromLog([...long, '##[error]boom'].join('\n'));
    assert.ok(Buffer.byteLength(out) <= EXCERPT_MAX_BYTES);
    assert.ok(out.endsWith('##[error]boom'));
    assert.ok(Buffer.byteLength(excerptFromLog('é'.repeat(9000))) <= EXCERPT_MAX_BYTES);
  });
});
