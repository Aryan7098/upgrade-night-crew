// Small SonarQube Cloud Web API client on fetch. SONAR_TOKEN goes in a bearer
// header only (never in a URL or a log); without a token, public projects are
// read anonymously.

export const SONAR_ORIGIN = 'https://sonarcloud.io';

/** get(path) resolves {status, data, text}; data is parsed JSON or null. A network error throws. */
export function createSonar({ token = process.env.SONAR_TOKEN, fetch: fetchImpl = (...args) => globalThis.fetch(...args) } = {}) {
  const headers = { Accept: 'application/json', 'User-Agent': 'upgrade-night-crew' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return {
    async get(path) {
      const res = await fetchImpl(new URL(path, SONAR_ORIGIN).href, { method: 'GET', headers });
      const text = await res.text();
      let data = null;
      try {
        data = text === '' ? null : JSON.parse(text);
      } catch {
        // not JSON; keep the text
      }
      return { status: res.status, data, text };
    },
  };
}

/** A Sonar issue from /api/issues/search as {rule, severity, type, message, file, line}. */
export function toIssue(issue, projectKey) {
  const component = String(issue?.component ?? '');
  return {
    rule: issue?.rule ?? '',
    severity: issue?.severity ?? issue?.impacts?.[0]?.severity ?? '',
    type: issue?.type ?? '',
    message: String(issue?.message ?? ''),
    file: component.startsWith(`${projectKey}:`) ? component.slice(projectKey.length + 1) : component,
    line: issue?.line ?? null,
  };
}

/** One readable line: "src/a.ts:12 Remove this unused import (typescript:S1128)". */
export function formatIssue(issue) {
  if (typeof issue === 'string') return issue;
  const where = issue?.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''} ` : '';
  const rule = issue?.rule ? ` (${issue.rule})` : '';
  return `${where}${issue?.message ?? JSON.stringify(issue)}${rule}`;
}

const COMPARATORS = { LT: 'at least', GT: 'at most' };

/** A failing quality-gate condition as a sentence. */
export function formatCondition(condition) {
  const wants = COMPARATORS[condition?.comparator] ?? condition?.comparator ?? '';
  return `${condition?.metricKey} is ${condition?.actualValue}, the gate wants ${wants} ${condition?.errorThreshold}`.trim();
}
