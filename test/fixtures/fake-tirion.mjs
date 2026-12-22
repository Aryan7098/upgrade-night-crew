// Stand-in for `tirion --prompt @file -C <dir> --format result-json ...` in the
// Fixer tests (like cookbook 52's reviewer-cli.mjs). The first argument picks
// the behaviour. It records what it was given next to the prompt file:
// <prompt>.seen.json with its arguments and whether any token reached it.
//
//   fix         edits src/index.js, reply ends with a ```json block, exit 0
//   drop-node   removes Node 18 from the CI matrix, exit 0
//   no-change   json block with changed:false, no edit, exit 0
//   no-json     edits src/index.js, reply has no json block, exit 0
//   bad-json    no edit, reply ends with a broken json block, exit 0
//   cli-error   "error: cli: ..." on stderr, exit 2 (like an unsupported flag)
//   restore-node  puts Node 18 back in the CI matrix, exit 0
//   base-fix    bumps actions/setup-node to v5 in the workflow, exit 0
//   permission  asks to use the shell; fail-on-ask ends the run, exit 1
//   protected   asks to edit protected content (.npmrc...); fail-on-ask refuses it, exit 1
//   grep-refused  edits src/index.js, then grep in the npm cache is refused (barrelsby#727), exit 1
//   lockfile    adds a dependency to package.json, hand-edits package-lock.json and src/index.js, exit 0
//   cost-line   like fix, but no cost in result-json: only on the stderr summary line
//   demo-fix    updates the demo fixture's src/welcome.js to greet-lib 2's sayHello
//               (as the Reviewer, recognised by --deny-tool: approves)
//   exit-<n>    prints a result-json saying it could not finish, exits n
//   review-approve       Reviewer: approves, exit 0
//   review-reject        Reviewer: rejects with a reason naming a file, exit 0
//   review-reject-empty  Reviewer: rejects without reasons (invalid), exit 0
//   review-bad-json      Reviewer: broken json block, exit 0
//   review-edit          Reviewer: edits src/index.js and adds a file anyway, then approves
//   review-slow          Reviewer: answers after 30 s (for the timeout)

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [mode, ...args] = process.argv.slice(2);
const valueOf = (flag) => args[args.indexOf(flag) + 1];
const promptFile = valueOf('--prompt').replace(/^@/, '');
const dir = valueOf('-C');

writeFileSync(
  `${promptFile}.seen.json`,
  JSON.stringify({
    mode,
    args,
    cwd: process.cwd(),
    hasGithubToken: 'GITHUB_TOKEN' in process.env,
    hasSonarToken: 'SONAR_TOKEN' in process.env,
  }),
);

const FENCE = '```';
// test/fixer.test.mjs expects this exact text (it cannot import this script).
const NO_JSON_PROSE = `Switched chai to a dynamic import. ${'y'.repeat(400)}`;

function result({ changed, summary, prose = summary, block = 'valid', usage = { session: { cost_usd: 0.42 } } }) {
  const reply = JSON.stringify({ changed, summary, confidence: 'medium' });
  let finalText = prose;
  if (block === 'valid') finalText = `${prose}\n\n${FENCE}json\n${reply}\n${FENCE}\n`;
  if (block === 'broken') finalText = `${prose}\n${FENCE}json\n{"changed": tru\n${FENCE}`;
  return {
    outcome: { status: changed ? 'success' : 'incomplete' },
    final_text: finalText,
    usage,
  };
}

function edit(file, change) {
  const full = path.join(dir, file);
  writeFileSync(full, change(readFileSync(full, 'utf8')));
}

const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

// A Reviewer reply: prose, then the verdict json block (`value` may be raw text).
function verdict(value, prose = 'I read the diff and the changed files.') {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return { outcome: { status: 'success' }, final_text: `${prose}\n\n${FENCE}json\n${text}\n${FENCE}\n`, usage: { session: { cost_usd: 0.11 } } };
}
const APPROVE = { verdict: 'approve', reasons: [], summary: 'Loads chai with a dynamic import; tests unchanged.' };

if (mode === 'fix') {
  edit('src/index.js', (text) => text.replace("require('chai')", "await import('chai')"));
  process.stderr.write('permission: read_slice, allowed and recorded: src/index.js\n');
  process.stderr.write('permission: apply_patch, allowed and recorded: Edit src/index.js\n');
  print(result({ changed: true, summary: 'Load chai with a dynamic import: chai 6 is ESM-only.' }));
} else if (mode === 'drop-node') {
  edit('.github/workflows/test.yml', (text) => text.replace('[18, 20, 22]', '[20, 22]'));
  print(result({ changed: true, summary: 'chai 6 needs Node 20: dropped 18 from the matrix.' }));
} else if (mode === 'restore-node') {
  edit('.github/workflows/test.yml', (text) => text.replace('[20, 22]', '[18, 20, 22]'));
  print(result({ changed: true, summary: 'Kept Node 18: load chai with a dynamic import instead.' }));
} else if (mode === 'base-fix') {
  edit('.github/workflows/test.yml', (text) => text.replace('actions/setup-node@v4', 'actions/setup-node@v5'));
  print(result({ changed: true, summary: 'Update actions/setup-node to v5.\nThe v4 cache service answers 400.' }));
} else if (mode === 'no-change') {
  print(result({ changed: false, summary: 'No compatible typedoc release exists yet.' }));
} else if (mode === 'no-json') {
  appendFileSync(path.join(dir, 'src', 'index.js'), '// no-json edit\n');
  print(result({ changed: true, summary: '', prose: NO_JSON_PROSE, block: 'none' }));
} else if (mode === 'bad-json') {
  print(result({ changed: false, summary: '', prose: 'Nothing to change.', block: 'broken' }));
} else if (mode === 'permission') {
  print(result({ changed: false, summary: '', prose: 'I need to check git status first.', block: 'none' }));
  process.stderr.write('permission: shell, denied under fail-on-ask: Using Git needs your approval\n');
  process.stderr.write('error: non-interactive prompt requested permission\n');
  process.exitCode = 1;
} else if (mode === 'protected') {
  // The exact lines of barrelsby#729 on 2026-12-22 (runs/2026-12-22/night.log).
  print(result({ changed: false, summary: '', prose: 'The fix needs a registry setting in .npmrc.', block: 'none' }));
  process.stderr.write('permission: apply_patch, denied under fail-on-ask: Editing this protected content needs approval for this exact edit and its destinations.\n');
  process.stderr.write('permission: denied once: the selected --prompt-permission-mode denied this request; choose allow-and-record or auto-approve-ask to allow eligible requests; the permission was applied\n');
  process.exitCode = 1;
} else if (mode === 'grep-refused') {
  // The exact line of barrelsby#727 at 01:08 on 2026-12-22.
  appendFileSync(path.join(dir, 'src', 'index.js'), '// half-done edit before the refusal\n');
  print(result({ changed: false, summary: '', prose: 'I need to check the chai types in the npm cache.', block: 'none' }));
  process.stderr.write('permission: grep, denied under fail-on-ask: reads outside this workspace\n');
  process.exitCode = 1;
} else if (mode === 'lockfile') {
  edit('package.json', (text) => `${JSON.stringify({ ...JSON.parse(text), dependencies: { 'left-pad': '^1.3.0' } }, null, 2)}\n`);
  edit('package-lock.json', (text) => `${JSON.stringify({ ...JSON.parse(text), handEdited: true }, null, 2)}\n`);
  appendFileSync(path.join(dir, 'src', 'index.js'), "const leftPad = require('left-pad');\n");
  print(result({ changed: true, summary: 'Use left-pad for the padding.' }));
} else if (mode === 'cost-line') {
  edit('src/index.js', (text) => `${text}// cost-line edit\n`);
  print(result({ changed: true, summary: 'Small fix.', usage: { session: { turns: 3 } } }));
  process.stderr.write('tirion: done · 3 turns · 41k tokens · $0.19, session $0.19\n');
} else if (mode === 'demo-fix' && args.includes('--deny-tool')) {
  // The demo's Reviewer runs with the same TIRION_ARGS; only the Reviewer's profile denies tools.
  print(verdict({ verdict: 'approve', reasons: [], summary: 'Uses sayHello, the renamed greet-lib 2 export; tests unchanged.' }));
} else if (mode === 'demo-fix') {
  edit('src/welcome.js', (text) => text.replace("import { greet } from 'greet-lib';", "import { sayHello } from 'greet-lib';").replace('return greet(name);', 'return sayHello(name);'));
  print(result({ changed: true, summary: 'greet-lib 2 renamed greet to sayHello; updated the import and call.' }));
} else if (mode === 'review-approve') {
  print(verdict(APPROVE));
} else if (mode === 'review-reject') {
  print(verdict({ verdict: 'reject', reasons: ['src/index.js: the catch swallows the ESM error, so the failure is hidden, not fixed'], summary: 'Hides the failure.' }));
} else if (mode === 'review-reject-empty') {
  print(verdict({ verdict: 'reject', reasons: [], summary: 'I do not like it.' }));
} else if (mode === 'review-bad-json') {
  print(verdict('{"verdict": "appr'));
} else if (mode === 'review-edit') {
  appendFileSync(path.join(dir, 'src', 'index.js'), '// the reviewer was here\n');
  writeFileSync(path.join(dir, 'src', 'reviewer-note.js'), 'export {};\n');
  print(verdict(APPROVE));
} else if (mode === 'review-slow') {
  setTimeout(() => print(verdict(APPROVE)), 30_000);
} else if (mode === 'cli-error') {
  process.stderr.write('error: cli: --output-schema is not supported for provider `claude_code` model `claude-opus-5-5`\n');
  process.exitCode = 2;
} else if (mode.startsWith('exit-')) {
  print(result({ changed: false, summary: 'stopped', prose: '  Could not find a fix that keeps the new version.  \n', block: 'none' }));
  process.exitCode = Number(mode.slice('exit-'.length));
} else {
  process.stderr.write(`fake-tirion: unknown mode ${mode}\n`);
  process.exitCode = 2;
}
