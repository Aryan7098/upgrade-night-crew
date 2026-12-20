# Docs Drift Fixer: spec

Night Shift hackathon (WeMakeDevs). Submissions close **Wed, Dec 23, 11:59 PM IST**.

> Planning notes written with Claude Code. **Tirion builds the code** (FAQ: "Tirion has to be the main tool you build with. List any other tools you used in your README."). Paste the prompts in `CHECKLIST.md` into Tirion in order, and screen-record each session for the demo video.

## One line

Overnight, a crew of Omega agents finds README and docs code examples that no longer work against the real code. Tirion fixes the docs, and a PR only opens once the snippet runs and SonarQube's quality gate passes. You wake up to a morning report.

## Facts checked (Dec 20)

| Thing | What it is | How we use it |
|---|---|---|
| Omega (`@future-agi/omega-core` 1.7.0 on npm) | Agent framework. Exports `defineWorkflow`, `AgentWorkflowRunner`, `toolStep`, `agentStep`, `inputStep`, `outputStep`, `tool`, `ToolRegistry`, `OmegaRuntime`, `ProviderRegistry`, `CommandSubagentRunner`, `createShellSubagentProfile`, `LocalSandbox`, `FileMemoryStore` | Workflow, checkpoints, running Tirion as a subagent, memory |
| Omega cookbook | Repo `github.com/future-agi/omega`, `examples/cookbook/` | **39** crash-safe workflow (checkpoint on `workflow.checkpointed`, `runner.resume(...)`), **41** nightly schedule, **52** run a CLI as a subagent |
| Import name | Cookbook code imports `@omega/core` (workspace alias) | **Our code must import `@future-agi/omega-core`**. Never install anything from the `@omega` npm scope (hackathon rule). |
| Tirion headless | `tirion --prompt "..." -C <dir> --format result-json --prompt-permission-mode fail-on-ask` | Fixer calls this. Read `final_text`, `outcome.status`, exit code (0 ok, 1 incomplete, 75 provider down, 143 timeout). `--output-schema` forces JSON. `--allow-network=deny` closes the network. |
| Node | Omega needs >= 22.18 | You have 24.19 ✓ |

## The crew (5 Omega agents, clear hand-offs)

```
            ┌─────────── night loop (Omega, checkpointed) ───────────┐
 targets →  Scout ──► Runner ──► Fixer ──► Gatekeeper ──► Reporter
            finds      runs the   Tirion     re-runs the     morning
            snippets   snippet in rewrites   snippet, only   report
            in *.md    a sandbox; the doc    .md changed?    (md + html)
            → queue    broken? ─┐  block     Sonar gate ok?
                       works → skip          → open PR
```

| Agent | Kind of Omega step | Input → output | Writes |
|---|---|---|---|
| **Scout** | tool step (no LLM) | target repo → list of snippets `{id, file, line, lang, code}` | `state/queue.json` |
| **Runner** | tool step in `LocalSandbox` (`inheritEnv:false`, timeout 60 s) | snippet → `{ok, exitCode, stderr}` | `state/results.jsonl` |
| **Fixer** | tool step wrapping `CommandSubagentRunner` → `tirion --prompt` | broken snippet + error + lessons → edited `.md` in a git worktree | branch `docs-drift/<id>` |
| **Gatekeeper** | tool step | branch → pass/fail. Checks: (1) the new snippet runs, (2) `git diff --name-only` touches only `*.md`, (3) SonarQube Cloud quality gate for the PR is `OK` | PR (only on pass) |
| **Reporter** | agent step (LLM) | the night's ledger → morning report | `runs/<date>/morning-report.md` + `.html` |

Snippet id = `sha1(repo + file + code)`, so a re-run never handles the same snippet twice.

## Scope for v1 (don't build more until this runs overnight)

- Languages: **JavaScript/TypeScript code blocks** only (`js`, `javascript`, `ts`, `mjs`), run with `node` (TS via `npx tsx`) inside the target repo after `npm ci`.
- Targets: yaml, ajv, and xstate as the control (see "Targets").
- Skip snippets that are clearly partial (`...`, no imports and no calls). Scout marks them `skipped: partial` and the report counts them.
- Stretch, in this order: (1) learning from rejected PRs, (2) CLI flag drift (` ```bash ` lines calling the package's own CLI, checked against `--help`), (3) more languages.

## Pull-the-plug design (the rule that kills most entries)

1. Each snippet's job is one Omega workflow run. The `onEvent` handler writes `state/checkpoint.json` on every `workflow.checkpointed`, via a temp file + rename (recipe 39 pattern).
2. When a workflow finishes, append `{id, status}` to `state/ledger.jsonl` and delete the checkpoint.
3. On start: if `state/checkpoint.json` exists → `runner.resume(workflow, {input}, {checkpoint})` first. Then continue the queue, skipping ids already in the ledger.
4. Side effects must be idempotent. PR creation checks for an existing PR on branch `docs-drift/<id>` first (`gh pr list --head`). Re-running Tirion on a branch that already has the fix commit is skipped.
5. Log every step as one JSON line to `runs/<date>/night.log.jsonl`, plus a readable `runs/<date>/night.log` (`02:14 runner  snippet a1b2 in README.md:88 FAILED: TypeError ...`). On resume, log `picked up again from step N of M (snippet <id>)`. That's the line judges look for.

## Making it a real 6+ hour run

The work has to take 6 hours honestly, not `sleep(6h)`:
- Several target repos, `npm ci` per repo, a Tirion fix per broken snippet (minutes each), then **waiting for SonarQube Cloud to analyse each PR** (poll the quality gate every 2 minutes, with a timeout).
- After the queue empties, the crew keeps watching its open PRs: it re-checks each gate and records CI results until the shift ends (`SHIFT_END=06:30`). The Reporter runs at shift end.
- Heartbeat line every 10 minutes, so the log shows it was alive the whole time.

## SonarQube

- **Our repo** (the crew's code) → SonarQube Cloud project. The quality gate must pass on `main` (a submission requirement). Commit often, so judges see issues found and fixed.
- **Target forks** → also imported into SonarQube Cloud (free for public repos). Gatekeeper reads `GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>` with `SONAR_TOKEN`. No merge or "ready" label until the status is `OK`. That's the "Best" tier: Omega hands the change to Tirion, and nothing lands until SonarQube passes it.

## Trust and safety (the "would a real team leave this running" score, 20 pts)

- Only docs change. Gatekeeper rejects any diff touching a non-`.md` file.
- Every fix is proven by running it, not by trusting the model.
- The crew never merges. It opens PRs and labels them `night-shift`.
- Tirion runs with `--prompt-permission-mode fail-on-ask --allow-network=deny`, in a throwaway git worktree.
- Snippets are untrusted code. They run in `LocalSandbox` with no inherited env (no tokens leak), a timeout, and only on **your own forks**. A Docker sandbox would be better. Mention it as the next step in the README.
- Budget cap: at most N Tirion calls per night (`MAX_FIXES=25`), plus the cost from Tirion's `usage.session` in the report.

## Morning report (separate AirPods prize)

`runs/<date>/morning-report.md` (+ a one-page HTML version). Short and honest:

```
Good morning. Night shift 22:30 → 06:30 (8h 00m), 3 repos.

  142 snippets found · 97 ran fine · 31 skipped (partial) · 14 broken
  11 fixed and proven · 3 couldn't fix (see below)
  PRs: 9 open, gate passed · 2 waiting on Sonar
  03:12 process stopped · 03:13 picked up again at snippet 58/142, no work repeated
  Tirion spend: $1.84

Needs you: 9 PRs to review → links
What went wrong: 3 snippets need a real API key; 1 Tirion fix ran but changed the example's meaning, so Gatekeeper rejected it.
```

## Repo layout Tirion should produce

```
src/
  agents/scout.mjs runner.mjs fixer.mjs gatekeeper.mjs reporter.mjs
  night.mjs          # the loop: queue, workflows, checkpoint, resume, shift end
  workflow.mjs       # defineWorkflow for one snippet
  state.mjs          # atomic writes, ledger, checkpoint
  log.mjs            # jsonl + readable log
targets.json         # [{repo, fork, sonarProjectKey}]
runs/                # logs + morning reports (committed)
state/               # gitignored
test/                # node:test: scout parsing, checkpoint resume, gatekeeper diff check
.env.example         # ANTHROPIC_API_KEY or other model key, GITHUB_TOKEN, SONAR_TOKEN
README.md            # what it does, how to run, tools used (Tirion, Omega, SonarQube, Claude Code for planning)
```

## Timeline (today is Sun, Dec 20)

| When | Goal | Done when |
|---|---|---|
| **Dec 20** | Accounts + skeleton. Register, install Tirion, pick a model, SonarQube Cloud, pick targets. Prompts 1–2 | `npm test` passes; Scout lists snippets of a real target |
| **Dec 21 day** | Prompts 3–5: Runner, Fixer, Gatekeeper | One real broken snippet → PR with a passing gate, start to finish |
| **Dec 21 night** | Prompt 6 + **first full overnight run (rehearsal)** | Morning of Dec 22 you have a log. Even a broken one tells you what to fix |
| **Dec 22 day** | Fix what broke, prompt 7 (report), Sonar issues cleanup, record pull-the-plug | Gate green on `main` |
| **Dec 22, by 10 PM IST** | **Start the final 6+ hour run** | — |
| **Dec 23** | Morning report, ≤3-min video, README, posts on X + LinkedIn, feedback form, submit before 11:59 PM IST | Submitted |

Running the rehearsal on Dec 21 night is the main safety net. If the final run fails, you still have a 6-hour log.

## Targets (picked Dec 20 from a scan of 34 libraries)

I extracted every JS/TS doc example that imports the package in 34 popular libraries (~2,300 examples) and ran each one. Drift is rare in well-kept libraries. Only two had real, provable drift:

| Target | Why | Confirmed broken examples (Dec 20) | Run against |
|---|---|---|---|
| **eemeli/yaml** (main = 3.0 prerelease) | Docs still describe APIs that main's source removed | `import { Lexer } from 'yaml'` (README.md:142, docs/01_intro.md:105): source now exports `lex`. `import YAML from 'yaml'` (docs/02_parse_stringify.md:17): no default export anymore. `createNode`, `createPair`, `findPair` from `yaml/util` (docs/06_custom_tags.md:226): no longer exported | **The repo's own build** (`npm ci && npm run build`). npm `latest` is 2.9.1, so testing against it gives false alarms |
| **ajv-validator/ajv** | Examples break in plain Node ESM (Node 22+) | 11 examples: extensionless subpath imports (`ajv/dist/2019`, `ajv/dist/2020`, `ajv/dist/jtd`) fail because ajv has no `exports` map. The fix is `.js`. JSON imports (`ajv/dist/refs/*.json`) need `with { type: "json" }`. Files: docs/json-schema.md, docs/api.md, docs/guide/combining-schemas.md, docs/guide/schema-language.md, docs/json-type-definition.md | npm `ajv@8.20.0` (= repo version) |
| **statelyai/xstate** (control) | 174 examples on a v6 beta. They all match the repo's own source, so the crew should report **0 drift** here. That proves it doesn't cry wolf | none expected | The repo's own build (6.0.0-beta.13) |

Leave out of the ajv run: examples in `docs/guide/typescript.md`. They're TypeScript with bundler-style resolution, where extensionless imports are fine.

Fork all three to your account and import the forks into SonarQube Cloud. Open PRs **on your forks**. yaml's main is a work-in-progress major, so before you send any fix upstream, look at its open issues and PRs about the v3 docs.

## What the scan taught us about the Runner (must-haves, not stretch)

Run naively, 40–70% of examples "fail", and almost all of those are false alarms. The Runner must classify every failure. Only the `drift` class goes to the Fixer:

| Class | Signal | Action |
|---|---|---|
| `drift` | `does not provide an export named`, `is not a function`, `is not a constructor`, `ERR_PACKAGE_PATH_NOT_EXPORTED` or `Cannot find module` **for the target package itself**, `ERR_IMPORT_ATTRIBUTE_MISSING` | → Fixer |
| `needs-deps` | `Cannot find package 'X'` where X is another package | skip, count in the report |
| `needs-fixtures` | `ENOENT`, imports of `./something` | skip, count |
| `expected-throw` | the snippet's comments say it throws (`// throws`, `=> ZodError`, `// Error`) | skip |
| `context` | `ReferenceError`, `SyntaxError` from a fragment, a TS `enum` under type stripping | skip, count as partial |
| `ts-type-import` | missing export of a name used only as a type | skip. Run TS with `--experimental-transform-types`, or treat as a type |

Also skip these paths: `CHANGELOG*`, `.changeset/`, `migrat*`, `blog/`, `docs-v*`/`docs/v*` (old versions on purpose), translated copies (`i18n/`, `README_XX.md`, `*_zh-CN*`).

**Version rule:** run the examples against the version the docs describe. If the repo's `package.json` version is newer than npm `latest`, build the repo and link it. Otherwise install that exact version from npm.

## Demo video (≤3 min) shot list

1. 0:00–0:20: the problem (a README example that throws).
2. 0:20–0:50: Tirion building the crew (sped-up clips from your recordings).
3. 0:50–1:40: the night: log scrolling, one snippet going Scout → Runner (FAIL) → Fixer (Tirion) → Gatekeeper (Sonar gate OK) → PR.
4. 1:40–2:20: pull the plug: close the terminal mid-Fixer, restart, and the log says "picked up again from step N". Show no duplicate PR.
5. 2:20–3:00: the morning report + a real PR on a real repo.
