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
//   exit-<n>    prints a result-json saying it could not finish, exits n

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

function result({ changed, summary, prose = summary, block = 'valid' }) {
  const reply = JSON.stringify({ changed, summary, confidence: 'medium' });
  let finalText = prose;
  if (block === 'valid') finalText = `${prose}\n\n${FENCE}json\n${reply}\n${FENCE}\n`;
  if (block === 'broken') finalText = `${prose}\n${FENCE}json\n{"changed": tru\n${FENCE}`;
  return {
    outcome: { status: changed ? 'success' : 'incomplete' },
    final_text: finalText,
    usage: { session: { cost_usd: 0.42 } },
  };
}

function edit(file, change) {
  const full = path.join(dir, file);
  writeFileSync(full, change(readFileSync(full, 'utf8')));
}

const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (mode === 'fix') {
  edit('src/index.js', (text) => text.replace("require('chai')", "await import('chai')"));
  print(result({ changed: true, summary: 'Load chai with a dynamic import: chai 6 is ESM-only.' }));
} else if (mode === 'drop-node') {
  edit('.github/workflows/test.yml', (text) => text.replace('[18, 20, 22]', '[20, 22]'));
  print(result({ changed: true, summary: 'chai 6 needs Node 20: dropped 18 from the matrix.' }));
} else if (mode === 'no-change') {
  print(result({ changed: false, summary: 'No compatible typedoc release exists yet.' }));
} else if (mode === 'no-json') {
  appendFileSync(path.join(dir, 'src', 'index.js'), '// no-json edit\n');
  print(result({ changed: true, summary: '', prose: NO_JSON_PROSE, block: 'none' }));
} else if (mode === 'bad-json') {
  print(result({ changed: false, summary: '', prose: 'Nothing to change.', block: 'broken' }));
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
