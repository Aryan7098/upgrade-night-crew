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
