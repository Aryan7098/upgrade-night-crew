// Omega's score of a night: four plain checks over runs/<folder>/results.json.
//
//   npm run score -- <folder>        e.g.  npm run score -- 2026-12-22/rebuilt
//
// It reads ONLY results.json (no .env, no token, no network), runs Omega's
// evaluate() with one example per job and writes eval.json next to it:
//
//   full_proof     (ready jobs)      CI passed on the final sha, the SonarQube gate passed on
//                                    that same sha, and the Reviewer approved that sha when
//                                    Tirion changed the code in the job
//   real_answer    (every job)       the last CI run ended with a real pass or fail, not only
//                                    cancelled jobs
//   explained      (jobs not ready)  there is a reason a person can understand
//   within_limits  (every job)       no more Tirion attempts than the limit
//
// A value that was not saved (null) is "not proven", never a pass.

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { evaluate } from '@future-agi/omega-sdk';

import './env.mjs'; // Omega's anonymous telemetry is off unless OMEGA_TELEMETRY is set (env.mjs).
import { runsDir } from './log.mjs';

export const EVALUATOR_KEYS = ['full_proof', 'real_answer', 'explained', 'within_limits'];
const short = (sha) => (sha ? String(sha).slice(0, 7) : 'unknown');
const pass = (comment) => ({ score: true, comment });
const failWith = (comment) => ({ score: false, comment });
const NOT_APPLICABLE = [];

/** CI passed, the gate passed and (after a Tirion change) the Reviewer approved, all on the final sha. */
function fullProof({ output: job }) {
  if (!job.ready) return NOT_APPLICABLE;
  const sha = job.headSha;
  if (!sha) return failWith('not proven: the final sha was not saved');
  if (job.ci?.conclusion !== 'success') return failWith(job.ci?.conclusion ? `CI on ${short(sha)} ended ${job.ci.conclusion}` : `not proven: no CI result saved for ${short(sha)}`);
  if (job.ci.sha !== sha) return failWith(`CI passed on ${short(job.ci.sha)}, not on the final ${short(sha)}`);
  if (job.gate?.status !== 'passed') return failWith(job.gate?.status ? `the SonarQube gate said ${job.gate.status}` : `not proven: no SonarQube gate result saved for ${short(sha)}`);
  if (job.gate.sha !== sha) return failWith(`the gate passed on ${short(job.gate.sha)}, not on the final ${short(sha)}`);
  if (job.tirionChanged === null) return failWith('not proven: unknown whether Tirion changed the code');
  if (job.tirionChanged) {
    if (job.review?.status !== 'approved') return failWith(job.review?.status ? `Tirion changed the code and the Reviewer said ${job.review.status}` : 'Tirion changed the code, and no Reviewer approval is saved');
    if (job.review.sha !== sha) return failWith(`the Reviewer approved ${short(job.review.sha)}, not the final ${short(sha)}`);
  }
  return pass(`CI, gate${job.tirionChanged ? ' and Reviewer' : ''} all on ${short(sha)}`);
}
fullProof.key = 'full_proof';

/** The last CI run had a real pass or fail, not only cancelled jobs. */
function realAnswer({ output: job }) {
  const ci = job.ci ?? {};
  if (ci.conclusion === 'success') return pass('CI passed');
  if (ci.conclusion === 'failure') {
    const failed = ci.jobs?.failed;
    if (failed === null || failed === undefined) return failWith('not proven: the CI job counts of the last run were not saved');
    if (failed > 0) return pass(`${failed} CI job${failed === 1 ? '' : 's'} really failed`);
    return failWith(`the last CI run only had cancelled jobs (${ci.jobs?.cancelled ?? '?'} cancelled), no test failed`);
  }
  if (ci.conclusion === 'no-ci') return failWith('no CI ran');
  if (ci.conclusion === 'timeout') return failWith('CI did not finish in time');
  return failWith('not proven: no CI result saved for the final sha');
}
realAnswer.key = 'real_answer';

/** A job that is not ready says why, in words a person can follow. */
function explained({ output: job }) {
  if (job.ready) return NOT_APPLICABLE;
  return typeof job.reason === 'string' && job.reason.trim() !== '' ? pass(job.reason) : failWith('no reason a person can understand was saved');
}
explained.key = 'explained';

/** No more Tirion attempts than the limit. */
function withinLimits({ output: job, example }) {
  const limit = example.metadata?.attemptLimit ?? null;
  if (job.attempts === null || job.attempts === undefined) return failWith('not proven: the number of attempts was not saved');
  if (limit === null) return failWith('not proven: the attempt limit was not saved');
  return job.attempts <= limit ? pass(`${job.attempts} of ${limit}`) : failWith(`${job.attempts} attempts, more than the limit of ${limit}`);
}
withinLimits.key = 'within_limits';

export const EVALUATORS = [fullProof, realAnswer, explained, withinLimits];

/** Score a results document ({attemptLimit, jobs}) with Omega's evaluate(). Resolves the eval document. */
export async function scoreResults(results) {
  const jobs = Array.isArray(results?.jobs) ? results.jobs : [];
  const run = await evaluate({
    name: `night-shift-${results?.night ?? 'night'}`,
    target: (input) => input,
    data: jobs.map((job) => ({ id: job.id, input: job, metadata: { attemptLimit: results?.attemptLimit ?? null } })),
    evaluators: EVALUATORS,
    concurrency: 8,
  });
  const rows = run.results.map((row) => {
    const scores = {};
    const why = {};
    for (const s of row.scores) {
      scores[s.key] = Number(s.score) === 1;
      if (s.comment) why[s.key] = s.comment;
    }
    // An evaluator that threw has proven nothing.
    for (const e of row.evaluatorErrors) {
      scores[e.evaluator] = false;
      why[e.evaluator] = `not proven: the check failed (${e.message})`;
    }
    if (row.error) for (const key of EVALUATOR_KEYS) if (!(key in scores)) [scores[key], why[key]] = [false, 'not proven: the job could not be read'];
    return { id: row.example.id, status: row.example.input?.status ?? null, scores, why };
  });
  const summary = Object.fromEntries(
    EVALUATOR_KEYS.map((key) => {
      const scored = rows.filter((r) => key in r.scores);
      return [key, { passed: scored.filter((r) => r.scores[key] === true).length, of: scored.length }];
    }),
  );
  const failures = rows.flatMap((r) => EVALUATOR_KEYS.filter((key) => r.scores[key] === false).map((key) => ({ id: r.id, evaluator: key, why: r.why[key] ?? '' })));
  return { night: results?.night ?? null, folder: results?.folder ?? null, evaluatedAt: run.startedAt, jobs: rows.length, summary, failures, results: rows };
}

/** The one line for the full report. */
export function scoreLine(doc) {
  const proof = doc.summary.full_proof;
  const real = doc.summary.real_answer;
  const proofText = proof.of === 0 ? 'no ready results to prove' : `${proof.passed} of ${proof.of} ready result${proof.of === 1 ? '' : 's'} ${proof.of === 1 ? 'has' : 'have'} full proof`;
  return `🎯 Omega's score: ${proofText}; ${real.passed} of ${real.of} job${real.of === 1 ? '' : 's'} ended with a real test answer.`;
}

/** A short table: the totals, then every job that failed an evaluator and why. */
export function formatScore(doc) {
  const lines = [scoreLine(doc), ''];
  lines.push('evaluator       passed');
  for (const key of EVALUATOR_KEYS) lines.push(`${key.padEnd(15)} ${doc.summary[key].passed} of ${doc.summary[key].of}`);
  lines.push('');
  if (doc.failures.length === 0) lines.push('No job failed an evaluator.');
  else {
    const width = Math.max(...doc.failures.map((f) => f.id.length));
    lines.push(`${'job'.padEnd(width)}  ${'evaluator'.padEnd(13)}  why`);
    for (const f of doc.failures) lines.push(`${f.id.padEnd(width)}  ${f.evaluator.padEnd(13)}  ${f.why}`);
  }
  return lines;
}

/** The folder of a night: a path to it, or a name under runs/. */
export function folderPath(folder, root = runsDir()) {
  if (existsSync(path.join(path.resolve(folder), 'results.json'))) return path.resolve(folder);
  return path.join(root, folder);
}

/** Read <folder>/results.json, score it, write <folder>/eval.json. Resolves the eval document. */
export async function scoreFolder(folder, { root = runsDir() } = {}) {
  const dir = folderPath(folder, root);
  const results = JSON.parse(await readFile(path.join(dir, 'results.json'), 'utf8'));
  const doc = await scoreResults(results);
  await writeFile(path.join(dir, 'eval.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return doc;
}

async function main(argv) {
  const folder = argv[0];
  if (!folder) throw new Error('usage: npm run score -- <folder under runs/>   (e.g. 2026-12-22/rebuilt)');
  const doc = await scoreFolder(folder);
  for (const line of formatScore(doc)) console.log(line);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`score: ${err.message}`);
    process.exitCode = 1;
  });
}
