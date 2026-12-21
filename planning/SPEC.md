# Upgrade Night Crew: spec

Night Shift hackathon (WeMakeDevs). Submissions close **Wed, Dec 23, 11:59 PM IST**.

> Planning notes written with Claude Code. **Tirion builds the code** (FAQ: "Tirion has to be the main tool you build with. List any other tools you used in your README."). Paste the prompts in `CHECKLIST.md` into Tirion in order, and screen-record each session: the rules say the video "should show Tirion building your project".

> **Direction change, Dec 20 night.** We started as "Docs Drift Fixer" and switched. Docs fixes only touch `.md` files, which SonarQube doesn't analyse, so the quality gate would have been decoration, and real drift was ~4 one-line fixes. The foundation from prompt 1 (state, log, env, CI) carries over.

## One line

Every team has a pile of red Dependabot PRs nobody touches, because a major version broke the code. Overnight, a crew of Omega agents picks them up: it finds out *why* each one is red, hands the real code breaks to Tirion, proves each fix on the project's own CI, and only marks it ready once SonarQube's quality gate passes. You wake up to green PRs and a morning report.

## Why this wins on the scorecard

| Criterion (pts) | How this project earns it |
|---|---|
| Tirion + SonarQube (25) | Tirion writes real code changes (src, tests, config) for breaking upgrades. SonarQube analyses exactly those changes on each PR, so the gate can actually fail and send the work back. |
| Omega (25) | One long workflow per upgrade (prepare → CI → fix → CI → gate) with waits of minutes, checkpointed at every step. Memory of what fixed which package carries across repos. |
| Work together (20) | The organisers' "Best" tier, literally: Omega hands every code change to Tirion, and nothing is marked ready until SonarQube passes it. |
| Real team would run it (20) | Stale red Dependabot PRs are a universal chore. Proof comes from the repo's own CI, not the model's word. No target code ever runs on your machine. |
| Demo (10) | A real repo with 8 red PRs that turn green by morning. |

## Facts checked (Dec 20)

| Thing | What it is | How we use it |
|---|---|---|
| Omega (`@future-agi/omega-core`) | Agent framework: `defineWorkflow`, `AgentWorkflowRunner`, `toolStep`, `agentStep`, `inputStep`, `outputStep`, `tool`, `ToolRegistry`, `CommandSubagentRunner`, `createShellSubagentProfile`, `LocalSandbox`, `FileMemoryStore`, built-in `github-copilot` provider | Workflow per upgrade, checkpoints, Tirion as a subagent, memory, Reporter model |
| Omega cookbook | `github.com/future-agi/omega`, `examples/cookbook/` | **39** crash-safe workflow (checkpoint on `workflow.checkpointed`, `runner.resume(...)`), **36** branch edges, **41** nightly schedule, **52** run a CLI as a subagent |
| Import name | Cookbook imports `@omega/core` (workspace alias) | **Our code imports `@future-agi/omega-core`**. Never install anything from the `@omega` npm scope (hackathon rule). |
| Tirion headless | `tirion --prompt "..." -C <dir> --format result-json --prompt-permission-mode fail-on-ask --allow-network=deny --output-schema <file>` | Fixer. Read `final_text`, `outcome.status`, `structured_output`, `usage.session`, exit code (0 ok, 1 incomplete, 75 provider down, 130/143 interrupted). |
| Model access | No API keys | Tirion: Claude plan sign-in. Reporter: Omega `github-copilot` sign-in from `omega setup`. |
| Target CI | All three forks run CI on `pull_request` into the default branch | A **draft PR on the fork** triggers the test run. That's our sandbox. |
| Node | Omega needs >= 22.18 | You have 24.19 ✓ |

## The crew

```
            ┌──────────────── one Omega workflow per red Dependabot PR (checkpointed) ────────────────┐
 targets → Scout ──► Prep ──► CI Watcher ──► Triage ──► Fixer (Tirion) ──► CI Watcher ──► Gatekeeper ──► Reporter
           red        branch    waits for     why red?    edits code       re-runs        policy + CI     morning
           Dependabot on fork   fork CI,      base /      in a worktree,   the fork's     green + Sonar   report
           PRs        + draft   pulls the     flaky /     pushes           CI             gate OK →
           upstream   PR        failing log   code-break  ◄── loop, max 3 attempts ──┘     ready for review
```

| Agent | Kind of Omega step | Input → output | Side effects |
|---|---|---|---|
| **Scout** | tool step (no LLM) | target → list of upstream Dependabot/Renovate PRs with failing checks: `{id, repo, upstreamPr, title, package, from, to, headSha, body}`. id = `<repo>#<pr>@<headSha short>` | `state/queue.json` |
| **Prep** | tool step | job → branch `night-shift/pr-<n>` on the fork = fork default branch + Dependabot's commit(s) (`git fetch upstream pull/<n>/head`, then merge), pushed; a **draft** PR on the fork, labelled `night-shift` | branch + draft PR (idempotent: reuse if they exist) |
| **CI Watcher** | tool step | branch + head sha → waits for every check run on that sha (GitHub Checks API), then returns `{conclusion, failedJobs, logExcerpt}`. The excerpt is the ~80 lines around the first `##[error]`, ANSI stripped | stores the run ids in the checkpoint, so a restart re-polls the same run instead of pushing again |
| **Triage** | tool step (no LLM) | CI result → class. `base-broken`: the fork's default branch fails the same way (CI rot, not the upgrade). `flaky-infra`: network/cache/runner errors (`Cache service responded`, `ETIMEDOUT`, `ECONNRESET`, `rate limit`) → re-run once. `code-break`: anything else → Fixer. `passing`: already green → straight to Gatekeeper | — |
| **Fixer** | tool step wrapping `CommandSubagentRunner` → `tirion --prompt` | job + failing log + the Dependabot PR's release notes (its body) + lessons → code changes in a local git worktree, one commit, pushed | commit `fix: make <package> <to> work (night-shift)` |
| **Gatekeeper** | tool step | branch → pass/fail. (1) diff policy, (2) all fork CI checks green, (3) SonarQube Cloud gate `OK` for the fork PR | pass: PR marked ready for review + label `night-shift:ready`. Fail: PR comment with the reasons, then back to Fixer if attempts remain |
| **Reporter** | agent step (LLM, `github-copilot`) | the night's ledger → morning report | `runs/<date>/morning-report.md` + `.html` |

**Base-broken is handled once per repo, first.** If the fork's default branch fails CI on its own, Prep creates `night-shift/base` and the Fixer fixes the base (usually the workflow file: outdated actions, dead Node versions). Every upgrade branch in that repo is then built on top of the base fix. Example: barrelsby's 8 red PRs all fail with `Cache service responded with 400` from an outdated `setup-node` cache, even the patch bumps.

## Diff policy (Gatekeeper rejects any of these)

- The bump itself is reverted or the version is pinned back.
- A test is deleted, skipped or weakened: removed test files, `.skip`/`.only`/`xit`, fewer `it(`/`test(` calls than before, lowered coverage thresholds.
- Errors silenced instead of fixed: new `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, `any` casts added to make types pass.
- Files outside the repo's source, tests, config and CI workflow files. Lockfile changes only when the package manager produced them.
- More than `MAX_DIFF_LINES=400` changed lines (that's a migration a human should own).

## Scope for v1 (don't build more until this runs overnight)

- npm projects (package-lock.json) whose CI is GitHub Actions. yarn/pnpm: Scout lists them as "unsupported package manager" and moves on.
- Targets: barrelsby, passport-saml, leasot (see "Targets").
- At most `MAX_ATTEMPTS=3` Tirion attempts per upgrade and `MAX_FIXES=25` Tirion calls per night.
- Required after the overnight loop works: Prompt 6b (judge demo), Prompt 7 (Reporter), Prompt 8 (memory), Prompt 9 (real-world mode).
- Stretch: grouped Dependabot PRs (several packages in one PR), yarn/pnpm.

## Pull-the-plug design

1. Each upgrade is one Omega workflow run. The `onEvent` handler writes `state/checkpoint.json` on every `workflow.checkpointed`, via a temp file + rename (recipe 39 pattern).
2. When a workflow finishes, append `{id, status, attempts, prUrl, gate}` to `state/ledger.jsonl` and delete the checkpoint.
3. On start: if `state/checkpoint.json` exists → `runner.resume(workflow, {input}, {checkpoint})` first, then continue the queue, skipping ids already in the ledger.
4. Every side effect is idempotent. Prep reuses an existing branch and PR. The Fixer skips an attempt whose commit is already on the branch (commit message carries `night-shift attempt <n>`). CI Watcher re-polls the run ids saved in the checkpoint.
5. Log every step as one JSON line to `runs/<date>/night.log.jsonl`, plus a readable `runs/<date>/night.log` (`02:14  ci       passport-saml#994 attempt 1: 3 jobs failed (ERR_REQUIRE_ESM)`). On resume: `picked up again from step N of M (passport-saml#994)`. That's the line judges look for.

Long CI waits make the test natural: pull the plug while the crew is waiting on CI, restart, and it carries on polling the same run.

## Why the night really takes 6+ hours

No `sleep`. Each upgrade is: push → wait for CI (1–4 min per run, several jobs) → Triage → Tirion (minutes) → push → wait for CI → wait for SonarQube to analyse the PR (polled every 2 minutes) → maybe another attempt. With ~14 red PRs across 3 repos plus base fixes, that's hours of real waiting and work. After the queue empties, the crew keeps watch until `SHIFT_END`: every 30 minutes it checks upstream for new red Dependabot PRs and re-checks gates still "waiting". Heartbeat line every 10 minutes.

## Trust and safety (the "would a real team leave this running" score, 20 pts)

- **No target code runs on your machine.** The repos' installs and tests run on GitHub's throwaway runners, in your forks, through their own CI. Tirion only edits files, with `--allow-network=deny` and `fail-on-ask`, in a throwaway git worktree.
- The proof is the project's own test suite on its own CI, plus SonarQube, not the model's word.
- The crew never merges and never touches upstream. It works on draft PRs in your forks and marks them ready only after the gate.
- Tokens: `GITHUB_TOKEN` is fine-grained and limited to the forks. It is never passed to Tirion (`inheritEnv: false`).
- Budget: `MAX_ATTEMPTS`, `MAX_FIXES`, `MAX_DIFF_LINES`, and Tirion's cost per fix from `usage.session` in the report.

## SonarQube

- **Our repo** → SonarQube Cloud project, gate passing on `main` (submission requirement). Commit often so judges see issues found and fixed.
- **Target forks** → imported into SonarQube Cloud (Automatic Analysis). Gatekeeper reads `GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<key>&pullRequest=<fork PR number>` with `SONAR_TOKEN`. On `ERROR`, it reads the failing conditions and new issues (`GET /api/issues/search?componentKeys=<key>&pullRequest=<n>&resolved=false`) and gives them to Tirion as the next attempt's task. That's the gate sending work back, visibly.

## Memory (Omega memory, Prompt 8)

`@future-agi/omega-memory`, file-backed under `state/memory`:
- **Per package, across repos** (procedural): after a proven fix, store "how `chai` 4→6 was fixed" (summary + diff stats). When another repo has the same bump, the Fixer gets it as a hint.
- **Per repo** (from reviews): `npm run review` reads closing comments on rejected night-shift PRs and stores them as lessons for that repo.
The Reporter lists what was learned.

## Morning report (separate AirPods prize)

`runs/<date>/morning-report.md` (+ one-page HTML). Short and honest:

```
Good morning. Night shift 22:30 → 06:30 (8h 00m), 3 repos, 14 red Dependabot PRs.

  barrelsby: CI itself was broken (Node 12–17 + old cache action). Fixed the base once → 6 PRs went green with no code change.
  6 code breaks handed to Tirion: 4 fixed and proven on CI + Sonar gate · 2 gave up (see below)
  03:12 process stopped · 03:13 picked up again at passport-saml#994 step 4 of 7, no work repeated
  Sonar sent 1 fix back (new code smell); Tirion's 2nd attempt passed.
  Tirion spend: $2.10 · CI minutes used: 96

Needs you: 10 PRs ready to review → links
What went wrong: leasot#343 needs typedoc to support TypeScript 7 first, no release yet. Gave up after 3 attempts.
```

## Repo layout Tirion should produce

```
src/
  agents/scout.mjs prep.mjs ciwatch.mjs triage.mjs fixer.mjs gatekeeper.mjs reporter.mjs
  github.mjs         # small REST helper (fetch + GITHUB_TOKEN), paging, rate-limit backoff
  night.mjs          # the loop: queue, workflows, checkpoint, resume, watch, shift end
  workflow.mjs       # defineWorkflow for one upgrade
  cli.mjs            # scan / run / demo commands
  state.mjs log.mjs env.mjs   # from prompt 1
targets.json         # [{name, upstream, fork, defaultBranch, sonarProjectKey}]
runs/                # logs + morning reports (committed)
state/  work/        # gitignored
test/                # node:test; stubs for GitHub, CI and tirion live only here
.env.example         # GITHUB_TOKEN, SONAR_TOKEN, SONAR_ORG, SHIFT_END, MAX_* (no model key)
README.md
```

## Targets (picked Dec 20 from a search of 2,847 failing Dependabot PRs)

I searched open Dependabot PRs with failing checks for common breaking packages, kept repos with 150+ stars that use npm and GitHub Actions, and read the failing CI logs.

| Target | Red Dependabot PRs | Why they're red (from the CI logs) | What the crew must do |
|---|---|---|---|
| **bencoveney/barrelsby** (604★) | 8, oldest July 2026: yargs 17→18, prettier 3.9, @types/node 26, js-yaml, browserslist, brace-expansion, snyk, @types/signale | Every PR fails in seconds: `Cache service responded with 400` on Node 12–17 jobs. The CI is rotten, not the upgrades. yargs 18 is ESM-only, a real code break for its CommonJS build | Base fix (workflow: current setup-node, Node 20/22/24), then most PRs go green on top; Tirion fixes the yargs 18 code |
| **node-saml/passport-saml** (881★) | 5, since Sept: chai 4→6, mocha 11→12, @types/node 26, eslint-plugin-mocha 12, serialize-javascript+mocha | chai 6: `ERR_UNKNOWN_FILE_EXTENSION ".ts"` (ESM-only chai vs ts-node CJS tests). mocha 12: `ERR_REQUIRE_ESM` and drops Node 18 | Tirion migrates the test setup (mocha config/loader, chai imports) and the CI Node matrix |
| **pgilad/leasot** (816★) | 1, Dec 16: typescript 6→7 | `ERESOLVE`: typedoc's peer range stops at TS 6 | Tirion must bump typedoc too, or report honestly that no compatible typedoc exists yet. A good "gave up, here's why" case |

All three are forked to Aryan7098. Each fork needs: Actions enabled, a SonarQube Cloud project, and the GitHub token extended to it (CHECKLIST 0.6).

Upstream: once a fix is proven, you (not the bot) can comment on the original Dependabot PR with a link, or open a PR upstream. That's real-world proof for the video.

## Real-world mode (Prompt 9)

- `night-shift scan <owner/repo>`: read-only, needs only a GitHub token with public read. Lists the repo's red Dependabot PRs and triages each from its CI logs (base-broken / flaky / code-break, with the key error line). Useful on its own for any maintainer.
- `night-shift run <owner/repo>`: the full crew on a repo you own (no fork needed): branches and PRs in that repo, never merges.
- `npm run demo`: judge mode, 2 minutes, no accounts (see Prompt 6b).

## Demo video (≤3 min) shot list

1. 0:00–0:20: the problem: barrelsby's PR list, 8 red Dependabot PRs, the oldest from July.
2. 0:20–0:50: Tirion building the crew (sped-up clips from your recordings).
3. 0:50–1:40: the night: log scrolling, one upgrade going Scout → Prep → CI red → Triage (code-break) → Tirion → CI green → Sonar gate OK → ready for review.
4. 1:40–2:15: pull the plug while it waits on CI; restart; "picked up again from step N"; no duplicate push or PR.
5. 2:15–2:45: the morning report.
6. 2:45–3:00: real world: `night-shift scan` on a repo it has never seen, and the comment on the upstream Dependabot PR.
