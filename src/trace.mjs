// Trace each shift with Omega's traced() and withTraceSink(): each job is one
// span, each of its workflow steps a span inside it. The spans are appended to
// runs/<shift date>/trace.jsonl, one JSON object per line.
//
// Only ids and outcomes are recorded: job id, step, route or status, sha,
// duration, cost. traced() runs with captureInput off; its output is a small
// summary object built here, and the sink keeps only allow-listed fields of it, so no log text, code, prompt, token, environment value or user
// id can reach the file. A failed write is logged once and never stops a shift;
// the file is only ever appended to, so a restart adds to it.

import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { traced, withTraceSink } from '@future-agi/omega-sdk';

import './env.mjs'; // Omega's anonymous telemetry is off unless OMEGA_TELEMETRY is set.
import { log } from './log.mjs';

const FIELDS = ['jobId', 'step', 'route', 'status', 'sha', 'costUsd', 'resumed'];
const SHA = /^[0-9a-f]{7,40}$/i;
const ID = /^[\w.-]+#[\w.-]+(?:@[\w.-]+)?$/;

/** Only the allow-listed fields, each a short id, a status word, a sha or a number. */
function clean(output) {
  const out = {};
  if (!output || typeof output !== 'object') return out;
  for (const key of FIELDS) {
    const value = output[key];
    if (value === undefined) continue;
    if (value === null || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number') out[key] = Number.isFinite(value) ? value : null;
    else if (key === 'sha') out[key] = SHA.test(String(value)) ? String(value) : null;
    else if (key === 'jobId') out[key] = ID.test(String(value)) ? String(value) : null;
    else out[key] = /^[a-z_-]{1,40}$/.test(String(value)) ? String(value) : null;
  }
  return out;
}

/** A TraceSink that appends each span to `file`, one line each, in the order they end. */
export function fileTraceSink(file, { logger = log } = {}) {
  let queue = Promise.resolve();
  let warned = false;
  const write = async (line) => {
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, line, 'utf8');
    } catch (err) {
      if (!warned) {
        warned = true;
        logger('night', `could not write the trace to ${path.basename(file)} (${err?.code ?? err?.message ?? err}), going on without it`);
      }
    }
  };
  return {
    file,
    record(event) {
      try {
        const d = event?.data ?? {};
        const line = {
          ts: d.endTime ?? event?.timestamp ?? null,
          traceId: event?.traceId ?? null,
          spanId: d.spanId ?? null,
          parentSpanId: d.parentSpanId ?? null,
          name: typeof d.name === 'string' ? d.name : null,
          spanStatus: d.status ?? null,
          durationMs: typeof d.durationMs === 'number' ? Math.round(d.durationMs) : null,
          ...clean(d.attributes?.output),
        };
        queue = queue.then(() => write(`${JSON.stringify(line)}\n`));
      } catch {
        // a span that cannot be written never changes the shift
      }
      return queue;
    },
    /** Resolves once every span so far is written (tests). */
    flush: () => queue,
  };
}

/**
 * Run `run` as one span named `name`. The span records only `summarize(result)`
 * (allow-listed by the sink); a throw is recorded as status "error" with no
 * message, and rethrown. Without an active sink `run` simply runs.
 */
export async function traceSpan(name, run, summarize = () => ({})) {
  let result;
  let failure;
  let failed = false;
  const span = traced(
    async () => {
      try {
        result = await run();
      } catch (err) {
        failed = true;
        failure = err;
      }
      try {
        return failed ? { ...(await summarize(undefined)), status: 'error' } : await summarize(result);
      } catch {
        return failed ? { status: 'error' } : {};
      }
    },
    { name, kind: 'custom', captureInput: false },
  );
  await span();
  if (failed) throw failure;
  return result;
}

/** Run `run` with `sink` as the active trace sink (or as it is without one). */
export function withSink(sink, run) {
  return sink ? withTraceSink(sink, run) : run();
}
