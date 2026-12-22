// `npm run review`: learn from reviews on the fork.
//
// Lists night-shift PRs on each target's fork; for every PR that was closed
// without being merged, reads its closing comment (the last comment that is
// not one of the crew's own gate comments) and stores it as a lesson for that
// repo in state/memory, where the Fixer picks it up on the next night.
//
//   node src/review.mjs [--repo <target name>]

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadEnv } from './env.mjs';
import { createGitHub } from './github.mjs';
import { localDate, log } from './log.mjs';
import { loadStateFiles } from './agents/reporter.mjs';
import { rememberLesson } from './memory.mjs';

const GATE_MARKER = '<!-- night-shift-gate';

/**
 * The reviewer's closing comment on a rejected PR: the last comment that is not
 * a crew gate comment and not from a dependency bot. Null when there is none.
 */
export function closingComment(comments = []) {
  const candidates = comments.filter((comment) => {
    const body = String(comment?.body ?? '').trim();
    if (!body || body.includes(GATE_MARKER)) return false;
    const login = String(comment?.user?.login ?? '').toLowerCase();
    return !login.endsWith('[bot]') && !login.endsWith('-bot');
  });
  return candidates.at(-1) ?? null;
}

/**
 * Read closed-without-merge night-shift PRs on the targets' forks and store
 * their closing comments as lessons. Returns {reviewed, learned, skipped}.
 * options: targets, gh, logger, night.
 */
export async function review({ targets = [], gh = createGitHub(), logger = log, night = localDate(), store, states } = {}) {
  const out = { reviewed: 0, learned: 0, skipped: 0, prs: [] };
  // PRs the crew itself closed to trigger SonarQube and has not reopened yet: not a reviewer's close.
  const jobStates = states ?? (await loadStateFiles().catch(() => ({})));
  const crewClosed = new Set(
    Object.entries(jobStates)
      .filter(([, s]) => s?.reopenPending?.pr)
      .map(([key, s]) => `${key.split('#')[0]}#${s.reopenPending.pr}`),
  );
  for (const target of targets) {
    const pulls = await gh.getAll(`/repos/${target.fork}/pulls?state=closed&labels=night-shift&per_page=100`);
    for (const pr of pulls) {
      if (pr.state !== 'closed' || pr.merged_at) continue;
      if (crewClosed.has(`${target.name}#${pr.number}`)) {
        logger('review', `${target.name}#${pr.number}: closed by the crew to trigger SonarQube, not a review; skipped`);
        continue;
      }
      out.reviewed++;
      const comments = await gh.getAll(`/repos/${target.fork}/issues/${pr.number}/comments?per_page=100`);
      const closing = closingComment(comments);
      if (!closing) {
        out.skipped++;
        logger('review', `${target.name}#${pr.number}: closed without a review comment, nothing to learn`);
        continue;
      }
      const res = await rememberLesson({
        repo: target.name,
        pr: pr.number,
        comment: closing.body,
        commentId: closing.id ?? null,
        author: closing.user?.login ?? null,
        night,
        store,
        logger,
      });
      if (res?.stored) {
        out.learned++;
        out.prs.push({ repo: target.name, pr: pr.number, commentId: closing.id ?? null });
      } else {
        out.skipped++;
        logger('review', `${target.name}#${pr.number}: review comment already stored`);
      }
    }
  }
  logger('review', `reviewed ${out.reviewed} closed PR${out.reviewed === 1 ? '' : 's'}: ${out.learned} new lesson${out.learned === 1 ? '' : 's'}, ${out.skipped} skipped`);
  return out;
}

async function main(argv) {
  loadEnv();
  if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is missing: review reads the forks on GitHub');
  const targets = JSON.parse(await readFile(path.resolve('targets.json'), 'utf8'));
  const at = argv.indexOf('--repo');
  const wanted = at === -1 ? null : argv[at + 1];
  const chosen = wanted ? targets.filter((t) => t.name === wanted) : targets;
  if (wanted && chosen.length === 0) throw new Error(`unknown target ${wanted}`);
  const result = await review({ targets: chosen });
  console.log(JSON.stringify({ reviewed: result.reviewed, learned: result.learned, skipped: result.skipped }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`review: ${err.message}`);
    process.exitCode = 1;
  });
}
