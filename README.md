# Upgrade Night Crew (Night Shift)

Every team has a pile of red Dependabot PRs nobody touches, because a major version broke the code. Overnight, a crew of Omega agents picks them up: it finds out *why* each one is red, hands the real code breaks to Tirion, proves each fix on the project's own CI, and only marks it ready once SonarQube's quality gate passes. You wake up to green PRs and a morning report.

Built for the WeMakeDevs Night Shift hackathon. The design is in [planning/SPEC.md](planning/SPEC.md).

## The crew

```
Scout ──► Runner ──► Fixer (Tirion) ──► Reviewer (Tirion, read-only) ──► Gatekeeper (SonarQube) ──► Reporter
```

| Agent | Job |
|---|---|
| Scout | finds JS/TS code blocks in a target's `*.md` files |
| Runner | runs each snippet in a sandbox with no tokens and sorts the failures; only real drift moves on |
| Fixer | Tirion runs headless in a throwaway git worktree and edits the markdown |
| Reviewer | a second, fresh Tirion session with only read and search tools judges the Fixer's change: does it fix the real cause, change behaviour for users, weaken tests, or touch unrelated files? A reject with concrete reasons sends the job back to the Fixer. It advises before the Gatekeeper and replaces neither CI nor SonarQube; if it cannot run, the job goes on to the Gatekeeper unreviewed |
| Gatekeeper | re-runs the fixed snippet, rejects any non-`.md` change, opens a PR on the fork, waits for the SonarQube Cloud gate |
| Reporter | writes `runs/<shift date>/morning-report.md` |

Status: foundation only so far (crash-safe state, logging, config). The agents come next.

## Setup

Needs Node.js 22.18 or newer, git, and the [Tirion](https://github.com/tirioncode/tirion) CLI.

1. Install dependencies:
   ```sh
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in the model API key, `GITHUB_TOKEN`, `SONAR_TOKEN` and `SONAR_ORG`. `SHIFT_END` (local `HH:MM`) and `MAX_FIXES` have defaults. `.env` is gitignored, and the loader in `src/env.mjs` never prints values.
3. Check the targets in `targets.json` (forks of yaml, ajv and xstate, with their SonarQube Cloud project keys).
4. Run the tests:
   ```sh
   npm test
   ```

## How it survives a pulled plug

- `src/state.mjs` writes every JSON file to a temp file, fsyncs it, and renames it over the target, so a kill leaves the previous file intact.
- Finished snippets go into the append-only `state/ledger.jsonl`; a restart skips them.
- The latest workflow checkpoint lives in `state/checkpoint.json` and is cleared when a snippet's workflow ends.
- `src/log.mjs` writes `runs/<date>/night.log.jsonl` and a readable `runs/<date>/night.log`, where `<date>` is the date the shift started (kept in `state/checkpoint.json`), so a shift that runs past midnight, or restarts after it, keeps one folder.

## Tools used

- **Tirion**: built this project, and is the crew's Fixer.
- **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`): agent workflows, checkpoints, running Tirion as a subagent.
- **SonarQube Cloud**: Automatic Analysis on this repo and on the target forks; the Gatekeeper waits for each PR's quality gate.
- **Claude Code**: planning notes in [planning/](planning/).
