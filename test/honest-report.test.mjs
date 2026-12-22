import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { computeFacts, renderHtml, renderTemplate, report } from '../src/agents/reporter.mjs';
import { renderDiscordReport } from '../src/crew.mjs';

const NIGHT = '2026-12-22';
const ledger = [
  { id: `demo#base@${NIGHT}`, status: 'healthy', night: NIGHT },
  { id: 'demo#1@abcdef0', status: 'passed', night: NIGHT },
];
const states = { 'demo#1': { name: 'demo', upstreamPr: 1, attempts: [{ attempt: 1, status: 'pushed', costUsd: 0.4 }], reviews: [{ status: 'approved', costUsd: 0.1 }] } };
const ts = (hhmm) => `${NIGHT}T${hhmm}:00.000+00:00`;
const fixerLine = { ts: ts('22:01'), agent: 'fixer', message: 'demo#1 attempt 1: handing the upgrade to Tirion' };
const demoGate = { ts: ts('22:05'), agent: 'gate', message: 'demo#1: SonarQube: skipped in demo mode' };
const base = { night: NIGHT, date: NIGHT, ledger, states, repoNames: ['demo'], learned: { fixes: [], lessons: [] } };

/** No SonarQube pass is claimed anywhere: every line naming SonarQube says it was skipped. */
function assertNoSonarClaim(text) {
  assert.ok(!/SonarQube (quality )?gate|SonarQube sent|CI \+ SonarQube|CI and the SonarQube/.test(text), text);
  for (const line of text.split('\n').filter((l) => /sonar/i.test(l))) assert.match(line, /skipped in demo mode/, line);
}

describe('reports claim only the checks that ran', () => {
  it('a demo report (markdown, HTML, Discord) says local tests and never claims a SonarQube pass', () => {
    const facts = computeFacts({ ...base, logEvents: [fixerLine, demoGate], demo: true });
    assert.equal(facts.checks.demo, true);
    const md = renderTemplate(facts);
    assert.match(md, /1 fixed and proven on local tests \(SonarQube skipped in demo mode\)/);
    assert.match(md, /SonarQube skipped in demo mode; the Gatekeeper rejected 0 changes by diff policy\./);
    assert.match(md, /Demo mode: fixes were checked by local tests/);
    assertNoSonarClaim(md);
    assertNoSonarClaim(renderHtml(md, facts));
    const discord = renderDiscordReport(facts);
    assert.match(discord, /Checked by: local tests \(demo mode\); SonarQube skipped in demo mode\./);
    assertNoSonarClaim(discord);
  });

  it('the demo is recognised from its gate log line even without the flag', () => {
    const facts = computeFacts({ ...base, logEvents: [fixerLine, demoGate] });
    assert.equal(facts.checks.demo, true);
    assertNoSonarClaim(renderTemplate(facts));
  });

  it('a real night still names CI and the SonarQube gate', () => {
    const facts = computeFacts({ ...base, logEvents: [fixerLine] });
    assert.equal(facts.checks.demo, false);
    assert.match(renderTemplate(facts), /fixed and proven on CI \+ SonarQube gate/);
    assert.match(renderTemplate(facts), /SonarQube sent 0 fixes back/);
    assert.match(renderDiscordReport(facts), /Checked by: CI and the SonarQube quality gate\./);
  });

  it('model prose that mentions SonarQube in a demo is replaced by the template', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'night-crew-honest-'));
    try {
      const out = await report({
        ...base,
        logEvents: [fixerLine, demoGate],
        demo: true,
        runsDir: dir,
        logger: () => {},
        generate: async () => ({ text: 'Good morning. 1 fix passed CI and the SonarQube quality gate.' }),
      });
      assert.equal(out.usedTemplate, true);
      const md = await fs.readFile(path.join(dir, NIGHT, 'morning-report.md'), 'utf8');
      const html = await fs.readFile(path.join(dir, NIGHT, 'morning-report.html'), 'utf8');
      assertNoSonarClaim(md);
      assertNoSonarClaim(html);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
