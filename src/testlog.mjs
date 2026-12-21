// Test-runner aware reading of a CI log (jest and mocha).
//
// Jest prints "FAIL <file>", then one block per failing test headed
// "  ● suite › test title", and a summary "Tests: 8 failed, 72 passed, 80 total".
// Mocha prints "  N failing", then blocks headed "  1) suite" with the title on
// the following lines. App loggers (signale and friends) interleave lines such
// as "⬤  debug     ..." or "✖  error     ..." that are noise once real test
// failures exist.

export const BLOCK_LINES = 25;

const JEST_HEADER = /^\s{0,6}● (.+)$/;
const JEST_FAIL = /^\s*FAIL\s+\S/;
const JEST_PASS = /^\s*PASS\s+\S/;
const MOCHA_FAILING = /^\s*\d+ failing\b/;
const MOCHA_HEADER = /^\s+\d+\) (.+)$/;
/** True for jest/mocha summary lines: "Tests: 1 failed, ...", "Test Suites: ...", "2 failing". */
export function isSummary(line) {
  const text = String(line).trim();
  if (text.startsWith('Tests:')) return /\bfailed\b/.test(text);
  if (text.startsWith('Test Suites:')) return true;
  const count = /^\d+ (failing|passing|pending)\b/.exec(text);
  return count !== null;
}
const ERROR_MARK = '##[error]';
// A logger badge (a non-ASCII symbol), then a lowercase label padded with spaces:
// "⬤  debug     ...", "ℹ  info      ...", "✖  error     ...".
const LOGGER_BADGE = /^\s*[^\p{L}\p{N}\s\x00-\x7F]\uFE0F?\s{1,3}[a-z]+(?:\s{2,}|\s*$)/u;
const ERROR_LINE = /\b\w*(?:Error|Exception)\b|\bexpected\b/i;

export const isLoggerNoise = (line) => LOGGER_BADGE.test(line) && !JEST_HEADER.test(line);

/**
 * The failing-test blocks of a log: [{start, end, title, lines}] where
 * start/end index into `lines` (end exclusive) and lines are the block's own
 * lines without logger noise, at most BLOCK_LINES after the header.
 */
export function failureBlocks(lines) {
  const mochaFrom = lines.findIndex((line) => MOCHA_FAILING.test(line));
  const headerAt = (i) => {
    const jest = JEST_HEADER.exec(lines[i]);
    if (jest) return { kind: 'jest', text: jest[1].trim() };
    if (mochaFrom !== -1 && i > mochaFrom) {
      const mocha = MOCHA_HEADER.exec(lines[i]);
      if (mocha) return { kind: 'mocha', text: mocha[1].trim() };
    }
    return null;
  };
  const stops = (i) =>
    headerAt(i) !== null || JEST_FAIL.test(lines[i]) || JEST_PASS.test(lines[i]) || isSummary(lines[i]) || lines[i].includes(ERROR_MARK);

  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const header = headerAt(i);
    if (!header) continue;
    const body = [];
    let end = i + 1;
    while (end < lines.length && body.length < BLOCK_LINES && !stops(end)) {
      if (!isLoggerNoise(lines[end])) body.push(end);
      end++;
    }
    while (body.length > 0 && lines[body.at(-1)].trim() === '') body.pop();
    blocks.push({ start: i, end, kind: header.kind, header: header.text, body });
  }
  return blocks;
}

/** True when the log shows jest/mocha test failures. */
export function hasTestFailures(lines) {
  return lines.some((line) => JEST_FAIL.test(line)) || failureBlocks(lines).length > 0;
}

/** Title and first error line of a block. Mocha titles continue on the lines before the error. */
function describeBlock(lines, block) {
  const errorAt = block.body.find((i) => ERROR_LINE.test(lines[i]));
  const error = errorAt === undefined ? '' : lines[errorAt].trim();
  let title = block.header;
  if (block.kind === 'mocha') {
    const rest = block.body.filter((i) => errorAt === undefined || i < errorAt).map((i) => lines[i].trim()).filter(Boolean);
    title = [block.header, ...rest].join(' › ').replace(/:$/, '');
  }
  return { title, error };
}

/**
 * Key line for a test-failure log: "<first failing test>: <its first error line>
 * [<summary>]", at most maxChars (the title is shortened first). Null when the
 * log has no failing-test block.
 */
export function testKeyLine(lines, maxChars = 300) {
  const blocks = failureBlocks(lines);
  if (blocks.length === 0) return null;
  const { title, error } = describeBlock(lines, blocks[0]);
  const summary =
    lines.map((l) => l.trim()).find((l) => l.startsWith('Tests:') && /\bfailed\b/.test(l)) ??
    lines.map((l) => l.trim()).find((l) => /^\d+ failing\b/.test(l)) ??
    '';
  const tail = `${error ? `: ${error}` : ''}${summary ? ` [${summary.replace(/\s+/g, ' ')}]` : ''}`;
  const room = Math.max(40, maxChars - tail.length);
  const shortTitle = title.length > room ? `${title.slice(0, room - 1)}…` : title;
  return `${shortTitle}${tail}`.slice(0, maxChars);
}

const byteLength = (text) => Buffer.byteLength(text, 'utf8');

/** Join sorted line indices, with a blank line where lines were skipped. */
function render(lines, indices) {
  const sorted = [...indices].sort((a, b) => a - b);
  const out = [];
  sorted.forEach((index, n) => {
    if (n > 0 && index > sorted[n - 1] + 1 && out.at(-1) !== '' && lines[index].trim() !== '') out.push('');
    out.push(lines[index]);
  });
  return out.join('\n');
}

/**
 * Excerpt for a log with test failures: the FAIL lines, each failing-test block
 * (header + first BLOCK_LINES lines, logger noise dropped), the summary lines
 * and the first ##[error] line, within maxBytes. Later blocks are left out
 * first when it does not fit. Null when the log has no test failures.
 */
export function testExcerpt(lines, maxBytes) {
  if (!hasTestFailures(lines)) return null;
  const blocks = failureBlocks(lines);
  const always = new Set();
  lines.forEach((line, i) => {
    if (JEST_FAIL.test(line) || isSummary(line) || MOCHA_FAILING.test(line)) always.add(i);
  });
  const mark = lines.findIndex((line) => line.includes(ERROR_MARK));
  if (mark !== -1) always.add(mark);

  const chosen = new Set(always);
  for (const [n, block] of blocks.entries()) {
    const next = new Set([...chosen, block.start, ...block.body]);
    if (n > 0 && byteLength(render(lines, next)) > maxBytes) {
      // Still name the test, even when its body does not fit.
      const headerOnly = new Set([...chosen, block.start]);
      if (byteLength(render(lines, headerOnly)) <= maxBytes) headerOnly.forEach((i) => chosen.add(i));
      continue;
    }
    next.forEach((i) => chosen.add(i));
  }
  return render(lines, chosen);
}
