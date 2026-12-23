# Build journal

How Upgrade Night Crew was built, from git log and Tirion's saved sessions. Times are IST.

## How we worked

- A person decides what to build and what counts as done.
- Claude Code plans the work, writes the prompts and reviews the result.
- Tirion writes the code.
- SonarQube Cloud and the test suite check it.

## Tirion's build sessions

Cost is Tirion's own estimate. Each link opens the session as Tirion exported it: the prompts and Tirion's answers, without tool output.

| Session | Cost | What was built |
|---|---|---|
| [20 Dec 21:46 to 22:10](https://aryan7098.github.io/upgrade-night-crew/sessions/2026-12-20-2146.html) | $2.31 | The foundation (crash-safe state, night log, env loader, tests, CI) and a first Scout. |
| [21 Dec 13:12 to 20:51](https://aryan7098.github.io/upgrade-night-crew/sessions/2026-12-21-1312.html) | $33.92 | The crew itself: GitHub helper, Scout for red Dependabot PRs, Prep, CI Watcher, Triage, the Fixer (Tirion in a worktree), the Gatekeeper with SonarQube, and the night loop as one Omega workflow per upgrade. |
| [21 Dec 22:58 to 22 Dec 00:50](https://aryan7098.github.io/upgrade-night-crew/sessions/2026-12-21-2258.html) | $3.18 | A shift's files stay in one folder across midnight; a refused protected-file edit gives up that job instead of stopping the night. |
| [22 Dec 08:12 to 14:13](https://aryan7098.github.io/upgrade-night-crew/sessions/2026-12-22-0812.html) | $24.69 | Refusals, lockfiles and outages no longer stop a shift; the Reviewer; the gate only counts the exact commit SonarQube analysed; round-robin queue. |
| [22 Dec 14:22 to 19:31](https://aryan7098.github.io/upgrade-night-crew/sessions/2026-12-22-1422.html) | $42.77 | Discord control (start, until, report, repos), the Discord demo, the setup check, own-repo support and write guards. |
| [23 Dec 10:37 to 16:15](https://aryan7098.github.io/upgrade-night-crew/sessions/2026-12-23-1037.html) | $49.18 | Resume tests for a kill in every step, re-running cancelled CI, the new morning report and web page, Omega scoring and tracing, base repair reviews, README work, the punch-clock report page, and the CI Watcher fix. |

The 5 commits from 21 Dec, 21:11 to 21:29 (memory, report, demo mode, scan) were also written with Tirion, but that session is no longer in Tirion's saved list, so its cost is missing.

## SonarQube issues fixed in our own code

| Commit | What it fixed |
|---|---|
| `bc5891b` | Slow, backtracking regular expressions in the CI excerpt, Fixer and Gatekeeper, and other findings from the gate. |
| `01578e0` | The last issues in the Reporter and Scout: CI log lines and "and" lists are split without a backtracking regular expression. |
| `344e1b6` | The CLI's `main()` promise had no rejection handler; an error now sets exit code 1 with a message. |
| `3df2dec` | A regular expression with `^` on only one alternative (S5850): the alternatives are grouped. |
| `89dafb0` | The same regular expression, with the anchor moved inside the first group (S5850). |
| `98ce182` | Five slow regular expressions (S8786) in publishing and the Reporter, replaced by small loops, bounded counts or `split`. |

## What Claude Code did

Planning, prompts, review and debugging, fourteen commits (two checklist updates, the night log, one commit of Tirion's changes, the new report picture, the video link, the 23 December run, the proof list with the session links, two more proof lines, three for the tools overview with its pictures, and two for the refused fixes and the folded manual), a correction to one upstream pull request, the README's report picture, the design sample for the report page, and the demo video.
