// Small GitHub REST helper on fetch.
//
// - Sends GITHUB_TOKEN as a bearer header, never in a URL, and only to
//   https://api.github.com. Error and log messages carry the method and path
//   only, with any token text redacted.
// - getAll() follows the Link header's rel="next" pages.
// - 403/429 rate limits back off and retry: Retry-After first, then
//   x-ratelimit-reset when x-ratelimit-remaining is 0, else exponential backoff
//   (secondary limits). A plain 403 (no permission) fails at once.

import { log } from './log.mjs';

export const API_ORIGIN = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const USER_AGENT = 'upgrade-night-crew';
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_MAX_WAIT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_PAGES = 100;
const BASE_BACKOFF_MS = 1000;
const SECONDARY_MIN_BACKOFF_MS = 60 * 1000;
const RESET_MARGIN_MS = 1000;

export class GitHubError extends Error {
  constructor(method, where, status, detail) {
    super(`GitHub ${method} ${where} failed: ${status} ${detail}`.trim());
    this.name = 'GitHubError';
    this.method = method;
    this.path = where;
    this.status = status;
  }
}

/** The rel="next" URL from a Link header, or null. */
export function nextLink(header) {
  if (!header) return null;
  for (const part of header.split(',')) {
    if (!part.includes('rel="next"')) continue;
    const start = part.indexOf('<');
    const end = part.indexOf('>', start + 1);
    if (start !== -1 && end > start + 1 && part.slice(end + 1).trimStart().startsWith(';')) return part.slice(start + 1, end);
  }
  return null;
}

function retryAfterMs(value, nowMs) {
  if (value === null || value.trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}

function resetMs(headers, nowMs) {
  if (headers.get('x-ratelimit-remaining') !== '0') return null;
  const reset = Number(headers.get('x-ratelimit-reset'));
  if (!headers.get('x-ratelimit-reset') || !Number.isFinite(reset)) return null;
  return Math.max(0, reset * 1000 - nowMs) + RESET_MARGIN_MS;
}

/**
 * How long to wait before retrying a failed response, or null when the
 * failure is not a rate limit (and must not be retried).
 */
export function rateLimitDelay({ status, headers, text = '', attempt = 0, nowMs = Date.now() }) {
  if (status !== 403 && status !== 429) return null;
  const fromRetryAfter = retryAfterMs(headers.get('retry-after'), nowMs);
  if (fromRetryAfter !== null) return fromRetryAfter;
  const fromReset = resetMs(headers, nowMs);
  if (fromReset !== null) return fromReset;
  const backoff = BASE_BACKOFF_MS * 2 ** attempt;
  if (status === 429) return backoff;
  // A 403 without rate-limit headers is a secondary limit only if it says so.
  if (/rate limit/i.test(text)) return Math.max(backoff, SECONDARY_MIN_BACKOFF_MS);
  return null;
}

function errorDetail(text) {
  try {
    const message = JSON.parse(text)?.message;
    if (typeof message === 'string') return message;
  } catch {
    // not JSON; fall through to the raw text
  }
  return text.slice(0, 200);
}

function parseBody(text) {
  return text === '' ? null : JSON.parse(text);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Create a client. Every option has a default; tests pass fetch/sleep/now.
 * @returns {{request, get, getAll, post, patch}}
 */
export function createGitHub({
  token = process.env.GITHUB_TOKEN,
  fetch: fetchImpl = (...args) => globalThis.fetch(...args),
  sleep = defaultSleep,
  now = Date.now,
  logger = log,
  maxRetries = DEFAULT_MAX_RETRIES,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
} = {}) {
  const redact = (text) => (token ? String(text).split(token).join('***') : String(text));

  function resolveUrl(pathOrUrl) {
    const url = new URL(pathOrUrl, API_ORIGIN);
    if (url.origin !== API_ORIGIN || url.username || url.password) {
      throw new Error(`refusing to call ${redact(url.origin)}: only ${API_ORIGIN} gets the token`);
    }
    return url;
  }

  function headersFor(hasBody) {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': USER_AGENT,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (hasBody) headers['Content-Type'] = 'application/json';
    return headers;
  }

  /**
   * One call with rate-limit retries. Resolves to {status, data, headers}.
   * With {raw: true}, data is the response text instead of parsed JSON.
   */
  async function request(method, pathOrUrl, body = undefined, { raw = false } = {}) {
    const url = resolveUrl(pathOrUrl);
    const where = redact(url.pathname + url.search);
    const init = { method, headers: headersFor(body !== undefined) };
    if (body !== undefined) init.body = JSON.stringify(body);
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url.href, init);
      const text = await res.text();
      if (res.ok) return { status: res.status, data: raw ? text : parseBody(text), headers: res.headers };
      const delay = rateLimitDelay({ status: res.status, headers: res.headers, text, attempt, nowMs: now() });
      if (delay === null || attempt >= maxRetries) {
        throw new GitHubError(method, where, res.status, redact(errorDetail(text)));
      }
      const wait = Math.min(delay, maxWaitMs);
      logger(
        'github',
        `rate limited on ${method} ${where}, waiting ${Math.ceil(wait / 1000)}s (retry ${attempt + 1} of ${maxRetries})`,
      );
      await sleep(wait);
    }
  }

  return {
    request,
    get: async (path) => (await request('GET', path)).data,
    /** GET a text resource such as a job log (fetch follows the redirect). */
    getText: async (path) => (await request('GET', path, undefined, { raw: true })).data,
    post: async (path, body) => (await request('POST', path, body ?? {})).data,
    patch: async (path, body) => (await request('PATCH', path, body ?? {})).data,
    /**
     * GET every page. `key` names the array in an object response
     * (e.g. "check_runs"); without it the response must be an array.
     */
    async getAll(path, { key = undefined, maxPages = DEFAULT_MAX_PAGES } = {}) {
      const items = [];
      let next = path;
      for (let page = 0; next && page < maxPages; page++) {
        const { data, headers } = await request('GET', next);
        const list = key ? data?.[key] : data;
        if (!Array.isArray(list)) {
          const what = key ? `"${key}"` : 'the response';
          throw new TypeError(`expected a list in ${what} from GET ${redact(path)}`);
        }
        items.push(...list);
        next = nextLink(headers.get('link'));
      }
      return items;
    },
  };
}
