# Night Shift: the whole run, start to end

**Project: Upgrade Night Crew.** It fixes the red Dependabot PRs nobody touches, overnight. (Switched from "Docs Drift Fixer" on Dec 20 night; see the note at the top of SPEC.md.)

Every command and every Tirion prompt, in order. Copy them from here.
Deadline: **Wed, Dec 23, 11:59 PM IST**. Design details are in `SPEC.md` (Tirion reads it; you don't have to).

Commands are PowerShell. Prompts go into Tirion's chat box. Do one prompt at a time, check its **Done when**, then move on. **Screen-record every Tirion session**: the rules say the video "should show Tirion building your project". Use Sonnet in Tirion for building; save Opus for a hard bug.

---

## PHASE 0: Setup

**Done**
- [x] Node 24.19, git, GitHub CLI signed in as Aryan7098, registered for Night Shift, starred future-agi/omega
- [x] Tirion installed (Claude plan sign-in), `omega setup` done (github-copilot / gpt-4o)
- [x] SonarQube Cloud org `aryan7098` (`SONAR_ORG`), project `Aryan7098_night-shift-docs-drift` for our repo
- [x] `.env` has `GITHUB_TOKEN`, `SONAR_TOKEN`, `SONAR_ORG`
- [x] Prompts 1–2 of the old plan built: state, log, env, CI, docs Scout (the Scout gets replaced in prompt 2)
- [x] Forks for the new targets: Aryan7098/barrelsby, Aryan7098/passport-saml, Aryan7098/leasot

**0.6 New setup for the switch (~15 min)**

1. Rename our repo so the name matches the project (GitHub redirects the old URL; the SonarQube key stays the same):
```powershell
cd "C:\Users\azure\Documents\Projects\Night Shift"
```
```powershell
gh repo rename upgrade-night-crew --repo Aryan7098/night-shift-docs-drift --yes; git remote set-url origin https://github.com/Aryan7098/upgrade-night-crew.git
```
2. Turn on Actions in each fork: open each link, click **"I understand my workflows, go ahead and enable them"**:
   - github.com/Aryan7098/barrelsby/actions
   - github.com/Aryan7098/passport-saml/actions
   - github.com/Aryan7098/leasot/actions
3. ✅ Nothing to do: GitHub already keeps scheduled workflows (stale bots, Snyk, CodeQL) off on forks (`disabled_fork`).
4. SonarQube Cloud → **+** → Analyze new project → pick `barrelsby`, `passport-saml`, `leasot` → Set up, Automatic Analysis on. Check the project keys are `Aryan7098_barrelsby`, `Aryan7098_passport-saml`, `Aryan7098_leasot` (each project → Information). If they differ, fix them in prompt 2's targets.json.
5. Edit your GitHub token (github.com/settings/personal-access-tokens → your token → Edit):
   - Repository access: **only** `barrelsby`, `passport-saml`, `leasot` (remove yaml/ajv/xstate)
   - Permissions: **Contents** read/write, **Pull requests** read/write, **Workflows** read/write (the base fix edits CI files), **Actions** read/write (CI logs, and re-running flaky jobs), **Commit statuses** read
   - The token value doesn't change, so `.env` stays as it is.

**Done when:** each fork's Actions tab shows its workflows, and SonarQube lists the 3 new projects.

---

## PHASE 1: Switch the build (Sun, Dec 20 night / Mon, Dec 21 morning)

Open Tirion in the project folder (start the screen recording first):
```powershell
cd "C:\Users\azure\Documents\Projects\Night Shift"
```
```powershell
tirion
```

### Prompt 2: switch to Upgrade Night Crew + Scout
```
Read planning/SPEC.md again from the top: the project changed direction (see the note at the top). We are now building "Upgrade Night Crew".

1. Clean up: delete src/agents/scout.mjs, test/scout.test.mjs and test/fixtures/scout (the docs Scout). Keep src/state.mjs, src/log.mjs, src/env.mjs and their tests. Delete runs/ (trial logs). In package.json set name "upgrade-night-crew" and the description from SPEC.md "One line". Update README.md's title and one-liner. Our repo is now github.com/Aryan7098/upgrade-night-crew; update the git remote if it isn't already.

2. Replace targets.json with exactly:
[
  {"name":"barrelsby","upstream":"bencoveney/barrelsby","fork":"Aryan7098/barrelsby","defaultBranch":"master","sonarProjectKey":"Aryan7098_barrelsby"},
  {"name":"passport-saml","upstream":"node-saml/passport-saml","fork":"Aryan7098/passport-saml","defaultBranch":"master","sonarProjectKey":"Aryan7098_passport-saml"},
  {"name":"leasot","upstream":"pgilad/leasot","fork":"Aryan7098/leasot","defaultBranch":"main","sonarProjectKey":"Aryan7098_leasot"}
]

3. src/github.mjs: a small GitHub REST helper on fetch with GITHUB_TOKEN: get/post/patch, Link-header paging, and backoff on 403/429 rate limits (respect retry-after / x-ratelimit-reset). Never log the token or a URL containing it.

4. src/agents/scout.mjs: scout(target) lists open PRs on target.upstream authored by dependabot[bot] or renovate[bot] whose head commit has at least one failed check run (GET /repos/{upstream}/commits/{sha}/check-runs, conclusion failure/timed_out) or a failed combined status. Parse the title: "Bump X from A to B", "Bump X from A to B in /dir", "Bump A and B" (several packages), "bump the <group> group ..." (grouped). For v1 skip grouped PRs and PRs "in /<subdir>", logging "skipped (grouped)" / "skipped (subdirectory)". Each job: {id, repo, upstreamPr, title, packages:[{name, from, to}], headSha, body, createdAt}, with id = "<name>#<pr>@<first 7 of headSha>". Write the jobs to state/queue.json (replace only this repo's jobs) and log one line per PR ("scout  passport-saml#994 chai 4.5.0→6.3.0, red since 2026-09-27").

"node src/agents/scout.mjs <name>" scouts one target and prints the jobs.

Tests (node:test, stubbed fetch with fixture JSON): title parsing for all four title shapes, the failing-check filter, paging, and the skip rules. Keep SonarQube checks passing. Commit and push.
```
**Check:**
```powershell
npm test
```
```powershell
node src/agents/scout.mjs barrelsby
```
**Done when:** barrelsby lists about 8 red PRs (yargs, prettier, @types/node, js-yaml, browserslist, brace-expansion, snyk, @types/signale), passport-saml about 5, leasot 1, and the tests pass.

---

## PHASE 2: The crew (Mon, Dec 21, daytime)

### Prompt 3: Prep, CI Watcher, Triage (the fork's CI is our sandbox)
```
Following planning/SPEC.md ("The crew", "Pull-the-plug design"), build three tool modules. No target code ever runs on this machine: installs and tests run on the fork's GitHub Actions.

src/agents/prep.mjs
- syncFork(target): POST /repos/{fork}/merge-upstream {branch: defaultBranch}, so the fork's default branch matches upstream. Log the result.
- clone(target): a blob-less clone (git clone --filter=blob:none) of the fork into work/<name>, with an "upstream" remote; reuse and fetch if it exists. Push over https with the token in an http.extraheader, never in the remote URL or the log.
- checkBase(target): branch night-shift/base = default branch + one empty commit "chore: night-shift CI health check" (git commit --allow-empty), pushed, plus a draft PR on the fork titled "[night-shift] CI health check" (label night-shift). Returns the PR and head sha. Reuse the branch and PR if they exist.
- prepUpgrade(job, baseRef): git fetch upstream pull/<upstreamPr>/head, create night-shift/pr-<upstreamPr> from baseRef (the fork default branch, or night-shift/base when the base needed a fix: state/base-<name>.json says which), merge FETCH_HEAD with --no-edit. On a merge conflict: abort and return {status:"needs-human", reason:"merge conflict"}. Push, then open a draft PR on the fork into the default branch: title "[night-shift] <upstream title>", body linking the upstream PR, label night-shift. Idempotent: reuse an existing branch and PR.

src/agents/ciwatch.mjs
- waitForCi(fork, sha, {timeoutMin: 40}): poll GET /repos/{fork}/commits/{sha}/check-runs every 30 s until all are completed. If no check runs appear within 5 minutes, return {conclusion:"no-ci"} and log "no CI ran: enable Actions on the fork". Success, neutral and skipped count as pass. Return {conclusion: "success"|"failure"|"timeout"|"no-ci", failedJobs:[{name, jobId, url}], logExcerpt, runIds}.
- logExcerpt: for the first failed job, GET /repos/{fork}/actions/jobs/{job_id}/logs, strip ANSI codes and the timestamp prefix, and keep the 80 lines before the first "##[error]" (or the last 80 lines). Cap at 8 KB.
- The caller saves runIds in the checkpoint; waitForCi(…, {runIds}) re-polls those runs instead of waiting for new ones (restart safety).

src/agents/triage.mjs: triage(ciResult, baseResult) → class, plain code, no LLM:
- "passing": conclusion success.
- "flaky-infra": the excerpt matches network/runner errors (Cache service responded, ETIMEDOUT, ECONNRESET, EAI_AGAIN, 502/503, rate limit, "The operation was canceled" without a test failure). The caller re-runs failed jobs once (POST /repos/{fork}/actions/runs/{id}/rerun-failed-jobs).
- "base-broken": the base check failed, and this failure's first error line matches the base's.
- "code-break": anything else.
- "no-ci" / "timeout": passed through.
Return {class, keyLine} where keyLine is the most telling error line (for the log and the report).

"node src/agents/prep.mjs <name> base" runs syncFork + checkBase + waitForCi + triage and prints the class. "node src/agents/prep.mjs <name> <upstreamPr>" preps one upgrade and does the same.

Tests with stubbed GitHub and git: idempotent re-prep, the no-ci timeout, re-polling saved runIds, and triage on real excerpts: barrelsby's "##[error]Cache service responded with 400" is flaky-infra the first time and base-broken when the base fails the same way; passport-saml's "Error [ERR_REQUIRE_ESM]: require() of ES Module .../mocha/lib/cli/parse-args.js" is code-break. Commit and push.
```
**Check** (each takes a few minutes while CI runs):
```powershell
node src/agents/prep.mjs barrelsby base
```
```powershell
node src/agents/prep.mjs passport-saml 994
```
**Done when:** barrelsby's base check comes back **base-broken** (its CI is rotten), passport-saml#994 comes back **code-break** with the chai/ts error as keyLine, and you can see both draft PRs on your forks.

### Prompt 4: Fixer (Omega hands the code change to Tirion)
```
Following planning/SPEC.md, build src/agents/fixer.mjs. This is the hand-off from Omega to Tirion: build it the way cookbook 52 runs a CLI as a subagent (CommandSubagentRunner + createShellSubagentProfile, LocalSandbox with inheritEnv:false so no token reaches Tirion).

fix(job, ci, attempt, lessons):
1. In work/<name>, create or reuse a git worktree of branch night-shift/pr-<n> (or night-shift/base for a base fix) at work/wt/<name>-<n>. If the branch already has a commit with "night-shift attempt <attempt>" in its message, skip to step 4 (idempotent after a restart).
2. Run Tirion headless in that worktree:
   tirion --prompt <task> -C <worktree> --format result-json --prompt-permission-mode fail-on-ask --allow-network=deny --output-schema <schema>
   Task for an upgrade: "This repo's CI fails after upgrading <packages from → to>. Make the code work with the new version. Here is the failing CI log: <excerpt>. Here are the upgrade's release notes from the Dependabot PR: <body, trimmed to 6 KB>. <lessons as 'Past fixes and reviewer feedback to follow'>. <on attempt 2+: 'Your previous attempt still failed with: <new excerpt>' or 'SonarQube rejected it: <issues>'>. Rules: keep the new version (never revert or pin back the bump); never delete, skip or weaken tests; never add @ts-ignore, @ts-expect-error, eslint-disable or any-casts to hide errors; change as little as possible; you cannot run commands, CI will test your change."
   Task for a base fix: "This repo's CI fails before any upgrade. Fix the CI so it runs on supported runners: here's the log: <excerpt>. Prefer updating .github/workflows (current actions/checkout and actions/setup-node major versions, Node versions that the package's engines field and its dependencies support). Don't change source code unless the log requires it."
   Schema: {changed: boolean, summary: string, filesChanged: string[], confidence: "low"|"medium"|"high"}.
3. Parse result-json: outcome.status, structured_output, usage.session cost. Exit 75 or 130/143: return {status:"retry-later"}. Exit 1 or changed:false: return {status:"gave-up", reason: final_text trimmed}.
4. Commit everything with message "fix: make <package> <to> work (night-shift attempt <attempt>)" (or "ci: fix workflow (night-shift attempt <attempt>)"), push, and return {status:"pushed", sha, summary, filesChanged, costUsd}.
Log each step with the cost.

Breaking-change flag: if Tirion's diff removes a Node version from a CI matrix or raises package.json "engines", the job is NOT a plain fix. Keep it a draft, set needsHuman:"drops Node <v>" in state, put that line at the top of the PR body, and log it. Real case: passport-saml#994 (chai 6) fails only on Node 18; engines says ">= 18". Dropping 18 may be the right call, but that's the maintainer's decision, not the crew's. Prefer a fix that keeps every supported Node version; drop one only if the log shows that's the only way.

Also fix one log line in ciwatch: on a re-run GitHub cancels the remaining matrix jobs once one fails, so say "1 failed, 3 cancelled of 4 jobs", not "4 of 4 jobs failed". Treat cancelled as failed for the triage result.

"node src/agents/fixer.mjs <name> <upstreamPr|base>" runs one attempt for a prepped job, using its last CI excerpt from state.
Test: stub the tirion command with a small script (like cookbook 52's reviewer-cli.mjs) that edits a file and prints result-json; check the commit message, idempotent skip, and the exit-code mapping. Commit and push.
```
**Check:**
```powershell
node src/agents/fixer.mjs barrelsby base
```
```powershell
git -C work/wt/barrelsby-base show --stat
```
Then watch CI on the base PR (Actions tab of your barrelsby fork).

**Done when:** Tirion's commit touches only the workflow file (or what the log needed), and the base PR's CI goes **green**. That alone should turn most of barrelsby's red PRs green.

### Prompt 5: Gatekeeper (nothing is ready until CI and SonarQube pass it)
```
Following planning/SPEC.md ("Diff policy", "SonarQube"), build src/agents/gatekeeper.mjs.

gate(job, ci):
1. Diff policy on git diff <default>...<branch> in the worktree, excluding Dependabot's own commit (compare against the merge of the upstream PR head): reject a reverted or pinned-back bump; deleted test files; added .skip/.only/xit/xdescribe; fewer it(/test( calls than before; lowered coverage thresholds; newly added @ts-ignore/@ts-expect-error/eslint-disable/"as any"; files outside src, lib, test(s), spec, config files and .github/workflows; more than MAX_DIFF_LINES (default 400) changed lines. Each rejection has a reason string.
2. ci.conclusion must be "success" for all checks on the branch head.
3. Poll SonarQube Cloud: GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<target.sonarProjectKey>&pullRequest=<fork PR number> with SONAR_TOKEN, every 2 minutes, up to 30 minutes. OK → pass. ERROR → fetch GET /api/issues/search?componentKeys=<key>&pullRequest=<n>&resolved=false and return {status:"gate-failed", issues} so the next Fixer attempt gets them. Timeout → "waiting".
4. Pass: mark the fork PR ready for review (GraphQL markPullRequestReadyForReview), add label night-shift:ready, and comment a summary: the key error before, what Tirion changed, CI and Sonar results, Tirion cost. Fail: comment the reasons on the PR.
5. needsHuman set (e.g. "drops Node 12, 14, 16, 17"): never mark ready even if everything passes. Comment the summary plus the needsHuman reason and return "needs-human".
6. Sonar answering "Component ... of pull request 'N' not found" means no PR analysis exists yet: keep polling inside the 30 minutes, then return "waiting" with reason "SonarQube has not analysed PR N" (never treat it as passed).
7. Every comment goes through noCrossRefs (src/refs.mjs).
Return {status: "passed"|"needs-human"|"policy-rejected"|"ci-failed"|"gate-failed"|"waiting", reasons, issues, prUrl}.

"node src/agents/gatekeeper.mjs <name> <upstreamPr|base>" gates one job.
Tests: each diff-policy rule with a small fixture diff, and gate polling against a stubbed fetch. Commit and push.
```
**Check:**
```powershell
node src/agents/gatekeeper.mjs barrelsby base
```
**Done when:** the barrelsby base PR gets the summary comment, Sonar says passed, and the result is "needs-human" (it drops Node 12–17, so it must stay a draft). "Ready for review" gets proven later on an upgrade PR that drops nothing.

### Prompt 6: the night loop, checkpoints, pull-the-plug
```
Following planning/SPEC.md ("Pull-the-plug design", "Why the night really takes 6+ hours"), build src/workflow.mjs and src/night.mjs, following cookbook 39 closely.

workflow.mjs: defineWorkflow for ONE upgrade: inputStep, then toolSteps prep → wait_ci → triage → fix → wait_ci → gate (register the agents as Omega tools). Use "branch" edges (cookbook 36, docs/public-docs/orchestration/workflows.md "Edges and conditions"): "passing" goes straight to gate; "flaky-infra" re-runs once then back to wait_ci; "needs-human", "no-ci" and "timeout" end early; a failed gate or failed CI goes back to fix while attempt < MAX_ATTEMPTS (default 3). If edges can't loop, unroll three attempt stages with branch edges that skip ahead when done. One outputStep joins the branches. Tirion and network calls get retry with backoff.

night.mjs ("npm run night"):
- On start, log "shift started". If state/checkpoint.json exists: log "picked up again from step <superstep> of <total> (<job id>)" and runner.resume(...) it first.
- Per target: syncFork, then the base check workflow (a base job, same workflow); if base-broken, fix the base first and record state/base-<name>.json so upgrade branches build on it.
- Scout every target (skip if tonight's queue exists), then one workflow per job not already in state/ledger.jsonl. Save each checkpoint atomically in onEvent on "workflow.checkpointed", save CI run ids in it, append to the ledger when a workflow ends, then clear the checkpoint.
- Stop calling Tirion after MAX_FIXES.
- When the queue is empty, until SHIFT_END: every 30 minutes re-scout for new red Dependabot PRs and re-check gates that are "waiting"; log a heartbeat every 10 minutes.
- At SHIFT_END, call the Reporter (stub it for now) and exit 0.
- SIGINT/SIGTERM: log "process stopped" and exit without clearing state.
Add a test that does what cookbook 39 does: start night.mjs in a child process with stubbed GitHub, CI and fixer, SIGKILL it while wait_ci is polling, restart it, and assert prep did not run again, no second push happened, and no duplicate ledger entry exists. Commit and push.

Lessons from today's real runs, build these in too:
- Gate comment: if a marker comment for the same sha+status exists but its body differs, edit it (PATCH) instead of skipping, so it always shows current history and cost. (Real run: "already commented needs-human for 0f236d6" left "Before: unknown" up.)
- A base that is needs-human but CI-green (barrelsby today) counts as healthy: build upgrade branches on it and go on.
- Upgrade jobs on a fixed base: compute the diff policy and the drops-Node check against night-shift/base, not master, so the base's own workflow changes don't flag or reject every upgrade. The PR still targets master; its body says "built on night-shift/base (see the base PR)".
- config-error from the Fixer stops the whole night with exit code 2 and a clear log line; everything else is per-job.
```
**Pull-the-plug test (record this for the demo).** Use two PowerShell windows.
Window 1:
```powershell
npm run night
```
Window 2, watch the log:
```powershell
Get-Content "runs\$(Get-Date -Format yyyy-MM-dd)\night.log" -Wait -Tail 20
```
When the log says it's waiting on CI, close window 1 (or press Ctrl+C). Open a new window and start it again:
```powershell
npm run night
```
Window 2 should show `picked up again from step …`, then the same CI run being polled. Check there's no duplicate PR:
```powershell
gh pr list --repo Aryan7098/passport-saml --label night-shift
```
**Done when:** it resumes, no finished work runs again, and no duplicate push or PR appears.

### Prompt 6b: judge demo mode (judges run pull-the-plug themselves for top finalists)
```
Add "npm run demo": the same Omega workflow and night loop, but fully local, with no GitHub or SonarQube accounts. Use a fixture: test/fixtures/demo-repo is a tiny package that depends on test/fixtures/greet-lib-1 (file: dependency); the "Dependabot PR" bumps it to test/fixtures/greet-lib-2, which renamed its export (greet → sayHello) so the fixture's node --test suite fails. In demo mode, "CI" is running that fixture's own node --test in a temp copy (our own fixture code, nothing downloaded), Prep is a local branch, the Fixer still calls the real Tirion, and the Gatekeeper runs the diff policy but logs "SonarQube: skipped in demo mode". Add a pause between steps (DEMO_STEP_DELAY_MS, default 3000) so a person can press Ctrl+C mid-run. State goes to state-demo/. In the README, add "Try the pull-the-plug test in 2 minutes". Add a test that kills the demo mid-run and checks the restart finishes without redoing finished steps. Commit and push.
```
**Check:** follow the README section yourself on a fresh clone in another folder.

**Done when:** a stranger with only Node and Tirion can do the pull-the-plug test from the README.

**Reset before the qualifying night** (closes test PRs from prompts 3–6 except good ones you want to keep, wipes local state):
```powershell
foreach ($r in "barrelsby","passport-saml","leasot") { gh pr list --repo Aryan7098/$r --label night-shift --json number --jq '.[].number' | ForEach-Object { gh pr close $_ --repo Aryan7098/$r --delete-branch } }
```
```powershell
Remove-Item -Recurse -Force state, work
```

---

## PHASE 3: Qualifying night (Mon, Dec 21, night)

**This is the run you submit.** The rules ask for a 6-hour run "during the hackathon", not the last one. Treat tonight as the real thing; Dec 22 night is only a bonus.

Plug in the laptop. Keep it from sleeping while plugged in:
```powershell
powercfg /change standby-timeout-ac 0; powercfg /change hibernate-timeout-ac 0; powercfg /change monitor-timeout-ac 10
```
Windows Update is already paused ✓.

Set the shift end in `.env` (`SHIFT_END=07:00`), then:
```powershell
npm run night
```
Watch it for 10 minutes in a second window, then go to sleep:
```powershell
Get-Content "runs\$(Get-Date -Format yyyy-MM-dd)\night.log" -Wait -Tail 20
```

---

## PHASE 4: Fix and polish (Tue, Dec 22, daytime)

**4.0 Keep the qualifying run safe first.** If last night's log covers 6+ hours, commit it now, before you change any code:
```powershell
git add runs; git commit -m "Qualifying night run, Dec 21-22: log and morning report"; git push
```
If it stopped short of 6 hours, the Dec 22 night (Phase 5) is your qualifying run: fix only what broke today and keep everything else for after.

**4.0b Start the video today**, with last night's footage (Remotion, in a separate folder outside this repo). Rough cut by evening.

**4.1 Read the log**, then give Tirion each problem:
```
Last night's run log is runs/<date>/night.log. Here's what went wrong: <paste the lines>. Find the cause and fix it, with a test. Commit and push.
```

### Prompt 7: Reporter and morning report
```
Following planning/SPEC.md ("Morning report"), build src/agents/reporter.mjs as an Omega agentStep with a real model. There is no model API key: use omega-core's built-in "github-copilot" provider with the sign-in that `omega setup` already saved (~/.omega, backend github-copilot, model gpt-4o); never print or copy that token. If the provider is unavailable, use the plain template below and log why.

Compute every number from state/ledger.jsonl and runs/<date>/night.log.jsonl in code: red PRs found per repo, base fixes and how many PRs went green from them alone, code breaks handed to Tirion, fixed and proven (CI + gate), gave up (with Tirion's reason), rejected by policy, sent back by SonarQube, waiting, the stop and restart lines, total Tirion cost, CI minutes, and the shift duration. Pass only those facts to the agent and ask for a short, honest, slightly funny report with a "Needs you" list (PR links) and a "What went wrong" section. The agent never invents numbers: check that every number in its text appears in the facts, and fall back to a plain template if any doesn't. Write runs/<date>/morning-report.md and a self-contained one-page morning-report.html. Replace the Reporter stub in night.mjs with it.

"node src/agents/reporter.mjs <date>" builds the report for that night. Commit and push.
```
**Check** (use the qualifying night's date):
```powershell
node src/agents/reporter.mjs 2026-12-22
```
```powershell
start "runs\2026-12-22\morning-report.html"
```

### Prompt 8: memory (required: this is what makes Omega more than a wrapper)
```
Following planning/SPEC.md ("Memory"), use @future-agi/omega-memory with a file-backed store under state/memory:
1. Per package, across repos: when the Gatekeeper passes a fix, store {package, from, to, summary, filesChanged, repo}. The Fixer loads the memories for the packages in its job (any repo) and passes them to Tirion as hints.
2. Per repo, from reviews: "npm run review" lists night-shift PRs on the forks; for each closed-without-merge PR, read its closing comment and store it as a lesson for that repo. The Fixer passes the repo's lessons to Tirion.
3. The Reporter lists "learned tonight".
Add tests. Commit and push.
```
**Check:** close one night-shift PR you genuinely disagree with (not your best one) with a comment like "don't change the Node matrix, only fix the test loader", then:
```powershell
npm run review
```
**Done when:** the lesson is stored under `state/memory`, and the Fixer's next Tirion prompt for that repo includes it (visible in the log).

### Prompt 9: real-world mode (anyone can use it on their own repo)
```
Following planning/SPEC.md ("Real-world mode"), add src/cli.mjs with "bin": {"night-shift": "src/cli.mjs"}:
1. "night-shift scan <owner/repo>": read-only. Uses Scout + CI log excerpts + Triage on the upstream repo's own failing checks (no fork, no pushes) and prints a table: PR, packages, red since, class (base-broken / flaky-infra / code-break), key error line. If several PRs share one base-broken cause, say so in one line ("6 PRs fail for the same CI reason: <line>"). Exit 0. Works with any GitHub token that can read public repos; without GITHUB_TOKEN, print how to set one.
2. "night-shift run <owner/repo>": the full crew on a repo the user owns (no fork): branches night-shift/* and draft PRs in that repo, never merges. --no-sonar skips the gate and logs that it did.
3. Runs anywhere: no Windows-only commands or paths in src/. Make our GitHub Actions test workflow a matrix of ubuntu-latest, macos-latest and windows-latest.
4. README "Use it on your own repo" with three levels: (1) npm run demo, 2 minutes, no accounts; (2) scan <repo>, read-only; (3) run <repo> on your own repo. Then the full night setup for teams.
Add tests for the table, the grouping line and the no-token message. Commit and push.
```
**Check** on a repo the crew has never seen:
```powershell
node src/cli.mjs scan immutable-js/immutable-js
```
**Done when:** it prints its red Dependabot PRs (jest 30, next 16, @eslint/js 10, …) with a class and key line each, and CI is green on all three OSes.

### Real-world proof: one upstream comment (you do this by hand)
Pick the clearest proven fix (for example barrelsby's base fix, which turns most of its red PRs green). Read the diff yourself. Then comment on the upstream Dependabot PR (or open a PR upstream) in your own words: what was wrong, the fix, and a link to the green PR on your fork. Mention it in the README and the video.

### SonarQube cleanup
Open our project on sonarcloud.io → Issues, and copy the list. Then:
```
Here are the open SonarQube Cloud issues for this project. Fix them one by one, keeping tests green, one commit per fix that explains it. Push when done.
<paste the issue list>
```
**Done when:** the quality gate on `main` is **Passed** on sonarcloud.io.

### README pass
```
Update README.md for the judges: the problem (red Dependabot PRs nobody fixes) in two lines, what the crew does (Scout → Prep → CI → Triage → Fixer/Tirion → Gatekeeper/SonarQube → Reporter) with a diagram, how to set up and run it, how pull-the-plug works (checkpoints + ledger + saved CI run ids), the safety rules (no target code runs locally, diff policy, never merges, token never reaches Tirion), a sample morning report, results from the qualifying night with links, and "Tools used": Tirion (built the project and fixes the code), Omega, SonarQube Cloud, Claude Code (planning). Every claim must match the code. Commit and push.
```

**Before the bonus run:** don't close the qualifying night's PRs; they're your proof, and Prep reuses existing branches and PRs. Only move the old state aside into `work/` (gitignored):
```powershell
New-Item -ItemType Directory -Force work | Out-Null; Move-Item state "work\state-$(Get-Date -Format yyyy-MM-dd)"
```

---

## PHASE 5: Bonus run (Tue, Dec 22, start by 10 PM IST)

Only required if the Dec 21 night didn't reach 6 hours. Otherwise it's a bonus: a second log, new Dependabot PRs, and memory being reused. Don't stay up fixing things for it; video and polish come first today.

Same power settings as the qualifying night. Set `SHIFT_END` to at least 6.5 hours after the start, then:
```powershell
npm run night
```
```powershell
Get-Content "runs\$(Get-Date -Format yyyy-MM-dd)\night.log" -Wait -Tail 20
```

---

## PHASE 6: Submit (Wed, Dec 23)

**6.0 Claims audit (the lesson from Graph Hacks, where you scored 13/30).** Judges read the code and ask: "if I remove the sponsor's tool, does anything change?" They also check every name and claim in the README against the code. Ask Claude Code: "Audit the README and my submission text against the code: every claim must point to a file and line; list anything that's overstated, mocked in the default path, or done in plain JS instead of Omega/Tirion/SonarQube." Fix or delete each finding. Rules:
- The default `npm run night` path uses real Tirion, real Omega checkpoints/resume, real fork CI and the real SonarQube API. Stubs live only in tests; demo mode says so in its log.
- Write the submission text last, copying from the README. Don't describe features that aren't in the code.
- Show proof, not adjectives: link the 6-hour log, a green PR, its gate result, and the test that kills and resumes the run.

**6.1 Restore the power settings:**
```powershell
powercfg /change standby-timeout-ac 30; powercfg /change hibernate-timeout-ac 60
```

**6.2 Check the log you submit covers 6+ hours** (first and last lines; check `ls runs` for the file names):
```powershell
Get-Content runs\2026-12-21\night.log -TotalCount 3; Get-Content runs\2026-12-22\night.log -Tail 3
```

**6.3 Commit the logs and reports:**
```powershell
git add runs; git commit -m "Night shift run logs and morning reports"; git push
```

**6.4 Review the PRs:**
```powershell
foreach ($r in "barrelsby","passport-saml","leasot") { gh pr list --repo Aryan7098/$r --label night-shift }
```
Close bad ones with a reason. Keep the good ones open; they're your proof.

**6.5 Check the gate is still green on `main`** on sonarcloud.io.

**6.6 Demo video, 3 minutes or less** (shot list in SPEC.md):
- [ ] barrelsby's list of red Dependabot PRs (the problem)
- [ ] Tirion building the crew (sped-up clips from your recordings)
- [ ] one upgrade going red CI → Triage → Tirion → green CI → Sonar gate → ready
- [ ] the pull-the-plug clip
- [ ] the morning report
- [ ] `night-shift scan` on a repo it has never seen + the upstream comment
- [ ] Upload (YouTube unlisted) and open the link in a private window to check it plays

**6.7 Feedback form** on Tirion and Omega (linked from the hackathon page).

**6.8 Social posts on both X and LinkedIn.** Say it's for the Night Shift hackathon. Tag `@SonarSource @FutureAGI_ @WeMakeDevs` on X, and Sonar, Future AGI and WeMakeDevs on LinkedIn.

**6.9 Submit** on the WeMakeDevs project page: repo link, SonarQube project link, video link, feedback form, X + LinkedIn links. **Aim for the afternoon**, not 11:59 PM IST.

---

## If you fall behind

Drop in this order: HTML report (keep the markdown) → Prompt 9 part 2 (`run` on own repo) → Prompt 9 part 3 macOS/Linux CI → leasot. Keep: Prompt 6b demo, Prompt 8 memory, `scan`, and the upstream comment: those are what let judges reproduce and believe it. Never drop: the 6-hour log, pull-the-plug, a green gate on `main`, the video.
