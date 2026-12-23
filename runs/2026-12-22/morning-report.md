Good morning. Shift 22:30 → 08:30 (9h 59m), 6 repos, 19 red Dependabot PRs.
The end time changed from 05:30 to 08:30 at 23:46.

  passport-saml: 5 red PRs; base CI healthy; 1 went green with no code change; 1 fixed by Tirion and proven; 3 gave up.
  leasot: 1 red PR; base CI healthy; 1 gave up.
  client_js: not checked this shift; base CI gave-up.
  pino-caller: 7 red PRs; base CI no-ci; 7 gave up.
  mercurius-federation: not checked this shift; base CI fixed (needs a human: drops Node 20, https://github.com/Aryan7098/mercurius-federation/pull/2).
  awesome-typescript-examples: 6 red PRs; base CI fixed (https://github.com/Aryan7098/awesome-typescript-examples/pull/2); 5 went green with no code change; 1 gave up.

  13 code breaks handed to Tirion: 1 fixed and proven on CI + SonarQube gate · 12 gave up (see below)
  2 base fixes (2 by Tirion); 5 PRs went green from the base fix alone.
  SonarQube sent 0 fixes back; the Gatekeeper rejected 2 changes by diff policy.
  Reviewer (a second Tirion session): 3 approved, 2 rejected, 0 skipped.
  passport-saml#1004@0542089: rejected
  leasot#343@83ec6ff: approved
  passport-saml#994@a40e467: approved
  passport-saml#993@c65bb98: rejected
  awesome-typescript-examples#13@cdd2e48: approved
  Tirion spend: $9.58 · CI minutes waited: 317 · shift length: 9h 59m

Needs you:
- Ready for review: awesome-typescript-examples#base@2026-12-22 — https://github.com/Aryan7098/awesome-typescript-examples/pull/2
- Ready for review: awesome-typescript-examples#19@39db280 — https://github.com/Aryan7098/awesome-typescript-examples/pull/3
- Ready for review: passport-saml#996@7bcf03a — https://github.com/Aryan7098/passport-saml/pull/7
- Ready for review: awesome-typescript-examples#17@0708234 — https://github.com/Aryan7098/awesome-typescript-examples/pull/4
- Ready for review: awesome-typescript-examples#15@24dc416 — https://github.com/Aryan7098/awesome-typescript-examples/pull/5
- Ready for review: passport-saml#994@a40e467 — https://github.com/Aryan7098/passport-saml/pull/9
- Ready for review: awesome-typescript-examples#14@2ead471 — https://github.com/Aryan7098/awesome-typescript-examples/pull/6
- Ready for review: awesome-typescript-examples#11@4c0074c — https://github.com/Aryan7098/awesome-typescript-examples/pull/8

What went wrong:
- passport-saml#1004@0542089: gave up after 3 attempts — still failing after 3 Tirion attempts: Error [ERR_REQUIRE_ESM]: require() of ES Module /home/runner/work/passport-saml/passport-saml/node_modules/mocha/lib/cli/parse-args.js from…
- leasot#343@83ec6ff: gave up after 3 attempts — still failing after 3 Tirion attempts: changes files outside src, lib, tests, spec, config and .github/workflows: tools/typedoc/package.json
- pino-caller#206@8209876: gave up after 3 attempts — still failing after 3 Tirion attempts: TypeError: Key "rules": Key "@stylistic/func-call-spacing": Could not find "func-call-spacing" in plugin "@stylistic".
- pino-caller#204@90e0201: gave up after 3 attempts — still failing after 3 Tirion attempts:
- passport-saml#995@d1ae8eb: gave up after 3 attempts — still failing after 3 Tirion attempts: 54:63 error Expected "done" callback to be handled mocha/handle-done-callback
- pino-caller#203@6fd71ff: gave up after 1 attempt — I'm finishing a check of the workflow and test setup to see whether anything depends on setup-node behaviour that v7 changed.
- pino-caller#200@2abe5db: gave up after 1 attempt — I made no changes.
- passport-saml#993@c65bb98: gave up after 3 attempts — still failing after 3 Tirion attempts: ✖ ERROR: TypeError: Cannot read properties of undefined (reading 'run')
- pino-caller#198@573196f: gave up after 3 attempts — still failing after 3 Tirion attempts:
- awesome-typescript-examples#13@cdd2e48: gave up after 3 attempts — still failing after 3 Tirion attempts: changes files outside src, lib, tests, spec, config and .github/workflows: jest.esm-transformer.js
- pino-caller#197@3df7eae: gave up after 3 attempts — still failing after 3 Tirion attempts:
- pino-caller#195@e8de42b: gave up after 1 attempt — I didn't change anything.
- pino-caller#base@2026-12-22: no-ci — no CI ran: enable Actions on the fork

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

