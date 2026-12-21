// Text the crew posts on GitHub (PR titles and bodies, comments, Gatekeeper
// summaries) must never cross-reference the upstream repo: a clickable link or
// a bare "#123" / "owner/repo#123" makes GitHub add a "mentioned this" note
// on the upstream PR. References inside a code span are not linked, so we write
// them as code.

const CODE_SPAN = String.raw`\x60[^\x60\n]*\x60`;
const GITHUB_URL = String.raw`https?:\/\/(?:www\.)?github\.com\/[^\s<>()\x60]+`;
const ISSUE_REF = String.raw`(?<![\w/.-])(?:[A-Za-z0-9][\w.-]*\/[\w.-]+)?#\d+\b`;
const GH_REF = String.raw`\bGH-\d+\b`;
const REFERENCE = new RegExp(`(${CODE_SPAN})|${GITHUB_URL}|${ISSUE_REF}|${GH_REF}`, 'gi');
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?']);

function trailingPunctuation(text) {
  let end = text.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(text[end - 1])) end--;
  return text.slice(end);
}

/** An upstream PR as code, e.g. `bencoveney/barrelsby#727`. */
export function upstreamRef(upstream, number) {
  return `\`${upstream}#${number}\``;
}

/**
 * Wrap every GitHub URL and bare issue/PR reference outside a code span in
 * backticks, so posting the text creates no cross-reference anywhere.
 */
export function noCrossRefs(text) {
  return String(text ?? '').replace(REFERENCE, (match, codeSpan) => {
    if (codeSpan) return codeSpan;
    const trailing = trailingPunctuation(match);
    return `\`${match.slice(0, match.length - trailing.length)}\`${trailing}`;
  });
}
