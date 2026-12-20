# Night Shift: the whole run, start to end

Every command and every Tirion prompt, in order. Copy them from here.
Deadline: **Wed, Dec 23, 11:59 PM IST**. Design details are in `SPEC.md` (Tirion reads it; you don't have to).

Commands are PowerShell. Prompts go into Tirion's chat box. Do one prompt at a time, check its **Done when**, then move on.

---

## PHASE 0: Setup (Sun, Dec 20, ~40 min)

**Already done**
- [x] Node 24.19, git, GitHub CLI signed in as Aryan7098
- [x] Repo github.com/Aryan7098/night-shift-docs-drift (public, empty)
- [x] Forks: Aryan7098/yaml, Aryan7098/ajv, Aryan7098/xstate
- [x] Starred future-agi/omega

**0.1 Register**: in the browser, go to wemakedevs.org/hackathons/nightshift and click **Register now**.

**0.2 Install Tirion**: PowerShell, opened normally (not as administrator):
```powershell
$installer = (iwr -UseBasicParsing -ErrorAction Stop 'https://raw.githubusercontent.com/tirioncode/tirion/main/install.ps1').Content; & ([scriptblock]::Create([string] $installer))
```
Close that window, open a new one, and check:
```powershell
tirion doctor
```
Open the Tirion app and pick a model (API key, ChatGPT or Copilot sign-in). When it asks about traces, choose "don't send".

**0.3 Install Omega**:
```powershell
npm i -g @future-agi/omega
```
```powershell
omega setup
```
Pick a cheap model. It only writes the morning report.

**0.4 SonarQube Cloud**: in the browser:
1. sonarcloud.io → Log in with GitHub
2. Create an organization → import from your GitHub account (Aryan7098), free plan
3. Analyze new project → select `night-shift-docs-drift`, `yaml`, `ajv`, `xstate` → Set up
4. Leave **Automatic Analysis** on
5. ✅ Done Dec 20. Organization key `aryan7098` (this is `SONAR_ORG`). Project keys: `Aryan7098_night-shift-docs-drift`, `Aryan7098_yaml`, `Aryan7098_ajv`, `Aryan7098_xstate` (these match prompt 1's targets.json)

**0.5 Tokens**: keep them out of Tirion's chat:
- GitHub: github.com/settings/personal-access-tokens/new → Fine-grained → Only select repositories: `yaml`, `ajv`, `xstate` → Permissions: **Contents** read/write, **Pull requests** read/write → Generate. Save it as `GITHUB_TOKEN`.
- SonarQube: sonarcloud.io → avatar → My Account → Access tokens → Personal Tokens → name `night-shift`, expires 30 days → Generate Token. Save it as `SONAR_TOKEN`.

---

## PHASE 1: Build the base (Sun, Dec 20)

**Start your screen recording now.** Do it before every prompt, because the video must show Tirion building the project.

Open Tirion in the project folder:
```powershell
cd "C:\Users\azure\Documents\Projects\Night Shift"
```
```powershell
tirion
```
(or open the folder in Tirion Desktop)

### Prompt 1: skeleton, state, log
```
Read planning/SPEC.md first; it is the spec for this project. Plan first, then build.

Create a Node.js (ESM, Node >= 22.18) project for an Omega agent team called "Docs Drift Fixer". Install @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory from npm. Never install anything from the @omega scope; the Omega cookbook imports "@omega/core", and in our code that is always "@future-agi/omega-core". Use github.com/future-agi/omega as the reference, especially examples/cookbook/39-crash-safe-workflow and 52-supervise-cli-subagents.

In this prompt build only the foundation:
- src/state.mjs: atomic JSON write (temp file + rename), read/append for state/ledger.jsonl, save/load/clear for state/checkpoint.json.
- src/log.mjs: log(agent, message, data) writes a JSON line to runs/<YYYY-MM-DD>/night.log.jsonl and a readable line "HH:MM  agent      message" to runs/<YYYY-MM-DD>/night.log. Use the local time zone.
- targets.json with exactly these three targets:
  [
    {"name":"yaml","package":"yaml","fork":"https://github.com/Aryan7098/yaml.git","upstream":"eemeli/yaml","sonarProjectKey":"Aryan7098_yaml"},
    {"name":"ajv","package":"ajv","fork":"https://github.com/Aryan7098/ajv.git","upstream":"ajv-validator/ajv","sonarProjectKey":"Aryan7098_ajv","skipPaths":["docs/guide/typescript.md"]},
    {"name":"xstate","package":"xstate","fork":"https://github.com/Aryan7098/xstate.git","upstream":"statelyai/xstate","sonarProjectKey":"Aryan7098_xstate","packageDir":"packages/core"}
  ]
- .env.example (model API key, GITHUB_TOKEN, SONAR_TOKEN, SONAR_ORG, SHIFT_END=06:30, MAX_FIXES=25) and a small loader that reads .env without printing secrets.
- .gitignore: node_modules, state/, .env, work/.
- node:test tests for state.mjs (a kill mid-write leaves the previous file intact; ledger round-trip). npm test runs them.
- README.md with the one-line description from the spec, setup steps, and a "Tools used" section: Tirion (built the project), Omega, SonarQube Cloud, Claude Code (planning notes in planning/).
- A GitHub Actions workflow that runs npm test on push to main and on PRs. Don't add a SonarQube scan step: SonarQube Cloud's Automatic Analysis is on for this repo.

Keep SonarQube checks passing. git init on branch main, commit, add remote origin https://github.com/Aryan7098/night-shift-docs-drift.git and push.
```
**After prompt 1:**
```powershell
npm test
```
```powershell
Copy-Item .env.example .env; notepad .env
```
Fill in the tokens, SONAR_ORG and the model key, then save. Check that `.env` is not tracked by git (this should print nothing):
```powershell
git status --short .env
```
If your SonarQube project keys aren't `Aryan7098_yaml` / `_ajv` / `_xstate`, fix them in `targets.json`.

**Done when:** tests pass, the repo on GitHub has the commit, and SonarQube Cloud shows an analysis of `main`.

### Prompt 2: Scout
```
Following planning/SPEC.md, build src/agents/scout.mjs.

scout(target) clones or updates the target fork into work/<repo-name> (git, shallow), finds every *.md and *.mdx file outside node_modules, skipping the paths listed in SPEC.md "What the scan taught us about the Runner" (changelogs, .changeset, migration guides, blog, old-version docs, translations) plus any per-target "skipPaths" from targets.json. It extracts fenced code blocks tagged js, javascript, mjs, ts or typescript that import the target package. For each block return {id, repo, file, line, lang, code}, where id = sha1(repo + file + code) truncated to 12 chars. Mark a block {skipped: "partial"} when it is clearly not runnable on its own: it contains "..." as a placeholder, or it has no import/require and no function call. Write the result to state/queue.json and log a summary line per repo ("scout  README.md: 23 snippets, 6 partial").

Running "node src/agents/scout.mjs <name>" scouts one target from targets.json and prints the summary.

Add node:test tests with a small fixture markdown file covering: a runnable block, a partial block, a non-JS block, and a block inside a nested list. Commit and push.
```
**Check:**
```powershell
node src/agents/scout.mjs yaml
```
**Done when:** you see a few dozen snippets for yaml and `npm test` passes.

---

## PHASE 2: The crew (Mon, Dec 21, daytime)

### Prompt 3: Runner
```
Following planning/SPEC.md, build src/agents/runner.mjs.

Prepare once per repo per night, and record in state/ that you did: apply the "Version rule" in SPEC.md. If the repo's package.json version is newer than npm latest, run npm ci + npm run build in the repo and install it into work/sbx/<repo> with npm install <repo path>. Otherwise npm install <pkg>@<repo version> into work/sbx/<repo>. targets.json can set "packageDir" for monorepos (xstate: packages/core).

runSnippet(snippet) writes the snippet to work/sbx/<repo>/<id>.mjs (.cjs if it uses require, .mts/.cts for TypeScript, which Node runs with type stripping) and runs it with node from that folder. Execute through Omega's LocalSandbox with inheritEnv false (no tokens reach the snippet) and a 60 second timeout, the way cookbook 52 builds its sandbox. Return {ok, exitCode, stdout, stderr, durationMs, class}, with stdout/stderr trimmed to 4 KB.

Classify every failure with the table in SPEC.md "What the scan taught us about the Runner": drift, needs-deps, needs-fixtures, expected-throw, context, ts-type-import, plus needs-external for network/API-key errors (ENOTFOUND, ECONNREFUSED, 401, "API key"). Only class "drift" may go to the Fixer. Log one line per snippet with its class.

Running "node src/agents/runner.mjs <name>" scouts and runs one target and prints a count per class plus each drift snippet with file:line and error.

Tests: fixture snippets for a pass and for each class. Use these real cases: `import { Lexer } from 'yaml'` against yaml built from main is drift; `import Ajv2019 from "ajv/dist/2019"` against ajv 8.20.0 is drift; `import isEmail from 'is-email'` is needs-deps; `fs.readFileSync('./file.yml')` is needs-fixtures. Commit and push.
```
**Check:**
```powershell
node src/agents/runner.mjs yaml
```
```powershell
node src/agents/runner.mjs ajv
```
```powershell
node src/agents/runner.mjs xstate
```
**Done when:** yaml shows about 3–5 drift, ajv about 11, and xstate **0**. If xstate shows drift, tell Tirion: "xstate should show 0 drift; its docs match its source. Find out why the runner flags these" and paste the output.

### Prompt 4: Fixer (Omega hands the change to Tirion)
```
Following planning/SPEC.md, build src/agents/fixer.mjs. This is the hand-off from Omega to Tirion, so build it the way cookbook 52 runs a CLI as a subagent (CommandSubagentRunner + createShellSubagentProfile).

fixSnippet(snippet, runResult, lessons):
1. Create a git worktree of the target at work/wt/<id> on a new branch docs-drift/<id> from the default branch. If the branch already exists with a commit, skip to step 4 (idempotent after a restart).
2. Run Tirion headless in that worktree:
   tirion --prompt <task> -C <worktree> --format result-json --prompt-permission-mode fail-on-ask --allow-network=deny --output-schema <schema>
   The task says: this code example in <file> at line <line> no longer works against the code in this repo; here is the error; fix the example in the markdown file only, so it works with the current API; keep its intent; do not edit any other file. Include the lessons (strings) as "Past reviewer feedback to follow". The schema asks for {changed: boolean, summary: string, new_code: string}.
3. Parse result-json: outcome.status, structured_output, usage.session cost. Exit code 75 or 143: log it and return {status:"retry-later"}. Exit 1 or changed:false: return {status:"gave-up", reason}.
4. Commit the change in the worktree with message "docs: fix drifted example in <file> (night-shift <id>)".
Return {status:"fixed", branch, summary, newCode, costUsd}. Log each step.

Running "node src/agents/fixer.mjs <name> <snippetId>" fixes one drift snippet from the queue.

Add a test that stubs the tirion command with a small script (like cookbook 52's reviewer-cli.mjs). Commit and push.
```
**Check** (use a drift id that the Runner printed):
```powershell
node src/agents/fixer.mjs yaml <snippetId>
```
```powershell
git -C work/wt/<snippetId> show --stat
```
**Done when:** the commit changes only a `.md` file and the new example looks right to you.

### Prompt 5: Gatekeeper (nothing lands until SonarQube passes it)
```
Following planning/SPEC.md, build src/agents/gatekeeper.mjs.

gate(snippet, fix):
1. git diff --name-only <default>...<branch> in the worktree: any file that is not *.md → reject ("touched non-doc file").
2. Re-extract the snippet from the changed markdown at the same location and run it with the Runner. Not ok → reject with the error.
3. Push the branch to the fork and open a PR against the fork's default branch, with the GitHub REST API using GITHUB_TOKEN, label "night-shift". Before creating, look for an existing PR from that branch and reuse it (idempotent).
4. Poll SonarQube Cloud: GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<target.sonarProjectKey>&pullRequest=<number> with SONAR_TOKEN, every 2 minutes, for up to 30 minutes. OK → status "passed". ERROR → comment the failing conditions on the PR and status "gate-failed". Timeout → status "waiting".
Return the status, PR url and gate result. Log each step.

Running "node src/agents/gatekeeper.mjs <name> <snippetId>" gates one fixed snippet.

Tests: the diff check, and gate polling against a stubbed fetch. Commit and push.
```
**Check:**
```powershell
node src/agents/gatekeeper.mjs yaml <snippetId>
```
```powershell
gh pr list --repo Aryan7098/yaml --label night-shift
```
**Done when:** there's a PR on your yaml fork and the SonarQube gate on it says passed.

### Prompt 6: the night loop, checkpoints, pull-the-plug
```
Following planning/SPEC.md ("Pull-the-plug design" and "Making it a real 6+ hour run"), build src/workflow.mjs and src/night.mjs, following cookbook 39 closely.

workflow.mjs: defineWorkflow for ONE snippet: inputStep, then toolSteps run_snippet → fix_snippet → gate_fix (register the agents as Omega tools), with "branch" edges (conditions on the step output, see cookbook 36-support-ticket-router and docs/public-docs/orchestration/workflows.md "Edges and conditions") so the workflow ends early when the snippet runs fine or the fixer gives up, then one outputStep that joins the branches. Tirion and network calls get retry with backoff.

night.mjs ("npm run night"):
- On start, log "shift started". If state/checkpoint.json exists: log "picked up again from step <superstep> of <total> (snippet <id>)", and runner.resume(...) it before anything else.
- Run Scout over targets.json (skip if the queue for tonight exists), then run one workflow per queued snippet not already in state/ledger.jsonl. Save each checkpoint atomically in onEvent on "workflow.checkpointed", append to the ledger when a workflow ends, then clear the checkpoint.
- Stop calling Tirion after MAX_FIXES.
- When the queue is empty, until SHIFT_END: every 10 minutes re-check open night-shift PRs whose gate is "waiting", and log a heartbeat.
- At SHIFT_END, call the Reporter (stub it for now) and exit 0.
- SIGINT/SIGTERM: log "process stopped" and exit without clearing state.

Add a test that does what cookbook 39 does: start night.mjs in a child process with a stubbed fixer that hangs, SIGKILL it after the first checkpoint, restart it, and assert that run_snippet did not run again for that snippet and that no duplicate ledger entry exists. Commit and push.
```
**Pull-the-plug test (record this for the demo).** Use two PowerShell windows.

Window 1 (start the shift):
```powershell
npm run night
```
Window 2 (watch the log):
```powershell
Get-Content "runs\$(Get-Date -Format yyyy-MM-dd)\night.log" -Wait -Tail 20
```
When window 2 shows the Fixer working, **close window 1 with the X** (that's the plug). Open a new window in the project folder:
```powershell
npm run night
```
Window 2 should show `picked up again from step …`. Then check there's no duplicate PR:
```powershell
gh pr list --repo Aryan7098/yaml --label night-shift
```
**Done when:** it resumes, no finished work runs again, and no duplicate PR appears.

**Reset before the rehearsal** (closes the test PRs, wipes local state):
```powershell
gh pr list --repo Aryan7098/yaml --label night-shift --json number --jq '.[].number' | ForEach-Object { gh pr close $_ --repo Aryan7098/yaml --delete-branch }
```
```powershell
Remove-Item -Recurse -Force state
```

---

## PHASE 3: Rehearsal night (Mon, Dec 21, night)

Plug in the laptop. Keep it from sleeping while plugged in:
```powershell
powercfg /change standby-timeout-ac 0; powercfg /change hibernate-timeout-ac 0; powercfg /change monitor-timeout-ac 10
```
Pause Windows Update: Settings → Windows Update → Pause updates → 1 week.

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

**4.1 Read the rehearsal log**, then give Tirion each problem:
```
Last night's run log is runs/<date>/night.log. Here's what went wrong: <paste the lines>. Find the cause and fix it, with a test. Commit and push.
```

### Prompt 7: Reporter and morning report
```
Following planning/SPEC.md ("Morning report"), build src/agents/reporter.mjs as an Omega agentStep with a real model.

Compute every number from state/ledger.jsonl and runs/<date>/night.log.jsonl in code: snippets found / ran fine / partial / needs-external / broken / fixed and proven / gave up / rejected by gatekeeper / PRs passed or waiting, the stop and restart lines, total Tirion cost and the shift duration. Pass only those facts to the agent and ask for a short, honest, slightly funny report with a "Needs you" list (PR links) and a "What went wrong" section. The agent never invents numbers: check that every number in its text appears in the facts, and fall back to a plain template if any doesn't. Write runs/<date>/morning-report.md and a self-contained one-page morning-report.html. Replace the Reporter stub in night.mjs with it.

Running "node src/agents/reporter.mjs <date>" builds the report for that night. Commit and push.
```
**Check** (use the rehearsal date):
```powershell
node src/agents/reporter.mjs 2026-12-22
```
```powershell
start "runs\2026-12-22\morning-report.html"
```

### Prompt 8 (stretch, only if everything above works)
```
Following planning/SPEC.md, add "npm run review": it lists tonight's night-shift PRs. For each closed-without-merge PR, read its closing comment and store a lesson with @future-agi/omega-memory (a file-backed store under state/memory, keyed by repo). The Fixer loads the lessons for its repo and passes them to Tirion. The Reporter lists "lessons learned last night". Add a test. Commit and push.
```

### SonarQube cleanup
Open your project on sonarcloud.io → Issues, and copy the list. Then:
```
Here are the open SonarQube Cloud issues for this project. Fix them one by one, keeping tests green, one commit per fix that explains it. Push when done.
<paste the issue list>
```
**Done when:** the quality gate on `main` is **Passed** on sonarcloud.io.

### README pass
```
Update README.md for the judges: what the crew does (Scout → Runner → Fixer/Tirion → Gatekeeper/SonarQube → Reporter) with a diagram, how to set up and run it, how pull-the-plug works (checkpoints + ledger), the safety rules (docs-only diffs, snippets run with no tokens, never merges), a sample of a morning report, and "Tools used": Tirion (built the project and fixes the docs), Omega, SonarQube Cloud, Claude Code (planning). Commit and push.
```

**Reset before the final run:**
```powershell
foreach ($r in "yaml","ajv","xstate") { gh pr list --repo Aryan7098/$r --label night-shift --json number --jq '.[].number' | ForEach-Object { gh pr close $_ --repo Aryan7098/$r --delete-branch } }
```
```powershell
Remove-Item -Recurse -Force state
```

---

## PHASE 5: Final run (Tue, Dec 22, start by 10 PM IST)

Same power settings as the rehearsal (they're still set). Set `SHIFT_END` in `.env` to at least 6.5 hours after the start (start at 10 PM → `SHIFT_END=06:30`), then:
```powershell
npm run night
```
Optional, for a real resume in the log: around midnight, close the window and run `npm run night` again in a new one.

Watch for 10 minutes, then go to sleep:
```powershell
Get-Content "runs\$(Get-Date -Format yyyy-MM-dd)\night.log" -Wait -Tail 20
```

---

## PHASE 6: Submit (Wed, Dec 23)

**6.1 Restore the power settings:**
```powershell
powercfg /change standby-timeout-ac 30; powercfg /change hibernate-timeout-ac 60
```

**6.2 Check the log covers 6+ hours** (first and last lines):
```powershell
Get-Content runs\2026-12-22\night.log -TotalCount 3; Get-Content runs\2026-12-23\night.log -Tail 3
```
(The file names depend on how night.mjs splits by date. Check `ls runs`.)

**6.3 Commit the night's logs and report:**
```powershell
git add runs; git commit -m "Night shift run log and morning report, Dec 22-23"; git push
```

**6.4 Review the PRs:**
```powershell
foreach ($r in "yaml","ajv","xstate") { gh pr list --repo Aryan7098/$r --label night-shift }
```
Close bad ones with a reason. Keep the good ones open; they're your proof.

**6.5 Check the gate is still green on `main`** on sonarcloud.io.

**6.6 Demo video, 3 minutes or less** (shot list in SPEC.md):
- [ ] a broken README example (`node src/agents/runner.mjs yaml`)
- [ ] Tirion building the crew (sped-up clips from your recordings)
- [ ] one snippet going Scout → Runner → Fixer → Gatekeeper → PR, with the SonarQube gate passing
- [ ] the pull-the-plug clip
- [ ] the morning report + a real PR
- [ ] Upload (YouTube unlisted) and open the link in a private window to check it plays

**6.7 Feedback form** on Tirion and Omega (linked from the hackathon page).

**6.8 Social posts on both X and LinkedIn.** Say it's for the Night Shift hackathon. Tag `@SonarSource @FutureAGI_ @WeMakeDevs` on X, and Sonar, Future AGI and WeMakeDevs on LinkedIn.

**6.9 Submit** on the WeMakeDevs project page: repo link, SonarQube project link, video link, feedback form, X + LinkedIn links. **Aim for the afternoon**, not 11:59 PM IST.

---

## If you fall behind

Drop in this order: prompt 8 → HTML report (keep the markdown) → xstate → ajv (keep yaml). Never drop: the 6-hour log, pull-the-plug, a green gate, the video.
