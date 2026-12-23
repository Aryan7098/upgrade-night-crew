Good morning. Night shift 14:54 → 17:45 (2h 50m), 7 repos, 8 red Dependabot PRs.
The end time changed from 17:30 to 17:00 at 16:21.
The end time changed from 17:00 to 17:45 at 16:27.

  barrelsby: 8 red PRs; base CI fixed (needs a human: drops Node 12, 14, 16, 17, https://github.com/Aryan7098/barrelsby/pull/23); 6 went green with no code change; 1 fixed by Tirion and proven; 1 draft needs a human.
  passport-saml: 0 red PRs.
  leasot: 0 red PRs.
  client_js: 0 red PRs.
  pino-caller: 0 red PRs.
  mercurius-federation: 0 red PRs.
  awesome-typescript-examples: 0 red PRs.

  2 code breaks handed to Tirion: 1 fixed and proven on CI + SonarQube gate · 0 gave up (see below)
  1 base fix (1 by Tirion); 6 PRs went green from the base fix alone.
  SonarQube sent 0 fixes back; the Gatekeeper rejected 0 changes by diff policy.
  Reviewer (a second Tirion session): 2 approved, 0 rejected, 0 skipped.
  barrelsby#729@7520167: approved
  barrelsby#727@3a8eb7b: approved
  Tirion spend: $1.77 · CI minutes waited: 7 · shift length: 2h 50m

Needs you:
- Ready for review: barrelsby#732@d3e1782 — https://github.com/Aryan7098/barrelsby/pull/24
- Ready for review: barrelsby#731@af5e2dd — https://github.com/Aryan7098/barrelsby/pull/25
- Ready for review: barrelsby#730@df51c1c — https://github.com/Aryan7098/barrelsby/pull/26
- Ready for review: barrelsby#729@7520167 — https://github.com/Aryan7098/barrelsby/pull/27
- Ready for review: barrelsby#728@e89b21c — https://github.com/Aryan7098/barrelsby/pull/28
- Ready for review: barrelsby#726@4e72414 — https://github.com/Aryan7098/barrelsby/pull/30
- Ready for review: barrelsby#725@00a9123 — https://github.com/Aryan7098/barrelsby/pull/31
- Draft, needs a human: barrelsby#base@2026-12-22 — https://github.com/Aryan7098/barrelsby/pull/23 — drops Node 12, 14, 16, 17: CI matrix no longer tests Node 12, 14, 16, 17
- Draft, needs a human: barrelsby#727@3a8eb7b — https://github.com/Aryan7098/barrelsby/pull/29 — drops Node 6, 18: CI matrix no longer tests Node 18; package.json engines.node ">=6.0.0" -> "^20.19.0 || ^22.12.0 || >=23"

What went wrong:
- Nothing broke: every job that reached the crew was proven or is waiting.

Learned tonight:
- Fix hint: brace-expansion 1.1.11 → 1.1.21 in barrelsby — no code change needed
- Fix hint: js-yaml 3.14.1 → 3.15.2 in barrelsby — no code change needed
- Fix hint: browserslist 4.19.1 → 4.28.8 in barrelsby — no code change needed
- Fix hint: prettier 3.0.2 → 3.9.5 in barrelsby — no code change needed
- Fix hint: @types/node 18.14.6 → 26.1.1 in barrelsby — @types/node 26 uses syntax that TypeScript 4.9.5 can't parse, causing TS1139 in ffi.d.ts.
- Fix hint: yargs 17.7.2 → 18.0.0 in barrelsby — Adapted to yargs 18 (ESM-only, no global instance).; Set babel-plugin-transform-import-meta to { module: 'ES6' } in babel.config.js.
- Fix hint: brace-expansion 1.1.11 → 1.1.21 in barrelsby — no code change needed
- Fix hint: js-yaml 3.14.1 → 3.15.2 in barrelsby — no code change needed
- Fix hint: browserslist 4.19.1 → 4.28.8 in barrelsby — no code change needed
- Fix hint: @types/node 18.14.6 → 26.1.1 in barrelsby — @types/node 26 uses syntax TypeScript 4.9.5 can't parse (TS1139 in ffi.d.ts).
- Fix hint: prettier 3.0.2 → 3.9.5 in barrelsby — no code change needed
- Fix hint: @types/signale 1.4.4 → 1.4.7 in barrelsby — no code change needed
- Fix hint: snyk 1.1114.0 → 1.1306.0 in barrelsby — no code change needed

