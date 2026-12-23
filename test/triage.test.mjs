import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { excerptFromLog } from '../src/agents/ciwatch.mjs';
import { keyLine, triage } from '../src/agents/triage.mjs';

const failed = (name) => ({
  conclusion: 'failure',
  failedJobs: [{ name: 'test', jobId: 1, url: 'u', runId: 2 }],
  logExcerpt: excerptFromLog(readFileSync(new URL(`./fixtures/logs/${name}`, import.meta.url), 'utf8')),
  runIds: [2],
});
const barrelsby = failed('barrelsby-cache-400.txt');
const passportSaml = failed('passport-saml-require-esm.txt');
const barrelsbyJest = failed('barrelsby-jest-failures.txt');

describe('triage on real excerpts', () => {
  it('barrelsby "Cache service responded with 400" is flaky-infra the first time', () => {
    assert.deepEqual(triage(barrelsby), { class: 'flaky-infra', keyLine: 'Cache service responded with 400' });
  });

  it('... and base-broken when the base fails the same way', () => {
    assert.deepEqual(triage(barrelsby, failed('barrelsby-cache-400.txt')), {
      class: 'base-broken',
      keyLine: 'Cache service responded with 400',
    });
  });

  it('passport-saml ERR_REQUIRE_ESM is code-break, even with a broken base', () => {
    const result = triage(passportSaml);
    assert.equal(result.class, 'code-break');
    assert.match(
      result.keyLine,
      /^Error \[ERR_REQUIRE_ESM\]: require\(\) of ES Module .*\/mocha\/lib\/cli\/parse-args\.js/,
    );
    assert.equal(triage(passportSaml, barrelsby).class, 'code-break');
  });
});

describe('triage on test-runner failures', () => {
  it('barrelsby jest run: the key line is the first failing test, its assertion and the summary', () => {
    assert.deepEqual(triage(barrelsbyJest), {
      class: 'code-break',
      keyLine:
        'builder/builder module has a › buildBarrels function that › uses the structure option and › ' +
        'should use the flat builder if in flat mode: ' +
        'AssertError: expected buildFlatBarrel to be called twice but was called once ' +
        '[Tests: 8 failed, 72 passed, 80 total]',
    });
    assert.doesNotMatch(triage(barrelsbyJest).keyLine, /_a\.forEach/, 'not the logger line the tests print');
  });

  it('mocha: title lines + first error + "N failing"', () => {
    const log = [
      '  12 passing (2s)',
      '  1 failing',
      '',
      '  1) SAML',
      '       validatePostResponse',
      '         rejects an expired assertion:',
      '     AssertionError: expected [Function] to throw an error',
      '      at Context.<anonymous> (test/saml.spec.ts:10:5)',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    assert.equal(
      keyLine(log),
      'SAML › validatePostResponse › rejects an expired assertion: AssertionError: expected [Function] to throw an error [1 failing]',
    );
  });

  it('logger lines never become the key line', () => {
    assert.equal(
      keyLine('✖  error     TypeError: _a.forEach is not a function\nnpm error code ERESOLVE\n##[error]Process completed with exit code 1.'),
      'npm error code ERESOLVE',
    );
  });
});

describe('triage rules', () => {
  const ci = (logExcerpt) => ({ conclusion: 'failure', failedJobs: [], logExcerpt, runIds: [] });

  it('passes success, no-ci and timeout through', () => {
    assert.deepEqual(triage({ conclusion: 'success' }), { class: 'passing', keyLine: '' });
    assert.equal(triage({ conclusion: 'no-ci' }).class, 'no-ci');
    assert.equal(triage({ conclusion: 'timeout' }).class, 'timeout');
  });

  it('spots network and runner errors', () => {
    for (const line of [
      'npm error code ETIMEDOUT',
      'Error: read ECONNRESET',
      'getaddrinfo EAI_AGAIN registry.npmjs.org',
      'npm error 503 Service Unavailable - GET https://registry.npmjs.org/x',
      'API rate limit exceeded for installation',
    ]) {
      assert.equal(triage(ci(`${line}\n##[error]Process completed with exit code 1.`)).class, 'flaky-infra', line);
    }
  });

  it('"The operation was canceled" is flaky only without a test failure', () => {
    assert.equal(triage(ci('##[error]The operation was canceled.')).class, 'flaky-infra');
    assert.equal(triage(ci('  3 failing\n##[error]The operation was canceled.')).class, 'code-break');
  });

  it('only cancelled jobs are ci-cancelled, never a code break; a real failure beside them is not', () => {
    assert.deepEqual(triage({ ...ci(''), allCancelled: true }), { class: 'ci-cancelled', keyLine: 'GitHub cancelled the CI jobs (no runner)' });
    const broken = ci('TypeError: x is not a function\n##[error]Process completed with exit code 1.');
    assert.equal(triage({ ...broken, allCancelled: false }).class, 'code-break');
    assert.equal(triage({ ...broken, allCancelled: true }, broken).class, 'ci-cancelled', 'not base-broken either');
  });

  it('a generic exit-code line never makes two failures "the same"', () => {
    const generic = ci('##[error]Process completed with exit code 1.');
    assert.equal(triage(generic, generic).class, 'code-break');
  });

  it('keyLine prefers a specific error over the generic exit line', () => {
    assert.equal(keyLine('npm error code ERESOLVE\n##[error]Process completed with exit code 1.'), 'npm error code ERESOLVE');
    assert.equal(keyLine('##[error]Process completed with exit code 2.'), 'Process completed with exit code 2.');
    assert.equal(keyLine(''), '');
  });
});
