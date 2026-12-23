import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ciJobCounts, computeFacts, report } from '../src/agents/reporter.mjs';
import { formatScore, scoreFolder, scoreLine, scoreResults } from '../src/score.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const scoreScript = fileURLToPath(new URL('../src/score.mjs', import.meta.url));

/** A results.json job; `over` replaces fields. */
const job = (over = {}) => ({
  id: 'demo#1@ccccccc',
  kind: 'upgrade',
  status: 'passed',
  ready: true,
  reason: null,
  attempts: 1,
  tirionChanged: true,
  headSha: SHA,
  ci: { conclusion: 'success', sha: SHA, jobs: { passed: 4, failed: 0, cancelled: 0, total: 4 } },
  review: { status: 'approved', sha: SHA },
  gate: { status: 'passed', sha: SHA },
  costUsd: 0.4,
  ...over,
});
const doc = (jobs, attemptLimit = 3) => ({ night: '2026-12-22', folder: '2026-12-22', attemptLimit, jobs });
const failed = (d, id, key) => d.failures.find((f) => f.id === id && f.evaluator === key);

describe("Omega's score (evaluate)", () => {
  it('a ready job with CI, gate and Reviewer on the final sha has full proof; every evaluator passes', async () => {
    const d = await scoreResults(doc([job()]));
    assert.deepEqual(d.results[0].scores, { full_proof: true, real_answer: true, within_limits: true });
    assert.deepEqual(d.failures, []);
    assert.equal(scoreLine(d), "🎯 Omega's score: 1 of 1 ready result has full proof; 1 of 1 job ended with a real test answer.");
  });

  it('a ready job whose gate passed on a different sha fails full_proof', async () => {
    const d = await scoreResults(doc([job({ gate: { status: 'passed', sha: OTHER } })]));
    assert.equal(d.results[0].scores.full_proof, false);
    assert.match(failed(d, 'demo#1@ccccccc', 'full_proof').why, /the gate passed on bbbbbbb, not on the final aaaaaaa/);
  });

  it('a Tirion change needs the Reviewer on the same sha; a change Tirion did not make does not', async () => {
    const reviewedOld = await scoreResults(doc([job({ review: { status: 'approved', sha: OTHER } })]));
    assert.match(failed(reviewedOld, 'demo#1@ccccccc', 'full_proof').why, /approved bbbbbbb, not the final/);
    const noReview = await scoreResults(doc([job({ review: { status: null, sha: null } })]));
    assert.match(failed(noReview, 'demo#1@ccccccc', 'full_proof').why, /no Reviewer approval is saved/);
    const green = await scoreResults(doc([job({ tirionChanged: false, attempts: 0, review: { status: null, sha: null } })]));
    assert.equal(green.results[0].scores.full_proof, true);
  });

  it('a job whose last CI run only had cancelled jobs has no real answer; a real failure beside cancelled jobs has one', async () => {
    const cancelled = job({ id: 'x#2@a', status: 'gave-up', ready: false, reason: 'ended with cancelled CI jobs, no test failed', ci: { conclusion: 'failure', sha: SHA, jobs: { passed: 12, failed: 0, cancelled: 2, total: 14 } } });
    const real = job({ id: 'x#3@a', status: 'gave-up', ready: false, reason: "still failed CI after Tirion's tries", ci: { conclusion: 'failure', sha: SHA, jobs: { passed: 13, failed: 1, cancelled: 2, total: 16 } } });
    const d = await scoreResults(doc([cancelled, real]));
    assert.equal(d.results[0].scores.real_answer, false);
    assert.match(failed(d, 'x#2@a', 'real_answer').why, /only had cancelled jobs \(2 cancelled\)/);
    assert.equal(d.results[1].scores.real_answer, true);
    assert.ok(!('full_proof' in d.results[0].scores), 'full_proof is only for ready jobs');
    assert.equal(d.results[0].scores.explained, true);
  });

  it('missing values are "not proven", never a pass', async () => {
    const empty = job({ headSha: null, ci: { conclusion: null, sha: null, jobs: { passed: null, failed: null, cancelled: null, total: null } }, gate: { status: null, sha: null }, attempts: null });
    const noCounts = job({ id: 'x#4@a', status: 'gave-up', ready: false, reason: null, ci: { conclusion: 'failure', sha: SHA, jobs: { passed: null, failed: null, cancelled: null, total: null } } });
    const d = await scoreResults(doc([empty, noCounts], null));
    assert.deepEqual(d.results[0].scores, { full_proof: false, real_answer: false, within_limits: false });
    assert.match(failed(d, 'demo#1@ccccccc', 'full_proof').why, /^not proven: the final sha was not saved/);
    assert.match(failed(d, 'demo#1@ccccccc', 'within_limits').why, /^not proven/);
    assert.match(failed(d, 'x#4@a', 'real_answer').why, /^not proven: the CI job counts/);
    assert.match(failed(d, 'x#4@a', 'explained').why, /no reason a person can understand/);
    assert.match(failed(d, 'x#4@a', 'within_limits').why, /not proven: the attempt limit was not saved/);
  });

  it('more attempts than the limit fail within_limits', async () => {
    const d = await scoreResults(doc([job({ attempts: 4 })], 3));
    assert.match(failed(d, 'demo#1@ccccccc', 'within_limits').why, /4 attempts, more than the limit of 3/);
  });

  it('a night with nothing ready: no full_proof scores, the line says so, the table names every failure', async () => {
    const d = await scoreResults(doc([job({ status: 'gave-up', ready: false, reason: 'needed files outside the allowed folders' })]));
    assert.deepEqual(d.summary.full_proof, { passed: 0, of: 0 });
    assert.equal(scoreLine(d), "🎯 Omega's score: no ready results to prove; 1 of 1 job ended with a real test answer.");
    const empty = await scoreResults(doc([]));
    assert.match(formatScore(empty).join('\n'), /No job failed an evaluator\./);
    const table = formatScore(await scoreResults(doc([job({ gate: { status: 'waiting', sha: SHA } })]))).join('\n');
    assert.match(table, /demo#1@ccccccc\s+full_proof\s+the SonarQube gate said waiting/);
  });

  it('ciJobCounts reads the last CI line of the final sha only', () => {
    const ev = (message) => ({ ts: '2026-12-22T22:00:00.000Z', agent: 'ci', message });
    const events = [ev('me/demo@aaaaaaa: watching runs 1'), ev('me/demo@aaaaaaa: 2 failed, 10 cancelled of 16 jobs (x)'), ev('me/demo@bbbbbbb: all 4 jobs passed')];
    assert.deepEqual(ciJobCounts('demo', SHA, events), { passed: 4, failed: 2, cancelled: 10, total: 16 });
    assert.deepEqual(ciJobCounts('demo', OTHER, events), { passed: 4, failed: 0, cancelled: 0, total: 4 });
    assert.deepEqual(ciJobCounts('demo', 'c'.repeat(40), events), { passed: null, failed: null, cancelled: null, total: null });
  });
});

describe('results.json and eval.json from a shift', () => {
  let tmp;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'night-crew-score-'));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp, 'state');
    mkdirSync(path.join(tmp, 'state'), { recursive: true });
  });
  afterEach(() => {
    delete process.env.NIGHT_SHIFT_STATE_DIR;
    rmSync(tmp, { recursive: true, force: true });
  });

  const SECRET = 'fake-secret-value-for-score-tests-0123';
  const USER = '902135675573391400';
  const NIGHT = '2026-12-22';
  const at = (hhmm) => `${NIGHT}T${hhmm}:00.000Z`;
  const ledger = [
    { id: 'demo#1@ccccccc', status: 'passed', reason: '', prUrl: 'https://github.com/me/demo/pull/2', night: NIGHT, at: at('22:40') },
    { id: 'demo#2@ddddddd', status: 'gave-up', reason: `still failing after 3 Tirion attempts: TypeError: token ${SECRET} leaked`, night: NIGHT, at: at('23:10') },
  ];
  const states = {
    'demo#1': { name: 'demo', upstreamPr: 1, headSha: SHA, ci: { conclusion: 'success', headSha: SHA, logExcerpt: `${SECRET} in the log` }, gate: { status: 'passed', headSha: OTHER, at: at('22:39') }, review: { status: 'approved', sha: SHA, at: at('22:38') }, attempts: [{ status: 'pushed', costUsd: 0.3, at: at('22:30'), summary: 'I changed src/a.js' }] },
    'demo#2': { name: 'demo', upstreamPr: 2, headSha: OTHER, keyLine: `TypeError: ${SECRET}`, ci: { conclusion: 'failure', headSha: OTHER, logExcerpt: 'AssertionError: secret test output' }, attempts: [1, 2, 3].map((n) => ({ status: 'pushed', costUsd: 0.2, at: at('23:00'), summary: `prompt ${n}` })) },
  };
  const logEvents = [
    { ts: at('22:00'), agent: 'crew', message: `start from user ${USER}` },
    { ts: at('22:20'), agent: 'ci', message: 'me/demo@aaaaaaa: all 4 jobs passed' },
    { ts: at('23:05'), agent: 'ci', message: 'me/demo@bbbbbbb: 1 failed, 2 cancelled of 8 jobs (test)' },
  ];
  const base = () => ({ night: NIGHT, date: NIGHT, folder: NIGHT, runsDir: path.join(tmp, 'runs'), ledger, logEvents, states, queue: [], repoNames: ['demo'], learned: { fixes: [], lessons: [] }, generate: null, publish: false, attemptLimit: 3, logger: () => {} });

  it('the report writes results.json and eval.json and shows the score line in markdown and HTML, not in Discord', async () => {
    const facts = await report(base());
    const dir = path.join(tmp, 'runs', NIGHT);
    const results = JSON.parse(readFileSync(path.join(dir, 'results.json'), 'utf8'));
    assert.equal(results.attemptLimit, 3);
    assert.deepEqual(results.jobs.map((j) => [j.id, j.status, j.attempts, j.costUsd]), [['demo#1@ccccccc', 'passed', 1, 0.3], ['demo#2@ddddddd', 'gave-up', 3, 0.6]]);
    assert.deepEqual(results.jobs[1].ci, { conclusion: 'failure', sha: OTHER, jobs: { passed: 5, failed: 1, cancelled: 2, total: 8 } });
    assert.equal(results.jobs[1].reason, "still failed CI after Tirion's tries");
    const evalDoc = JSON.parse(readFileSync(path.join(dir, 'eval.json'), 'utf8'));
    assert.match(failed(evalDoc, 'demo#1@ccccccc', 'full_proof').why, /gate passed on bbbbbbb/);
    const line = "🎯 Omega's score: 0 of 1 ready result has full proof; 2 of 2 jobs ended with a real test answer.";
    assert.equal(facts.omegaScore, line);
    assert.ok(readFileSync(path.join(dir, 'morning-report.md'), 'utf8').includes(`\n${line}\n`));
    assert.ok(readFileSync(path.join(dir, 'morning-report.html'), 'utf8').includes(`<p class="score">Omega&#39;s score: 0 of 1 ready result has full proof;`));
    const { renderDiscordReport } = await import('../src/crew.mjs');
    assert.ok(!renderDiscordReport(facts).includes('Omega'));
  });

  it('no secret, log text, prompt or user id reaches results.json or eval.json', async () => {
    await report(base());
    for (const file of ['results.json', 'eval.json']) {
      const text = readFileSync(path.join(tmp, 'runs', NIGHT, file), 'utf8');
      for (const bad of [SECRET, USER, 'TypeError', 'AssertionError', 'logExcerpt', 'leaked', 'prompt', 'src/a.js', 'secret test output']) assert.ok(!text.includes(bad), `${file} has ${bad}`);
    }
  });

  it('a score that fails is logged and the report is still written', async () => {
    const logs = [];
    const facts = await report({ ...base(), scoreFolder: async () => { throw new Error('evaluate broke'); }, logger: (a, m) => logs.push(`${a} ${m}`) });
    assert.ok(existsSync(path.join(tmp, 'runs', NIGHT, 'morning-report.md')));
    assert.equal(facts.omegaScore, undefined);
    assert.ok(logs.some((l) => l.includes('could not score the night with Omega (evaluate broke)')), logs.join('\n'));
    assert.ok(!readFileSync(path.join(tmp, 'runs', NIGHT, 'morning-report.md'), 'utf8').includes('Omega'));
  });

  it('npm run score reads only results.json: no .env, no token, run from another folder', async () => {
    await report(base());
    rmSync(path.join(tmp, 'runs', NIGHT, 'eval.json'));
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '' };
    const res = spawnSync(process.execPath, [scoreScript, path.join(tmp, 'runs', NIGHT)], { cwd: tmp, env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Omega's score: 0 of 1 ready result has full proof/);
    assert.match(res.stdout, /demo#1@ccccccc\s+full_proof/);
    assert.ok(existsSync(path.join(tmp, 'runs', NIGHT, 'eval.json')));
    const missing = spawnSync(process.execPath, [scoreScript, 'nope'], { cwd: tmp, env, encoding: 'utf8' });
    assert.notEqual(missing.status, 0);
  });

  it('a value that was not saved is null in results.json', () => {
    const facts = computeFacts({ night: NIGHT, date: NIGHT, ledger: [{ id: 'demo#9@eeeeeee', status: 'gave-up', reason: 'I made no changes.', night: NIGHT, at: at('23:00') }], logEvents: [], states: {} });
    assert.deepEqual(facts.results[0], {
      id: 'demo#9@eeeeeee',
      kind: 'upgrade',
      status: 'gave-up',
      ready: false,
      reason: null,
      attempts: null,
      tirionChanged: null,
      headSha: null,
      ci: { conclusion: null, sha: null, jobs: { passed: null, failed: null, cancelled: null, total: null } },
      review: { status: null, sha: null },
      gate: { status: null, sha: null },
      costUsd: null,
    });
  });

  it('scoreFolder takes a folder name under runs/', async () => {
    const root = path.join(tmp, 'runs');
    mkdirSync(path.join(root, 'n1'), { recursive: true });
    writeFileSync(path.join(root, 'n1', 'results.json'), JSON.stringify(doc([job()])));
    const d = await scoreFolder('n1', { root });
    assert.equal(d.summary.full_proof.passed, 1);
  });
});
