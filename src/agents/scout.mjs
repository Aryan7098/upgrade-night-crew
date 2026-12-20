// Scout: finds the JS/TS code examples in a target's docs that import the
// target package. No LLM. Output goes to state/queue.json.
//
//   node src/agents/scout.mjs <name>     scout one target from targets.json

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { log } from '../log.mjs';
import { queuePath, readJson, writeJsonAtomic } from '../state.mjs';

const execFileP = promisify(execFile);

export const LANGS = new Set(['js', 'javascript', 'mjs', 'ts', 'typescript']);
const SKIP_DIRS = new Set(['node_modules', '.git']);
const DOC_FILE = /\.mdx?$/i;
const FENCE_OPEN = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const TRANSLATED_README = /^readme[._-][a-z]{2}(?:[-_][a-z]{2,4})?\.mdx?$/i;
// "..." used as a placeholder, not as spread/rest syntax ("...args", "[...a]")
// and not inside a word or string ("Loading...", '...').
const PLACEHOLDER = /(?<![.\w$])\.{3}(?![\w$[{(.'"`])|\u2026/;
const NOT_CALLS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof']);

/** Folder holding the target clones. Overridable for tests. */
export function workDir() {
  return path.resolve(process.env.NIGHT_SHIFT_WORK_DIR || 'work');
}

/** id = sha1(repo + file + code), first 12 hex chars. */
export function snippetId(repo, file, code) {
  return createHash('sha1').update(repo + file + code).digest('hex').slice(0, 12);
}

/**
 * True for doc paths the Runner must not check: changelogs, .changeset,
 * migration guides, blog posts, old-version docs, translations, and the
 * target's own skipPaths. `rel` is a repo-relative path with "/" separators.
 */
export function isSkippedPath(rel, skipPaths = []) {
  const segments = rel.split('/');
  const base = segments.at(-1);
  if (/^changelog/i.test(base) || TRANSLATED_README.test(base) || /_zh-CN/i.test(rel)) return true;
  if (/(?:^|\/)docs\/v\d/i.test(rel)) return true;
  const skippedSegment = segments.some((segment) => {
    const s = segment.toLowerCase();
    return s === '.changeset' || s === 'blog' || s === 'i18n' || s.startsWith('migrat') || /^docs-v\d/.test(s);
  });
  if (skippedSegment) return true;
  return skipPaths.some((skip) => {
    const norm = skip.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return rel === norm || rel.startsWith(`${norm}/`);
  });
}

/** Every *.md / *.mdx file under `root`, sorted, as "/"-separated relative paths. */
export async function findDocFiles(root, skipPaths = []) {
  const found = [];
  async function walk(dirRel) {
    const entries = await fs.readdir(path.join(root, dirRel), { withFileTypes: true });
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (isSkippedPath(rel, skipPaths)) continue;
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) await walk(rel);
      else if (entry.isFile() && DOC_FILE.test(entry.name)) found.push(rel);
    }
  }
  await walk('');
  return found.sort((a, b) => a.localeCompare(b));
}

function infoLang(info) {
  return info.trim().split(/[\s{,]/)[0].toLowerCase();
}

// Remove up to `n` leading spaces/tabs: the fence's own indentation, so a
// block inside a (nested) list comes out flush left.
function stripIndent(line, n) {
  let k = 0;
  while (k < n && (line[k] === ' ' || line[k] === '\t')) k++;
  return line.slice(k);
}

/**
 * Fenced code blocks in a markdown text: [{lang, line, code}], where `line`
 * is the 1-based line of the first code line (the one after the fence).
 * An unclosed fence runs to the end of the document, as in CommonMark.
 */
export function extractBlocks(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let open = null;
  const finish = () => blocks.push({ lang: open.lang, line: open.line, code: open.body.join('\n') });
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!open) {
      const m = FENCE_OPEN.exec(line);
      if (m && !(m[2][0] === '`' && m[3].includes('`'))) {
        open = { indent: m[1].length, fence: m[2], lang: infoLang(m[3]), line: i + 2, body: [] };
      }
      continue;
    }
    const close = FENCE_CLOSE.exec(line);
    if (close && close[1][0] === open.fence[0] && close[1].length >= open.fence.length) {
      finish();
      open = null;
    } else {
      open.body.push(stripIndent(line, open.indent));
    }
  }
  if (open) finish();
  return blocks;
}

const escapeRegExp = (s) => s.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** True when `code` imports or requires `pkg` (or a subpath such as pkg/util). */
export function importsPackage(code, pkg) {
  const spec = String.raw`(['"])${escapeRegExp(pkg)}(?:/[^'"]*)?\1`;
  return new RegExp(String.raw`(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)${spec}`).test(code);
}

function hasCall(code) {
  for (const m of code.matchAll(/(\bfunction\s*\*?\s*)?([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!m[1] && !NOT_CALLS.has(m[2])) return true;
  }
  return false;
}

// A comment that is nothing but "..." (`// ...`, `/* ... */`) is a placeholder;
// "..." elsewhere in a comment (`// (level, ...messages) => void`) is prose.
const ONLY_DOTS = /^\s*(?:\.{3,}|\u2026)\s*$/;
function hasPlaceholder(code) {
  let placeholderComment = false;
  const keep = (body) => {
    if (ONLY_DOTS.test(body)) placeholderComment = true;
    return ' ';
  };
  const stripped = code
    .replaceAll(/\/\*([\s\S]*?)\*\//g, (_, body) => keep(body))
    .replaceAll(/(^|[^:\\])\/\/(.*)$/gm, (_, before, body) => before + keep(body));
  return placeholderComment || PLACEHOLDER.test(stripped);
}

/** Clearly not runnable alone: a "..." placeholder, or no import/require and no call. */
export function isPartial(code) {
  if (hasPlaceholder(code)) return true;
  const hasImport = /\bimport\b|\brequire\s*\(/.test(code);
  return !hasImport && !hasCall(code);
}

/**
 * Scan an already checked-out repo.
 * @returns {Promise<{snippets: object[], files: {file: string, snippets: number, partial: number}[]}>}
 */
export async function scanRepo(root, target) {
  const snippets = [];
  const files = [];
  const seen = new Set();
  for (const file of await findDocFiles(root, target.skipPaths)) {
    const text = await fs.readFile(path.join(root, file), 'utf8');
    let count = 0;
    let partial = 0;
    for (const block of extractBlocks(text)) {
      if (!LANGS.has(block.lang) || !importsPackage(block.code, target.package)) continue;
      const id = snippetId(target.name, file, block.code);
      if (seen.has(id)) continue; // same example twice in one file: handle it once
      seen.add(id);
      const snippet = { id, repo: target.name, file, line: block.line, lang: block.lang, code: block.code };
      if (isPartial(block.code)) {
        snippet.skipped = 'partial';
        partial++;
      }
      snippets.push(snippet);
      count++;
    }
    if (count > 0) files.push({ file, snippets: count, partial });
  }
  return { snippets, files };
}

async function git(args, cwd) {
  const { stdout } = await execFileP('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout.trim();
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Shallow-clone the fork into `dir`, or fetch and reset it to the fork's latest default branch. */
export async function syncRepo(target, dir) {
  if (await exists(path.join(dir, '.git'))) {
    await git(['fetch', '--depth', '1', 'origin', 'HEAD'], dir);
    await git(['reset', '--hard', 'FETCH_HEAD'], dir);
    return { action: 'updated', commit: await git(['rev-parse', 'HEAD'], dir) };
  }
  if (await exists(dir)) throw new Error(`${dir} exists but is not a git clone`);
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await git(['clone', '--depth', '1', '--single-branch', '--config', 'core.autocrlf=false', target.fork, dir]);
  return { action: 'cloned', commit: await git(['rev-parse', 'HEAD'], dir) };
}

// Replace this repo's entries in state/queue.json, keeping the other repos'.
async function writeQueue(target, snippets, info) {
  const queue = (await readJson(queuePath(), null)) ?? { repos: {}, snippets: [] };
  queue.updatedAt = new Date().toISOString();
  queue.repos = { ...queue.repos, [target.name]: info };
  queue.snippets = [...queue.snippets.filter((s) => s.repo !== target.name), ...snippets];
  await writeJsonAtomic(queuePath(), queue);
}

/**
 * Clone or update the target fork, extract its doc snippets, write them to
 * state/queue.json and log a summary. Returns the snippets.
 */
export async function scout(target, { dir = path.join(workDir(), target.name) } = {}) {
  const { action, commit } = await syncRepo(target, dir);
  log('scout', `${target.name}: ${action} ${target.fork} at ${commit.slice(0, 7)}`);
  const { snippets, files } = await scanRepo(dir, target);
  for (const f of files) {
    log('scout', `${f.file}: ${f.snippets} snippets, ${f.partial} partial`, { repo: target.name, ...f });
  }
  const partial = snippets.filter((s) => s.skipped).length;
  const info = { commit, scoutedAt: new Date().toISOString(), files: files.length, snippets: snippets.length, partial };
  await writeQueue(target, snippets, info);
  log('scout', `${target.name}: ${snippets.length} snippets in ${files.length} files, ${partial} partial`, {
    repo: target.name,
    ...info,
  });
  return snippets;
}

/** Load targets.json from the project root. */
export async function loadTargets(file = fileURLToPath(new URL('../../targets.json', import.meta.url))) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function main([name]) {
  const targets = await loadTargets();
  const target = targets.find((t) => t.name === name);
  if (!target) {
    const names = targets.map((t) => t.name).join(', ');
    throw new Error(`usage: node src/agents/scout.mjs <name>  (one of: ${names})`);
  }
  await scout(target);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    console.error(`scout failed: ${err.message}`);
    process.exitCode = 1;
  }
}
