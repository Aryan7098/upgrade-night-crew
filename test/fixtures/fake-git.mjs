// A git stand-in for tests: run(args, {cwd, env}) simulates the few commands
// Prep uses, with remote branches in a Map. "clone" creates <dir>/.git so the
// next clone() sees an existing checkout. Every call is recorded.

import { mkdirSync } from 'node:fs';
import path from 'node:path';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const CONFLICT = {
  code: 1,
  stdout: 'CONFLICT (content): Merge conflict in package.json\nAutomatic merge failed; fix conflicts and then commit the result.\n',
  stderr: '',
};

export function fakeGit({ conflict = false } = {}) {
  const remote = new Map();
  const calls = [];
  let head = 'base'.padEnd(40, '0');
  let commits = 0;
  let hasUpstream = false;
  const newCommit = () => {
    commits += 1;
    head = `c0ffee${commits}`.padEnd(40, '0');
  };

  const handlers = {
    clone: (args) => {
      mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
      return ok();
    },
    remote: (args) => {
      if (args[1] === 'add') hasUpstream = true;
      if (args[1] === 'get-url' && !hasUpstream) return { code: 2, stdout: '', stderr: "error: No such remote 'upstream'" };
      return ok();
    },
    'ls-remote': (args) => {
      const branch = args.at(-1).replace('refs/heads/', '');
      return ok(remote.has(branch) ? `${remote.get(branch)}\trefs/heads/${branch}\n` : '');
    },
    commit: () => {
      newCommit();
      return ok();
    },
    merge: (args) => {
      if (args[1] === '--abort') return ok();
      if (conflict) return CONFLICT;
      newCommit();
      return ok();
    },
    'rev-parse': () => ok(`${head}\n`),
    push: (args) => {
      remote.set(args.at(-1), head);
      return ok();
    },
  };

  async function run(args, { cwd, env }) {
    calls.push({ args, cwd, env });
    const handler = handlers[args[0]];
    return handler ? handler(args) : ok();
  }

  return { run, calls, remote, commands: () => calls.map((call) => call.args.join(' ')) };
}
