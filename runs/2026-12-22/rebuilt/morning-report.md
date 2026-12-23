🌅 **Good morning! The night crew is clocking out.**
We took on 19 broken upgrades in 9h 59m (22:30 → 08:30).

✅ **8 ready** (7 upgrades + 1 base repair) · 💥 **14 beat us** (12 upgrades + 2 bases) · 💸 **$9.58**
🎯 Omega's score: 7 of 8 ready results have full proof; 16 of 25 jobs ended with a real test answer.

## ☕ Your coffee-break list
1. **awesome-typescript-examples base**: base CI repaired by Tirion; merge it first, 5 ready upgrades build on it. [PR 2](https://github.com/Aryan7098/awesome-typescript-examples/pull/2)
2. **passport-saml #994** chai 4.5.0 → 6.3.0: fixed by Tirion in 1 attempt, Reviewer approved. [PR 9](https://github.com/Aryan7098/passport-saml/pull/9)
3. **awesome-typescript-examples #19** brace-expansion 1.1.11 → 1.1.21: green on the repaired base, no code change. [PR 3](https://github.com/Aryan7098/awesome-typescript-examples/pull/3)
4. **passport-saml #996** @types/node 18.19.130 → 26.6.3: green with no code change. [PR 7](https://github.com/Aryan7098/passport-saml/pull/7)
5. **awesome-typescript-examples #17** js-yaml 3.14.1 → 3.15.2: green on the repaired base, no code change. [PR 4](https://github.com/Aryan7098/awesome-typescript-examples/pull/4)
6. **awesome-typescript-examples #15** browserslist 4.21.9 → 4.28.8: green on the repaired base, no code change. [PR 5](https://github.com/Aryan7098/awesome-typescript-examples/pull/5)
7. **awesome-typescript-examples #14** qs 6.11.0 → 6.16.0, express 4.18.2 → 5.2.1: green on the repaired base, no code change. [PR 6](https://github.com/Aryan7098/awesome-typescript-examples/pull/6)
8. **awesome-typescript-examples #11** body-parser 1.20.1 → 1.20.6, express 4.18.2 → 4.22.2: green on the repaired base, no code change. [PR 8](https://github.com/Aryan7098/awesome-typescript-examples/pull/8)

## ⭐ Star and villain
- ⭐ **Star of the night**: Tirion fixed passport-saml #994 (chai 4.5.0 → 6.3.0) in 1 attempt, and the Reviewer approved it.
- 🦹 **Villain of the night**: 8 of 14 failed jobs ended with cancelled CI jobs, not failing tests.
- 🕵️ **Caught at 00:02**: a fix for passport-saml #1004 that made Node 18 pass by removing the Node 18 tests. Nice try. Sent back.

## 📓 Night diary
- 🌙 22:30 night: Clocked in with 6 repos on the list and a fresh pot of virtual coffee.
- 🔧 22:58 fixer: First fix of the night pushed for mercurius-federation base. Now the long stare at CI.
- ⏰ 23:46 crew: End time moved from 05:30 to 08:30. The crew resets its alarm.
- 🏗️ 23:54 night: awesome-typescript-examples base repaired and green. Its upgrades can build on it now.
- 🕵️ 00:02 reviewer: The Reviewer sent passport-saml #1004 back for another pass. Tough but fair.
- 🚧 00:14 gate: Blocked a change to leasot #343 that touched files outside the allowed folders. Rules are rules.
- ✅ 00:25 night: awesome-typescript-examples #19 is the first upgrade ready for review.
- 🌅 04:57 night: Last job of the night: pino-caller #195 (gave up). Lights off.

## 💥 What beat us
| Repo | How many | Why |
|---|---:|---|
| passport-saml | 3 | 3 still failed CI after Tirion's tries |
| leasot | 1 | needed files outside the allowed folders |
| client_js | 1 | the base check ended with cancelled CI jobs, no test failed, so its upgrades were skipped |
| pino-caller | 7 | 6 ended with cancelled CI jobs, no test failed; 1 still failed CI after Tirion's tries; the base check started no CI, so its upgrades were tested on their own |
| mercurius-federation | 1 | the base check ended with cancelled CI jobs, no test failed, so its upgrades were skipped |
| awesome-typescript-examples | 1 | needed files outside the allowed folders |

<details><summary>Raw errors</summary>

```text
passport-saml #993: gave up after 3 Tirion attempts — ✖ ERROR: TypeError: Cannot read properties of undefined (reading 'run')
passport-saml #995: gave up after 3 Tirion attempts — 54:63 error Expected "done" callback to be handled mocha/handle-done-callback
passport-saml #1004: gave up after 3 Tirion attempts — Error [ERR_REQUIRE_ESM]: require() of ES Module /home/runner/work/passport-saml/passport-saml/node_modules/mocha/lib/cli/parse-args.js from…
leasot #343: gave up after 3 Tirion attempts — changes files outside src, lib, tests, spec, config and .github/workflows: tools/typedoc/package.json
client_js base: gave up after 1 Tirion attempt — the last CI run only had cancelled jobs, none failed; its upgrades were skipped tonight (how many is not known: none were queued)
pino-caller base: the base check started no CI, so its upgrades were tested on their own
pino-caller #203, #200, #195: gave up after 1 Tirion attempt — the last CI run only had cancelled jobs, none failed
pino-caller #204, #198, #197: gave up after 3 Tirion attempts — the last CI run only had cancelled jobs, none failed
pino-caller #206: gave up after 3 Tirion attempts — TypeError: Key "rules": Key "@stylistic/func-call-spacing": Could not find "func-call-spacing" in plugin "@stylistic".
mercurius-federation base: gave up after 3 Tirion attempts — the last CI run only had cancelled jobs, none failed; its upgrades were skipped tonight (how many is not known: none were queued)
awesome-typescript-examples #13: gave up after 3 Tirion attempts — changes files outside src, lib, tests, spec, config and .github/workflows: jest.esm-transformer.js
```

</details>
<details><summary>Reviewer results</summary>

- Reviewer (a second Tirion session): 3 approved, 2 rejected, 0 skipped.
- passport-saml #1004: rejected
- leasot #343: approved
- passport-saml #994: approved
- passport-saml #993: rejected
- awesome-typescript-examples #13: approved

</details>
<details><summary>What we learned</summary>

- Fix hint: brace-expansion 1.1.11 → 1.1.21 in awesome-typescript-examples — no code change needed
- Fix hint: @types/node 18.19.130 → 26.6.3 in passport-saml — no code change needed
- Fix hint: js-yaml 3.14.1 → 3.15.2 in awesome-typescript-examples — no code change needed
- Fix hint: browserslist 4.21.9 → 4.28.8 in awesome-typescript-examples — no code change needed
- Fix hint: chai 4.5.0 → 6.3.0 in passport-saml — chai 6 is ESM-only, and on Node 18 the CommonJS test files compiled by ts-node can't require() it.
- Fix hint: qs 6.11.0 → 6.16.0 in awesome-typescript-examples — no code change needed
- Fix hint: express 4.18.2 → 5.2.1 in awesome-typescript-examples — no code change needed
- Fix hint: body-parser 1.20.1 → 1.20.6 in awesome-typescript-examples — no code change needed
- Fix hint: express 4.18.2 → 4.22.2 in awesome-typescript-examples — no code change needed

</details>
<details><summary>Costs and numbers per repo</summary>

- Shift 22:30 → 08:30 (9h 59m), 6 repos, 19 red Dependabot PRs.
- Upgrades: 7 of 19 ready, 12 beat us. Base repairs: 1 ready, 2 failed.
- The end time changed from 05:30 to 08:30 at 23:46.
- passport-saml: 5 red PRs; base CI healthy; 1 went green with no code change; 1 fixed by Tirion and proven; 3 gave up.
- leasot: 1 red PR; base CI healthy; 1 gave up.
- client_js: not checked this shift; base CI: gave up.
- pino-caller: 7 red PRs; base check started no CI (upgrades tested on their own); 7 gave up.
- mercurius-federation: not checked this shift; base CI: gave up.
- awesome-typescript-examples: 6 red PRs; base CI fixed (https://github.com/Aryan7098/awesome-typescript-examples/pull/2); 5 went green with no code change; 1 gave up.
- 13 code breaks handed to Tirion: 1 fixed and proven on CI + SonarQube gate · 12 gave up (see below)
- 1 base fix (1 by Tirion); 5 PRs went green from the base fix alone.
- SonarQube sent 0 fixes back; the Gatekeeper rejected 2 changes by diff policy.
- Tirion sessions: 41 · Tirion spend: $9.58 · CI minutes waited: 317 · shift length: 9h 59m

</details>

