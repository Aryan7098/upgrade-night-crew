# Upgrade Night Crew (Night Shift)

[![test](https://github.com/Aryan7098/upgrade-night-crew/actions/workflows/test.yml/badge.svg)](https://github.com/Aryan7098/upgrade-night-crew/actions/workflows/test.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=Aryan7098_night-shift-docs-drift&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=Aryan7098_night-shift-docs-drift)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](package.json)

**Your Dependabot pull requests went red. This crew works on them overnight and leaves you a report in the morning.**

Dependabot opens upgrade PRs. Some go red because the new version broke the code, and they can sit there for months. For each red Dependabot (or Renovate) PR, the crew works out why it fails, asks Tirion to fix broken code on a separate `night-shift/` branch (in your fork, or in your own repo), and checks the fix with the project's own GitHub Actions CI, a second Tirion session and SonarQube. **It never merges anything. You do.**

<a href="https://youtu.be/UWnpmSXrvqU"><img src="docs/video.jpg" width="560" alt="Watch the demo video: Upgrade Night Crew does it while you sleep"></a>

**[Watch the demo video (2:28)](https://youtu.be/UWnpmSXrvqU)** or [open the morning report of 22 December](https://aryan7098.github.io/upgrade-night-crew/runs/2026-12-22/morning-report.html).

Jump to: [proof](#proof-in-one-minute) · [fixes it refused](#when-tirion-was-wrong) · [one fix, start to finish](#one-fix-start-to-finish) · [try it](#try-it-in-2-minutes) · [use it on your repos](#use-it-on-your-own-repos) · [limits](#limits)

## What each tool does

| Tool | Its job in the crew |
|---|---|
| **Omega** | Runs the shift. Each upgrade is one workflow of 7 steps, saved as it goes, so a killed shift carries on from the step it was in. Omega also starts Tirion, posts to Discord, keeps the crew's memory of past fixes, and scores and traces each shift. |
| **Tirion** | Writes the fix. Then a second, read-only Tirion session reviews it. Tirion also wrote all of this project's code. |
| **SonarQube** | The last gate. A pull request is marked ready only when the quality gate passes on that exact commit. |

<img src="docs/flow.svg" width="760" alt="A red upgrade goes to Omega, which finds out why. Tirion writes the fix, the project’s own CI tests it, a second Tirion session reviews it and SonarQube checks it. Then it is ready for a person and listed in the morning report. If a check fails it goes back to Tirion, up to 3 tries.">

## Proof, in one minute

- **A real night:** 9h 59m on real open-source projects. 7 of 19 red upgrades and 1 CI repair ended ready for review, for $9.58. [Full log](runs/2026-12-22/night.log)
- **Approved in a real project:** [mercurius-federation PR 275](https://github.com/mercurius-js/mercurius-federation/pull/275). The crew hit the failing test; a person corrected the fix and sent it. Not merged yet.
- **A Tirion fix, start to finish:** [client_js PR 3](https://github.com/Aryan7098/client_js/pull/3), `@eslint/js` 9 to 10. CI rejected Tirion's first try; the second passed. It adds one line in each of 2 library files, for a stricter lint rule. All 15 checks are green, SonarQube included.
- **We pulled the plug:** stopped with Ctrl+C, then `picked up again from step 2 of 7`. [Log](runs/2026-12-23/night.log)
- **Built with Tirion:** read the [real build sessions](docs/build-journal.md#tirions-build-sessions), prompts and answers.
- **Check our score yourself, no keys needed:** after `git clone` and `npm ci`, run `npm run score -- 2026-12-22/rebuilt`. It also lists every job that failed a check.
- **Checked:** 471 tests, 95.7% line coverage, and the SonarQube gate passes on `main`.

Built for the WeMakeDevs Night Shift hackathon. The design notes are in [planning/SPEC.md](planning/SPEC.md).

## What it did on its first full night

On 22 December 2026 the crew ran from 22:30 to 08:30 (9h 59m) with no restart, on real open-source projects. One Discord message at 23:46 moved the end time from 05:30 to 08:30. Nobody touched it after that: 8h 43m. Its last job ended at 04:57.

- **Upgrades:** 19 red upgrades tried, 7 ready, 12 given up.
- **Base repairs:** 1 ready, 2 failed.
- **Tirion:** 41 sessions, $9.58.
- **Code breaks:** 13 handed to Tirion, 1 fixed and proven, 12 given up.
- **Where the 7 came from:** Tirion fixed the code of 1, its base repair made 5 more pass, and 1 passed with no code change.
- **🎯 Omega's score:** 7 of 8 ready results have full proof; 16 of 25 jobs ended with a real test answer. Check it yourself, with no `.env` and no keys: `npm run score -- 2026-12-22/rebuilt`.

| See for yourself | Link |
|---|---|
| Base repair on the fork | [awesome-typescript-examples PR 2](https://github.com/Aryan7098/awesome-typescript-examples/pull/2) |
| The same CI fix sent to the original project by a person, with the actions pinned to commit SHAs (open, not merged) | [CodelyTV PR 20](https://github.com/CodelyTV/awesome-typescript-examples/pull/20) |
| chai 4 to 6 fix, green on Node 18 to 26 | [passport-saml PR 9](https://github.com/Aryan7098/passport-saml/pull/9) |
| Full log | [runs/2026-12-22/night.log](runs/2026-12-22/night.log) |
| Morning report | [runs/2026-12-22/rebuilt/morning-report.md](runs/2026-12-22/rebuilt/morning-report.md) |
| Morning report as a web page | [aryan7098.github.io/…/morning-report.html](https://aryan7098.github.io/upgrade-night-crew/runs/2026-12-22/rebuilt/morning-report.html) |
| Afternoon trial run (the barrelsby fix in the video) | [runs/2026-12-22-trial/night.log](runs/2026-12-22-trial/night.log) |

The crew itself never opens pull requests on the original projects: its PRs stay on `night-shift/` branches in the forks.

| Sent to the original projects by a person (all open, not merged) | |
|---|---|
| [mercurius-federation PR 275](https://github.com/mercurius-js/mercurius-federation/pull/275) | The crew hit this failing test during the night. A person corrected the fix with Claude Code and sent it. Approved by Matteo Collina, not merged yet. |
| [CodelyTV PR 20](https://github.com/CodelyTV/awesome-typescript-examples/pull/20) | The crew's CI repair, with the actions pinned to commit SHAs. |
| [npm-package-json-lint PR 2119](https://github.com/tclindner/npm-package-json-lint/pull/2119) | Written with Tirion. |

The report was rebuilt from the same saved data after the report format was improved; the original is in [runs/2026-12-22/](runs/2026-12-22/).

<a href="runs/2026-12-22/rebuilt/morning-report.md"><img src="docs/morning-report.png" width="600" alt="The morning report of the 22 December 2026 night shift"></a>

### We pulled the plug on it

On 23 December, a short daytime run (15:58 to 18:55, two repos, $1.85) was stopped on purpose with Ctrl+C at 16:08 and started again at 16:23. It went on from step 2 of 7: `picked up again from step 2 of 7 (mercurius-federation#base@2026-12-23): wait_ci`.

- **Ready:** 1 upgrade. Tirion fixed `@eslint/js` 9 to 10 in client_js in 2 attempts, in `lib/cluster.js` and `lib/worker.js`: [client_js PR 3](https://github.com/Aryan7098/client_js/pull/3).
- **Beat us:** TypeScript 7 in client_js (GitHub cancelled a macOS job), and mercurius-federation, whose macOS jobs GitHub cancelled too. A third upgrade, nock, was queued but not finished.
- **A bug this run found:** at 15:58 the log says `all 1 jobs passed` for client_js. That was too early: GitHub had not listed the re-run's jobs yet. Tirion fixed it before the 16:23 restart.

[Log](runs/2026-12-23/night.log), [Omega trace](runs/2026-12-23/trace.jsonl), [report](runs/2026-12-23/morning-report.md).

## When Tirion was wrong

An AI can make a red PR green by hiding the problem. That is why the crew checks every fix it makes. On the 22 December night it refused these four:

| Time | Upgrade | What Tirion's fix did | Who stopped it |
|---|---|---|---|
| 00:02 | passport-saml #1004 | Removed Node 18 from the tests, while the library still says it supports Node 18 | Reviewer (second Tirion) |
| 00:14 | leasot #343 | Changed `tools/typedoc/package.json`, outside the folders it may touch | Diff policy |
| 02:18 | passport-saml #993 | Removed Node 18 from the tests, again | Reviewer (second Tirion) |
| 03:33 | awesome-typescript-examples #13 | Changed `jest.esm-transformer.js`, outside the folders it may touch | Diff policy |

None of the four was marked ready. Search the [log](runs/2026-12-22/night.log) for `rejected` to see them.

**Why 12 upgrades were not fixed that night:**

- **6** ended with cancelled CI jobs. No test had failed, but the crew does not call that a pass.
- **4** still failed their tests after 3 tries.
- **2** needed files outside the allowed folders.

## One fix, start to finish

Dependabot's upgrade of chai from 4.5.0 to 6.3.0 in passport-saml was red: chai 6 is ESM-only, so the CommonJS tests couldn't load it on Node 18. During the 22 December shift, in the early hours of 23 December, the crew took it from red to ready in 4 minutes, with no human involved:

| Time | What happened |
|---|---|
| 01:49 | The Node 18 test job fails (1 of 10 jobs); Triage calls it a code break. |
| 01:50 | Tirion finishes the fix: commit [07ebd95](https://github.com/Aryan7098/passport-saml/commit/07ebd953c91a7f64bfbf41822760e2f0d0316c05), 5 files. |
| 01:52 | All 10 CI jobs pass, Node 18 to 26. |
| 01:52 | A second, read-only Tirion session reviews the change and approves it. |
| 01:53 | The SonarQube gate passes and [PR 9](https://github.com/Aryan7098/passport-saml/pull/9) is marked ready for review. |

Cost: $0.29 for the fix and $0.40 for the review.

It wasn't sent to the original project: its maintainer plans chai 6 for version 6.0.0, which drops Node 18 ([node-saml/passport-saml PR 1006](https://github.com/node-saml/passport-saml/pull/1006)).

## Try it in 2 minutes

Needs Node.js 22.18 or newer, git, and the [Tirion](https://github.com/tirioncode/tirion) CLI signed in (`tirion auth login`). No GitHub token, SonarQube account or `.env` is needed.

```
git clone https://github.com/Aryan7098/upgrade-night-crew.git
cd upgrade-night-crew
npm ci
npm run demo
```

The demo runs the real workflow and night loop on a local fixture repo: a "Dependabot PR" bumps `greet-lib` 1 → 2, which renamed `greet` to `sayHello`, so the fixture's own tests fail. You see, one log line at a time (with a short pause before each step):

1. `shift started`, the base check (`demo#base`), and the Scout queuing `demo#1`.
2. Prep pushing the local branch `night-shift/pr-1`, the local tests failing (`1 failed of 1 jobs (node --test)`) and Triage calling it a `code-break` (`does not provide an export named 'greet'`).
3. The Fixer: `handing the upgrade to Tirion`. **Press Ctrl+C now**, while Tirion is working. The log says `process stopped (SIGINT)`.
4. Run `npm run demo` again. It says `picked up again from step 4 of 7 (demo#1@…): fix`: the interrupted Tirion attempt runs again, and nothing that had finished (the push, the test run, the triage) is repeated.
5. The local tests pass on Tirion's commit, the Reviewer (a second, read-only Tirion session) approves it, the Gatekeeper checks the diff policy and logs `SonarQube: skipped in demo mode`, and the job is ready.
6. `Demo done. Morning report: state-demo/runs/<date>/morning-report.md` (and `.html`). The report says the fix was proven by **local tests** and that **SonarQube was skipped in demo mode**.

Everything lives in `state-demo/`; delete it to run the demo from scratch.

### What the demo does not cover

- GitHub: no forks, pull requests, labels, comments or GitHub Actions. "CI" is the fixture's own `node --test` in a temp folder.
- SonarQube Cloud: no quality gate runs, so the demo never claims one passed.
- The Scout against real repos, flaky-CI re-runs, a base CI that Tirion repairs, `npm` lockfile regeneration, GitHub rate limits and the 30-minute watch loop (the demo ends as soon as its one job is done).
- `npm run review` (lessons from closed PRs).

## Try it from Discord

The same demo, started from a Discord channel. It needs only the `DISCORD_` settings: no GitHub token and no SonarQube.

1. [Discord Developer Portal](https://discord.com/developers/applications): New Application → Bot → Reset Token. Under Privileged Gateway Intents, turn on **Message Content Intent**.
2. Open this link, replacing `YOUR_APPLICATION_ID` with your application id (Developer Portal → General Information), then add the bot to your server:
   `https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot&permissions=68608`
   The permissions `68608` are View Channel, Send Messages and Read Message History, and nothing else.
3. In Discord, turn on Developer Mode (Settings → Advanced), then right-click to copy the channel id, the server id and your own user id.
4. Copy `.env.example` to `.env` and fill in `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`, `DISCORD_GUILD_ID` (used only to read the channel name) and `DISCORD_ALLOWED_USER_IDS` (comma separated; empty means nobody).
5. `npm run crew -- --demo`. It checks the setup and says what is wrong (a missing setting, a rejected token, no access to the channel, a bot whose role may not send messages there, empty message text when Message Content Intent is off). The Send Messages check is read-only: it works it out from the bot's roles and the channel's permission overrides, and posts nothing. When everything is fine it prints `crew is listening in #<channel>`.
6. Type `start` in the channel. Crew posts that the shift started, one line when the demo PR is ready, and the full report when the job is done. `status`, `stop` and `help` work too.

Crew is self-hosted: each person runs their own bot with their own Tirion sign-in, and each bot listens to one channel only.

Watch our crew: read-only server at [https://discord.gg/UYjBf4PzJB](https://discord.gg/UYjBf4PzJB).

The demo crew keeps its state in `state-demo/crew/`, and every `start` runs a fresh demo job. Kill it (Ctrl+C) during a shift and run `npm run crew -- --demo` again: it resumes the unfinished shift by itself, as the normal crew does.

## The crew

```
Scout → Prep → CI Watcher → Triage → Fixer (Tirion) → Reviewer (Tirion, read-only) → Gatekeeper (SonarQube) → Reporter
```

| Agent | File | What it does |
|---|---|---|
| Scout | `src/agents/scout.mjs` | Lists open Dependabot/Renovate PRs on each upstream repo whose head commit has a failed check, and queues one job per PR in `state/queue.json`. Grouped PRs and PRs for a subdirectory are skipped. |
| Prep | `src/agents/prep.mjs` | Syncs the fork with upstream. Pushes `night-shift/base` (the default branch plus an empty commit) to see whether the repo's CI is healthy without any upgrade, and `night-shift/pr-<n>` (the base plus the bot's commits) for each upgrade, each with a draft PR on the fork. |
| CI Watcher | `src/agents/ciwatch.mjs` | Waits for the fork's GitHub Actions runs on a commit and keeps a short excerpt of the first failing job's log. |
| Triage | `src/agents/triage.mjs` | Plain rules, no model: passing, flaky infrastructure (re-run once), the same failure as the base, no CI, timeout, or a code break for the Fixer. |
| Fixer | `src/agents/fixer.mjs` | Runs Tirion headless in a throwaway git worktree with only read, search and edit tools: no shell, no network, no tokens. It commits and pushes Tirion's change. Lockfiles Tirion edits are undone; when `package.json` dependencies change, npm regenerates `package-lock.json` (`--package-lock-only --ignore-scripts`) as a separate commit. A refused permission or a failed npm run counts as an attempt and is tried again; at most `MAX_ATTEMPTS` (default 3) per job and `MAX_FIXES` per night. |
| Reviewer | `src/agents/reviewer.mjs` | A second, fresh Tirion session with read-only tools judges the Fixer's diff, for an upgrade and for a base repair alike (a base repair has no upstream PR; its diff is measured from the default branch): does it fix the real cause or hide it, change behaviour for users, weaken tests, or touch unrelated files? A reject with concrete reasons sends the job back to the Fixer. A job with no pushed fix is not reviewed. It only advises; it replaces neither CI nor SonarQube, and if it cannot run the job goes on unreviewed. |
| Gatekeeper | `src/agents/gatekeeper.mjs` | Checks a diff policy on the Fixer's change (no reverted bump, no deleted or skipped tests, no `@ts-ignore`/`eslint-disable`/`as any`, no hand-edited lockfiles, no files outside source, tests, config and workflows, at most `MAX_DIFF_LINES`), then CI on the branch head, then the SonarQube Cloud quality gate. On a pass it marks the fork PR ready for review and labels it; otherwise it comments why and the PR stays a draft. A change that drops a supported Node version is never marked ready. |
| Reporter | `src/agents/reporter.mjs` | Writes `runs/<shift date>/morning-report.md` and `.html`. Every number comes from the ledger, the log and the job state files. |

`npm run review` (`src/review.mjs`) reads night-shift PRs on the forks that were closed without merging and stores the closing comment as a lesson for that repo; the Fixer gets those lessons, and hints from fixes that passed in other repos, in its prompt.

## Use it on your own repos

1. **Forks or your own repos.** A target is one of two kinds:
   - **A fork**, for someone else's repo: fork it to your account and open the fork's Actions tab once to enable workflows (GitHub turns them off on forks). The crew reads the red Dependabot PRs on the upstream repo and works on copies of them in your fork, after syncing the fork's default branch with upstream.
   - **Your own repo**, where Dependabot opens its PRs directly: set `upstream` and `fork` to the same repo. There is no fork to sync, so that step is skipped.

   For both kinds the crew writes only `night-shift/` branches and its own `[night-shift]` PRs. It never pushes to the default branch, and it never pushes to, edits, labels, closes or comments on the Dependabot PR or its branch; it only reads them. In your own repo, `night-shift/pr-<n>` gets its own merge commit, so its CI runs are separate from the Dependabot PR's. These rules are enforced in code: any other write to GitHub or any other push is refused before it is sent.
2. **`targets.json`.** One entry per repo: `name`, `upstream` (`owner/repo`), `fork` (`you/repo`, or the same as `upstream` for your own repo), `defaultBranch` and `sonarProjectKey`. [`targets.example.json`](targets.example.json) has one of each kind: `barrelsby` as a fork, `my-app` as your own repo. The checked-in `targets.json` lists the author's forks (barrelsby, passport-saml, leasot, client_js, pino-caller, mercurius-federation, awesome-typescript-examples); replace them with yours.
3. **SonarQube Cloud.** Import each fork or own repo into your organization with Automatic Analysis on, and put each project key in `targets.json`. Create a token under My Account → Security.
4. **Discord bot** (optional, for `npm run crew`): steps 1 to 3 of "Try it from Discord".
5. **`.env`.** Copy `.env.example` to `.env` and fill in `GITHUB_TOKEN` (a fine-grained token for the forks; the permissions are listed in the file), `SONAR_TOKEN`, `SONAR_ORG` and, for Discord, the `DISCORD_` settings. `SHIFT_END` (local `HH:MM`), `MAX_FIXES` and `MAX_DIFF_LINES` have defaults. No token is ever passed to Tirion, and `.env` is gitignored.
6. **`npm run check`.** Read-only: for Node.js, git, Tirion, each `.env` setting, GitHub access to each fork, Actions on it, each SonarQube project and Discord (reading the channel, and whether the bot's role may send messages there, worked out without posting) it prints `OK` or exactly what to fix. It never prints a secret, and it exits with code 1 while anything needs fixing.

Then `npm run night`, or `npm run crew` and `start` in Discord.

## The manual

Click a line to open it.

<details>
<summary><b>All commands and settings</b></summary>

- `npm run night`: the real run, until `SHIFT_END`. Logs go to `runs/<shift date>/night.log`.
- `npm run demo`: the same workflow on a local fixture repo, with no GitHub or SonarQube account (it still calls the real Tirion). State lives in `state-demo/`.
- `npx night-shift scan <owner/repo>`: read-only; lists a repo's red Dependabot PRs with a triage of each.
- `npm run review`: learn from closed, unmerged night-shift PRs.
- `npm run crew`: Discord control (see "Discord commands, in full"); `npm run crew -- --demo` runs the demo job instead.
- `npm run check`: the read-only setup check (it also checks `REPORT_REPO` when set; GitHub only tells it your own rights on that repo, so the token's write access is first proven when a report is published. For a fine-grained token, add the repo under "Repository access" with Contents read/write).
- `REPORT_REPO=owner/repo` (optional, off by default): after each shift the morning report is published to `runs/<shift date>/morning-report.md` and `morning-report.html` on the branch `night-shift/reports` of that repo, with an empty `.nojekyll` and an `index.html` that sends visitors to the newest report (created if needed, `[skip ci]` in the commit messages; no other branch or path is written), and Discord links to it. In a public repo the reports are public. If publishing fails, the log says so and Discord shows the local path; a restart never publishes or posts twice.
- `REPORT_SITE=https://<user>.github.io/<repo>` (optional, off by default, needs `REPORT_REPO`): to open the report as a web page, turn on GitHub Pages in that repo (Settings > Pages > Deploy from a branch > `night-shift/reports` > `/ (root)`) and set its address here. After publishing, the crew asks for `<REPORT_SITE>/runs/<shift date>/morning-report.html` every 5 s for up to 2 minutes; once it answers, Discord links to the page, otherwise to the markdown file on GitHub, and the log says why. `npm run check` shows whether it is set and valid.
- `npm test`: the test suite (on Windows PowerShell with scripts disabled, `npm.cmd test`).
- `npm run coverage`: the test suite with Node's built-in coverage (`--experimental-test-coverage`, `src/` only). Measured on 23 December 2026: 95.72% of lines (84.6% of branches, 94.53% of functions).
- `npm run score -- <folder>`: Omega's score of a night from `runs/<folder>/results.json` only (no `.env`, no keys); writes `eval.json` next to it. The end of every shift runs it by itself.
- Each shift appends a trace to `runs/<shift date>/trace.jsonl`: one span per job, one per workflow step inside it, with ids and outcomes only (job id, step, route or status, sha, duration, cost). Omega's anonymous telemetry is off unless you set `OMEGA_TELEMETRY`.
- `node --test --test-name-pattern="pull the plug" test/night.test.mjs`: only the kill-and-resume tests; they kill a night inside each of the 7 steps at the same time and restart it.

</details>

<details>
<summary><b>Discord commands, in full</b></summary>

Type a command in one Discord channel, log off, and the morning report arrives in the same channel. Crew reads and posts through Omega's Discord connector (`createDiscordTools`), every 10 s; it needs no webhook and no public URL. The connector's channel records carry no permissions, so the read-only Send Messages check uses four small read-only Omega tools of crew's own (the bot user, the channel's overrides, the bot's roles, the server's roles), run through the same Omega runtime. Setup: "Try it from Discord" above, then `npm run crew` for the real repos.

Commands (from allowed users only; bots are ignored):

- `start [repo ...] [until <time>]`: no repos means every repo in `targets.json`, no time means `SHIFT_END`. The time can be written `6`, `06`, `6:30`, `06:30`, `6.30`, `18:45`, `6am`, `6 am`, `6:30am` or `6:30 PM`; without am/pm it is 24-hour time, so `6` is 06:00. The reply names the exact end, e.g. "ends Wed 23 Dec, 06:30". An unknown repo or a bad time gets the valid choices back and starts nothing. One shift at a time.
- `status`: the current job, the counts, waiting gates and the end time.
- `stop`: the current job finishes, the report is written and the shift ends.
- `until <time>`: moves the end of the running shift, earlier or later, to the next time the clock shows that time (written as for `start`). It must be at least 10 minutes away. An earlier end lets the current job finish first. The reply gives the old and new end time and when the report will now come, and the report says when it changed. Anything else (`25:00`, `6:75`, `13pm`, `morning`) gets examples back and changes nothing. With no shift running, use `start until <time>`.
- `report`: during a shift, "Progress so far" from the saved state; with no shift running, the last full report again, titled "Last report".
- `repos`: each repo in `targets.json` and what it is doing in this shift (waiting, base check, working, done, skipped), or just the names when no shift is running.
- `help`

All commands also work with `npm run crew -- --demo`.

Crew posts when the shift starts, one line per PR that is ready or needs a human, and the full report (under 2000 characters) when the shift ends. The report greets by the local time the shift really ended or stopped: 05:00-11:59 "Good morning", 12:00-16:59 "Good afternoon", 17:00-21:59 "Good evening", otherwise "Hello"; reports say "Shift 16:19 → 17:00". The file is still called `morning-report.md`. Every report (markdown, HTML, Discord) names only the checks that really ran. Message text is only compared with these commands and repo names; it never reaches a prompt, a shell or a path. Omega asks for approval before each post, and crew approves only `discord_send_message` to the configured channel; the delete tool is never created. The token is never logged and never passed to Tirion. If crew is killed, starting it again resumes the unfinished shift, never handles a message twice and never posts the report twice. On the very first start, older messages are ignored. If Discord is down or rate limited, crew logs it once and tries again later; the shift does not wait for it. Reading and posting are paused apart: if Discord lets the bot read but refuses its posts (for a 403, crew says the bot's role needs Send Messages in the channel), crew logs that once, keeps reading commands, waits longer between post attempts (up to 5 minutes), and posts everything that is waiting once posting works again. `npm run night` works as before.

</details>

<details>
<summary><b>How a night runs, step by step</b></summary>

1. Base check per repo first. A green base means upgrades build on the default branch; a base the Fixer repaired means upgrades build on `night-shift/base`. A base whose empty commit starts no CI (for example `paths-ignore`) is unknown: its upgrades build on the default branch and their own CI decides. If that repo's first upgrade also starts no CI, the rest of the repo is skipped for the shift.
2. Upgrades run round-robin across repos (the first of each repo in `targets.json` order, then the second of each), the same order after a restart.
3. Every 30 minutes the Scout looks again and new red PRs are queued; a heartbeat line goes to the log every 10 minutes.
4. At `SHIFT_END`, one last re-check of waiting gates, then the morning report. A night that stops early (a setup error, an unexpected error) still writes the report and says why.

</details>

<details>
<summary><b>How the SonarQube gate is checked</b></summary>

- A quality-gate result only counts once SonarQube has analysed the PR's head commit (checked with `/api/project_pull_requests/list`). An analysis of an older commit is "not analysed yet", never a pass or a fail.
- Inside a job the gate polls every 30 s for at most 4 minutes; then the job is "waiting" and the next job starts.
- SonarQube Cloud sometimes leaves an analysis queued until the PR gets another event. When the head is still not analysed after 90 s (or at a re-check), the crew closes and reopens its own fork PR once per head sha to trigger it. It never does this to upstream PRs, and it never comments or changes the draft state.
- Waiting gates are re-checked between jobs and at each watch, at most every 5 minutes: a cheap "is the head analysed?" call first, the gate only after that, no polling. A gate that fails on a re-check sends the job back to the Fixer with SonarQube's issues, within the usual attempts and `MAX_FIXES`.

</details>

<details>
<summary><b>How a restart works</b></summary>

- Every JSON state file is written to a temp file, fsynced and renamed, so a kill leaves the previous version intact.
- The running workflow's checkpoint is saved to `state/checkpoint.json` after every step; a restart continues from that step ("picked up again from step N of 7") without redoing a push, a Fixer attempt, a review or a CI wait that already finished. Finished jobs are in the append-only `state/ledger.jsonl` and are skipped.
- A Fixer commit that was made but not pushed is pushed on restart; a missing lockfile commit is added.
- A fork PR left closed by a kill between the close and the reopen is reopened first on the next start and at every re-check.
- If Tirion is unavailable (exit 75, plan limit) or a step crashes (network, GitHub down), the job is not ledgered and is tried again at the next watch; a crashing job is ledgered as `error` after 3 tries.
- All files of one shift stay in `runs/<shift date>/`, also past midnight and after a restart.

</details>

## What the crew never does

- Merge anything. It only marks the crew's own fork PRs ready for review.
- Push to, comment on or close anything on the upstream repos. All branches, PRs and comments are on the forks, and comments go through a filter so they never create cross-references on upstream PRs.
- Give Tirion a shell, network access or a token, or run `npm install` with scripts.
- Revert or pin back the upgrade to make CI green.

## Limits

- npm projects on GitHub Actions only. Only `package-lock.json` is regenerated; yarn and pnpm lockfiles are restored but not updated.
- Grouped Dependabot PRs and PRs for a subdirectory are skipped.
- A fix that passes CI, the Reviewer and SonarQube can still be wrong. "Ready for review" means a person should review it, not merge it blind.
- Triage is a set of text rules over the CI log; an unusual failure can be classified wrongly.
- If SonarQube never analyses a PR, the job stays "waiting" in the report.
- The morning report uses a plain template; no model writes its text.
- SonarQube passed every change that reached it on the 22 December night, so sending its issues back to Tirion did not happen in that run.
- There is no trace for the 22 December night, because tracing was added later. The 23 December daytime run has [one](runs/2026-12-23/trace.jsonl).
- Whether the crew's memory makes later fixes better has not been measured.

## Tools used

- **Tirion**: wrote all of the code, and is the crew's Fixer and Reviewer. How it was built: [docs/build-journal.md](docs/build-journal.md).
- **Claude Code**: planning, prompts, review and debugging, fourteen commits (two checklist updates, the night log, one commit of Tirion's changes, the new report picture, the video link, the 23 December run, the proof list with the session links, two more proof lines, three for the tools overview with its pictures, and two for the refused fixes and the folded manual), a correction to one upstream pull request, the README's report picture, the design sample for the report page, and the demo video.
- **Omega** (`@future-agi/omega-core`, `@future-agi/omega-memory`): the workflow and its checkpoints, running Tirion as a subagent (the Fixer and the Reviewer), the Discord connector with its approval gate for posts, and the crew's memory of fixes and lessons.
- **Omega SDK** (`@future-agi/omega-sdk`): `evaluate()` scores every night with four checks (full proof, a real test answer, an explanation, within the attempt limit) into `eval.json`; `traced()` and `withTraceSink()` write each shift's job and step spans to `trace.jsonl`.
- **SonarQube Cloud**: quality gates on the target forks' PRs.
