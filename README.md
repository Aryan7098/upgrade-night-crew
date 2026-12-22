# Upgrade Night Crew (Night Shift)

Dependabot opens upgrade PRs; some go red because a major version broke the code, and they sit there. This project runs overnight on a list of repos. For each red Dependabot (or Renovate) PR it works out why CI is red, asks Tirion to fix real code breaks on a copy of the PR in your fork, checks the fix on the project's own GitHub Actions CI and the SonarQube Cloud quality gate, and in the morning writes a report of what is ready, what needs a person and what failed.

Built for the WeMakeDevs Night Shift hackathon. The design notes are in [planning/SPEC.md](planning/SPEC.md).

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
| Reviewer | `src/agents/reviewer.mjs` | A second, fresh Tirion session with read-only tools judges the Fixer's diff: does it fix the real cause or hide it, change behaviour for users, weaken tests, or touch unrelated files? A reject with concrete reasons sends the job back to the Fixer. It only advises; it replaces neither CI nor SonarQube, and if it cannot run the job goes on unreviewed. |
| Gatekeeper | `src/agents/gatekeeper.mjs` | Checks a diff policy on the Fixer's change (no reverted bump, no deleted or skipped tests, no `@ts-ignore`/`eslint-disable`/`as any`, no hand-edited lockfiles, no files outside source, tests, config and workflows, at most `MAX_DIFF_LINES`), then CI on the branch head, then the SonarQube Cloud quality gate. On a pass it marks the fork PR ready for review and labels it; otherwise it comments why and the PR stays a draft. A change that drops a supported Node version is never marked ready. |
| Reporter | `src/agents/reporter.mjs` | Writes `runs/<shift date>/morning-report.md` and `.html`. Every number comes from the ledger, the log and the job state files. |

`npm run review` (`src/review.mjs`) reads night-shift PRs on the forks that were closed without merging and stores the closing comment as a lesson for that repo; the Fixer gets those lessons, and hints from fixes that passed in other repos, in its prompt.

## Targets

`targets.json` lists the repos, each with its upstream, the fork under `Aryan7098`, the default branch and the SonarQube Cloud project key:

barrelsby, passport-saml, leasot, client_js, pino-caller, mercurius-federation, awesome-typescript-examples.

## Setup

Needs Node.js 22.18 or newer, git, and the [Tirion](https://github.com/tirioncode/tirion) CLI signed in (`tirion auth login`). Each target needs a fork with GitHub Actions enabled and a SonarQube Cloud project with Automatic Analysis.

1. `npm install`
2. Copy `.env.example` to `.env` and fill in `GITHUB_TOKEN` (fine-grained token for the forks; the needed permissions are listed in the file), `SONAR_TOKEN` and `SONAR_ORG`. `SHIFT_END` (local `HH:MM`), `MAX_FIXES` and `MAX_DIFF_LINES` have defaults. No token is ever passed to Tirion, and `.env` is gitignored.
3. Check `targets.json`.
4. `npm test`

## Running it

- `npm run night`: the real run, until `SHIFT_END`. Logs go to `runs/<shift date>/night.log`.
- `npm run demo`: the same workflow on a local fixture repo, with no GitHub or SonarQube account (it still calls the real Tirion). State lives in `state-demo/`.
- `npx night-shift scan <owner/repo>`: read-only; lists a repo's red Dependabot PRs with a triage of each.
- `npm run review`: learn from closed, unmerged night-shift PRs.
- `npm run crew`: Discord control (below).

## Discord control

Type a command in one Discord channel, log off, and the morning report arrives in the same channel. Crew reads the channel every 10 s through Omega's Discord connector; it needs no webhook and no public URL.

1. [Discord Developer Portal](https://discord.com/developers/applications): New Application → Bot → Reset Token. Under Privileged Gateway Intents, turn on **Message Content Intent**.
2. OAuth2 → URL Generator: scope `bot`, permissions View Channels, Read Message History and Send Messages. Open the URL and add the bot to your server.
3. In Discord, turn on Developer Mode (Settings → Advanced), then right-click to copy the channel id, the server id and the user id of everyone allowed to give commands.
4. In `.env`: `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`, `DISCORD_GUILD_ID` (used only to read the channel name) and `DISCORD_ALLOWED_USER_IDS` (comma separated; empty means nobody).
5. `npm run crew`. It checks the setup and says what is wrong (a missing setting, a rejected token, no access to the channel, empty message text when Message Content Intent is off). When everything is fine it prints `crew is listening in #<channel>`.

Commands (from allowed users only; bots are ignored):

- `start [repo ...] [until HH:MM]`: no repos means every repo in `targets.json`, no time means `SHIFT_END`. An unknown repo or a bad time gets the valid choices back and starts nothing. One shift at a time.
- `status`: the current job, the counts, waiting gates and the end time.
- `stop`: the current job finishes, the report is written and the shift ends.
- `help`

Crew posts when the shift starts, one line per PR that is ready or needs a human, and a "Good morning" report under 2000 characters at the end. Message text is only compared with these commands and repo names; it never reaches a prompt, a shell or a path. Omega asks for approval before each post, and crew approves only `discord_send_message` to the configured channel; the delete tool is never created. The token is never logged and never passed to Tirion. If crew is killed, starting it again resumes the unfinished shift, never handles a message twice and never posts the report twice. On the very first start, older messages are ignored. If Discord is down or rate limited, crew logs it once and tries again later; the shift does not wait for it. `npm run night` works as before.

## How a night runs

1. Base check per repo first. A green base means upgrades build on the default branch; a base the Fixer repaired means upgrades build on `night-shift/base`. A base whose empty commit starts no CI (for example `paths-ignore`) is unknown: its upgrades build on the default branch and their own CI decides. If that repo's first upgrade also starts no CI, the rest of the repo is skipped for the shift.
2. Upgrades run round-robin across repos (the first of each repo in `targets.json` order, then the second of each), the same order after a restart.
3. Every 30 minutes the Scout looks again and new red PRs are queued; a heartbeat line goes to the log every 10 minutes.
4. At `SHIFT_END`, one last re-check of waiting gates, then the morning report. A night that stops early (a setup error, an unexpected error) still writes the report and says why.

## SonarQube

- A quality-gate result only counts once SonarQube has analysed the PR's head commit (checked with `/api/project_pull_requests/list`). An analysis of an older commit is "not analysed yet", never a pass or a fail.
- Inside a job the gate polls every 30 s for at most 4 minutes; then the job is "waiting" and the next job starts.
- SonarQube Cloud sometimes leaves an analysis queued until the PR gets another event. When the head is still not analysed after 90 s (or at a re-check), the crew closes and reopens its own fork PR once per head sha to trigger it. It never does this to upstream PRs, and it never comments or changes the draft state.
- Waiting gates are re-checked between jobs and at each watch, at most every 5 minutes: a cheap "is the head analysed?" call first, the gate only after that, no polling. A gate that fails on a re-check sends the job back to the Fixer with SonarQube's issues, within the usual attempts and `MAX_FIXES`.

## Restarts

- Every JSON state file is written to a temp file, fsynced and renamed, so a kill leaves the previous version intact.
- The running workflow's checkpoint is saved to `state/checkpoint.json` after every step; a restart continues from that step ("picked up again from step N of 7") without redoing a push, a Fixer attempt, a review or a CI wait that already finished. Finished jobs are in the append-only `state/ledger.jsonl` and are skipped.
- A Fixer commit that was made but not pushed is pushed on restart; a missing lockfile commit is added.
- A fork PR left closed by a kill between the close and the reopen is reopened first on the next start and at every re-check.
- If Tirion is unavailable (exit 75, plan limit) or a step crashes (network, GitHub down), the job is not ledgered and is tried again at the next watch; a crashing job is ledgered as `error` after 3 tries.
- All files of one shift stay in `runs/<shift date>/`, also past midnight and after a restart.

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

## Tools used

- **Tirion**: wrote all of the code, and is the crew's Fixer and Reviewer.
- **Claude Code**: planning and review of the work ([planning/](planning/)).
- **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`): the workflow, checkpoints, running Tirion as a subagent, and the crew's memory.
- **SonarQube Cloud**: quality gates on the target forks' PRs.
