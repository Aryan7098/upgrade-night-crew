Good morning. Shift 22:30 → 08:30 (9h 59m), 6 repos, 19 red Dependabot PRs.
In short: 8 ready, 14 gave up, 8 PRs to review.
The end time changed from 05:30 to 08:30 at 23:46.

Needs you:
- awesome-typescript-examples base: base CI repaired by Tirion; #19, #17, #15, #14, #13, #11 build on it, merge it first — https://github.com/Aryan7098/awesome-typescript-examples/pull/2
- awesome-typescript-examples #19: brace-expansion 1.1.11 → 1.1.21, green on the repaired base, no code change — https://github.com/Aryan7098/awesome-typescript-examples/pull/3
- passport-saml #996: @types/node 18.19.130 → 26.6.3, green with no code change — https://github.com/Aryan7098/passport-saml/pull/7
- awesome-typescript-examples #17: js-yaml 3.14.1 → 3.15.2, green on the repaired base, no code change — https://github.com/Aryan7098/awesome-typescript-examples/pull/4
- awesome-typescript-examples #15: browserslist 4.21.9 → 4.28.8, green on the repaired base, no code change — https://github.com/Aryan7098/awesome-typescript-examples/pull/5
- passport-saml #994: chai 4.5.0 → 6.3.0, fixed by Tirion in 1 attempt, Reviewer approved — https://github.com/Aryan7098/passport-saml/pull/9
- awesome-typescript-examples #14: qs 6.11.0 → 6.16.0, express 4.18.2 → 5.2.1, green on the repaired base, no code change — https://github.com/Aryan7098/awesome-typescript-examples/pull/6
- awesome-typescript-examples #11: body-parser 1.20.1 → 1.20.6, express 4.18.2 → 4.22.2, green on the repaired base, no code change — https://github.com/Aryan7098/awesome-typescript-examples/pull/8

What went wrong:
- passport-saml:
  - #993: gave up after 3 Tirion attempts — ✖ ERROR: TypeError: Cannot read properties of undefined (reading 'run')
  - #995: gave up after 3 Tirion attempts — 54:63 error Expected "done" callback to be handled mocha/handle-done-callback
  - #1004: gave up after 3 Tirion attempts — Error [ERR_REQUIRE_ESM]: require() of ES Module /home/runner/work/passport-saml/passport-saml/node_modules/mocha/lib/cli/parse-args.js from…
- leasot #343: gave up after 3 Tirion attempts — changes files outside src, lib, tests, spec, config and .github/workflows: tools/typedoc/package.json
- client_js base: gave up after 1 Tirion attempt — the last CI run only had cancelled jobs, none failed; its upgrades were skipped tonight (how many is not known: none were queued)
- pino-caller:
  - base: no CI ran — enable Actions on the fork
  - #203, #200, #195: gave up after 1 Tirion attempt — the last CI run only had cancelled jobs, none failed
  - #204, #198, #197: gave up after 3 Tirion attempts — the last CI run only had cancelled jobs, none failed
  - #206: gave up after 3 Tirion attempts — TypeError: Key "rules": Key "@stylistic/func-call-spacing": Could not find "func-call-spacing" in plugin "@stylistic".
- mercurius-federation base: gave up after 3 Tirion attempts — the last CI run only had cancelled jobs, none failed; its upgrades were skipped tonight (how many is not known: none were queued)
- awesome-typescript-examples #13: gave up after 3 Tirion attempts — changes files outside src, lib, tests, spec, config and .github/workflows: jest.esm-transformer.js

Night diary:
- 22:30 night: Clocked in with 6 repos on the list and a fresh pot of virtual coffee.
- 22:58 fixer: First fix of the night pushed for mercurius-federation#base (cd02058). Now the long stare at CI.
- 23:46 crew: End time moved from 05:30 to 08:30. The night shift resets its alarm.
- 23:54 night: awesome-typescript-examples base is ready for review. First green of the night!
- 00:02 reviewer: The Reviewer sent passport-saml#1004 back for another pass. Tough but fair.
- 00:14 gate: Blocked a change to leasot#343 that touched files outside the allowed folders. Rules are rules.
- 04:57 night: Last job of the night: pino-caller #195 (gave up). Lights off.

Learned tonight:
- Fix hint: brace-expansion 1.1.11 → 1.1.21 in awesome-typescript-examples — no code change needed
- Fix hint: @types/node 18.19.130 → 26.6.3 in passport-saml — no code change needed
- Fix hint: js-yaml 3.14.1 → 3.15.2 in awesome-typescript-examples — no code change needed
- Fix hint: browserslist 4.21.9 → 4.28.8 in awesome-typescript-examples — no code change needed
- Fix hint: chai 4.5.0 → 6.3.0 in passport-saml — chai 6 is ESM-only, and on Node 18 the CommonJS test files compiled by ts-node can't require() it.
- Fix hint: qs 6.11.0 → 6.16.0 in awesome-typescript-examples — no code change needed
- Fix hint: express 4.18.2 → 5.2.1 in awesome-typescript-examples — no code change needed
- Fix hint: body-parser 1.20.1 → 1.20.6 in awesome-typescript-examples — no code change needed
- Fix hint: express 4.18.2 → 4.22.2 in awesome-typescript-examples — no code change needed

Details:
  passport-saml: 5 red PRs; base CI healthy; 1 went green with no code change; 1 fixed by Tirion and proven; 3 gave up.
  leasot: 1 red PR; base CI healthy; 1 gave up.
  client_js: not checked this shift; base CI: gave up.
  pino-caller: 7 red PRs; base CI: no CI ran; 7 gave up.
  mercurius-federation: not checked this shift; base CI: gave up.
  awesome-typescript-examples: 6 red PRs; base CI fixed (https://github.com/Aryan7098/awesome-typescript-examples/pull/2); 5 went green with no code change; 1 gave up.

  13 code breaks handed to Tirion: 1 fixed and proven on CI + SonarQube gate · 12 gave up (see below)
  1 base fix (1 by Tirion); 5 PRs went green from the base fix alone.
  SonarQube sent 0 fixes back; the Gatekeeper rejected 2 changes by diff policy.
  Reviewer (a second Tirion session): 3 approved, 2 rejected, 0 skipped.
  passport-saml#1004@0542089: rejected
  leasot#343@83ec6ff: approved
  passport-saml#994@a40e467: approved
  passport-saml#993@c65bb98: rejected
  awesome-typescript-examples#13@cdd2e48: approved
  Tirion spend: $9.58 · CI minutes waited: 317 · shift length: 9h 59m

