// Stand-in for `npm install --package-lock-only ...` in the Fixer tests:
//   node fake-npm.mjs <ok|fail> <record file> <npm args...>
// It appends what it was given (args, cwd, whether a token reached it, its
// user config) to the record file as one JSON line.
//   ok    writes package-lock.json from package.json's dependencies, exit 0
//   fail  prints npm's error lines, exit 1

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const [mode, record, ...args] = process.argv.slice(2);
const userconfig = process.env.NPM_CONFIG_USERCONFIG ?? null;
let userconfigText = null;
try {
  userconfigText = userconfig ? readFileSync(userconfig, 'utf8') : null;
} catch {
  userconfigText = null;
}
appendFileSync(
  record,
  `${JSON.stringify({
    mode,
    args,
    cwd: process.cwd(),
    hasGithubToken: 'GITHUB_TOKEN' in process.env,
    hasSonarToken: 'SONAR_TOKEN' in process.env,
    npmConfigKeys: Object.keys(process.env).filter((key) => /^npm_config_/i.test(key)),
    userconfig,
    userconfigText,
  })}\n`,
);

if (mode === 'fail') {
  process.stderr.write('npm error code ETARGET\nnpm error notarget No matching version found for left-pad@^1.3.0.\n');
  process.exitCode = 1;
} else {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const lock = {
    name: pkg.name,
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: pkg.name, dependencies: pkg.dependencies ?? {} } },
    generatedBy: 'fake-npm',
  };
  writeFileSync('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
}
