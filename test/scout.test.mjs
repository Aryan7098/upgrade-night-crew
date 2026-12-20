import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  extractBlocks,
  importsPackage,
  isPartial,
  isSkippedPath,
  scout,
  snippetId,
} from '../src/agents/scout.mjs';
import { queuePath, readJson } from '../src/state.mjs';

const fixture = new URL('./fixtures/scout/README.md', import.meta.url);

describe('extractBlocks', () => {
  it('finds every fenced block with its language and first code line', async () => {
    const text = await fs.readFile(fixture, 'utf8');
    const blocks = extractBlocks(text);
    assert.deepEqual(
      blocks.map((b) => b.lang),
      ['js', 'ts', 'sh', 'python', 'js', 'javascript', 'mjs'],
    );
    const lines = text.split('\n');
    for (const block of blocks) {
      assert.equal(lines[block.line - 1].trim(), block.code.split('\n')[0].trim());
    }
  });

  it('dedents a block inside a nested list', async () => {
    const blocks = extractBlocks(await fs.readFile(fixture, 'utf8'));
    const nested = blocks.find((b) => b.lang === 'javascript');
    assert.equal(nested.code, "const YAML = require('yaml')\nYAML.parse('b: 2')");
  });

  it('handles CRLF and an unclosed fence', () => {
    const blocks = extractBlocks('```js\r\nfoo()\r\n```\r\n\r\n```ts\r\nbar()\r\n');
    assert.deepEqual(blocks, [
      { lang: 'js', line: 2, code: 'foo()' },
      { lang: 'ts', line: 6, code: 'bar()\n' },
    ]);
  });
});

describe('snippet checks', () => {
  it('importsPackage matches import, subpath, require and dynamic import only for the package', () => {
    assert.ok(importsPackage("import { parse } from 'yaml'", 'yaml'));
    assert.ok(importsPackage('import Ajv2019 from "ajv/dist/2019"', 'ajv'));
    assert.ok(importsPackage("const YAML = require('yaml')", 'yaml'));
    assert.ok(importsPackage("const m = await import('yaml')", 'yaml'));
    assert.ok(!importsPackage("import x from 'yaml-lint'", 'yaml'));
    assert.ok(!importsPackage('// see the yaml docs', 'yaml'));
  });

  it('isPartial flags placeholders and code with no import and no call', () => {
    assert.ok(isPartial("import { a } from 'x'\na(...)"));
    assert.ok(isPartial("import { a } from 'x'\n// ...\na()"));
    assert.ok(isPartial('const x = { a: 1 }'));
    assert.ok(!isPartial("import { a } from 'x'\na({ ...opts }, [...list])"));
    assert.ok(!isPartial("import { a } from 'x'\na('Loading...')"));
    assert.ok(isPartial("import { a } from 'x'\n/* ... */\na()"));
    // "..." in a comment describing a signature is not a placeholder (yaml docs/06_custom_tags.md)
    assert.ok(!isPartial("import {\n  debug, // (logLevel, ...messages) => void\n  str, // (node, ctx, ...) => string\n} from 'yaml/util'"));
    assert.ok(!isPartial("import { a } from 'x'\na('https://example.com/a')"));
    assert.ok(!isPartial('doSomething(1)'));
  });

  it('isSkippedPath skips changelogs, migrations, blog, old docs, translations and skipPaths', () => {
    for (const p of [
      'CHANGELOG.md',
      'packages/core/CHANGELOG.md',
      '.changeset/brave-cats.md',
      'docs/migration-guide.md',
      'docs/migrating/v5.md',
      'blog/post.md',
      'docs/v4/intro.md',
      'docs-v5/intro.md',
      'i18n/ja/README.md',
      'README_zh-CN.md',
      'README.ja.md',
      'docs/guide/typescript.md',
    ]) {
      assert.ok(isSkippedPath(p, ['docs/guide/typescript.md']), p);
    }
    for (const p of ['README.md', 'docs/validation.md', 'docs/guide/api.md', 'docs/version.md']) {
      assert.ok(!isSkippedPath(p, ['docs/guide/typescript.md']), p);
    }
  });
});

describe('scout(target)', () => {
  let tmp;
  let source;
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd, stdio: 'pipe' },
    );
  const write = async (rel, text) => {
    await fs.mkdir(path.dirname(path.join(source, rel)), { recursive: true });
    await fs.writeFile(path.join(source, rel), text);
  };
  const example = "```js\nimport { parse } from 'yaml'\nparse('x: 1')\n```\n";

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'night-shift-scout-'));
    process.env.NIGHT_SHIFT_STATE_DIR = path.join(tmp, 'state');
    process.env.NIGHT_SHIFT_RUNS_DIR = path.join(tmp, 'runs');
    process.env.NIGHT_SHIFT_QUIET = '1';
    source = path.join(tmp, 'source');
    await fs.mkdir(source);
    git(source, 'init', '-b', 'main');
    await fs.copyFile(fixture, path.join(source, 'README.md'));
    await write('docs/guide.md', example);
    for (const skipped of [
      'CHANGELOG.md',
      '.changeset/x.md',
      'docs/migration.md',
      'blog/post.md',
      'docs/v1/old.md',
      'README_zh-CN.md',
      'docs/skip-me.md',
      'node_modules/yaml/README.md',
    ]) {
      await write(skipped, example);
    }
    git(source, 'add', '-A');
    git(source, 'commit', '-m', 'docs');
  });

  after(async () => {
    for (const key of ['NIGHT_SHIFT_STATE_DIR', 'NIGHT_SHIFT_RUNS_DIR', 'NIGHT_SHIFT_QUIET']) delete process.env[key];
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const target = () => ({
    name: 'fixture',
    package: 'yaml',
    fork: pathToFileURL(source).href,
    skipPaths: ['docs/skip-me.md'],
  });

  it('clones, extracts the package snippets and writes the queue', async () => {
    const dir = path.join(tmp, 'work', 'fixture');
    const snippets = await scout(target(), { dir });

    assert.deepEqual(
      snippets.map((s) => [s.file, s.lang, s.skipped ?? 'ok']),
      [
        ['docs/guide.md', 'js', 'ok'],
        ['README.md', 'js', 'ok'],
        ['README.md', 'ts', 'partial'],
        ['README.md', 'javascript', 'ok'],
        ['README.md', 'mjs', 'ok'],
      ],
    );
    for (const s of snippets) {
      assert.equal(s.repo, 'fixture');
      assert.equal(s.id, snippetId('fixture', s.file, s.code));
      assert.match(s.id, /^[0-9a-f]{12}$/);
    }

    const queue = await readJson(queuePath());
    assert.deepEqual(queue.snippets, snippets);
    assert.equal(queue.repos.fixture.snippets, 5);
    assert.equal(queue.repos.fixture.partial, 1);

    const logText = await fs.readFile(path.join(tmp, 'runs', (await fs.readdir(path.join(tmp, 'runs')))[0], 'night.log'), 'utf8');
    assert.match(logText, /scout {6}README\.md: 4 snippets, 1 partial/);
  });

  it('updates an existing clone and replaces only that repo in the queue', async () => {
    await write('docs/new.md', "```ts\nimport YAML from 'yaml'\nYAML.parse('n: 1')\n```\n");
    git(source, 'add', '-A');
    git(source, 'commit', '-m', 'more docs');
    const queueBefore = await readJson(queuePath());
    await fs.writeFile(
      queuePath(),
      JSON.stringify({ ...queueBefore, snippets: [...queueBefore.snippets, { id: 'other', repo: 'other' }] }),
    );

    const snippets = await scout(target(), { dir: path.join(tmp, 'work', 'fixture') });
    assert.ok(snippets.some((s) => s.file === 'docs/new.md'));

    const queue = await readJson(queuePath());
    assert.equal(queue.snippets.filter((s) => s.repo === 'fixture').length, 6);
    assert.equal(queue.snippets.filter((s) => s.repo === 'other').length, 1);
  });
});
