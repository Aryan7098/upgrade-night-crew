// Reporter: writes the morning report. A stub for now; the real one (an Omega
// agent step on the github-copilot provider) comes with its own prompt.

import { log } from '../log.mjs';

/** Called once at SHIFT_END with the night's ledger entries. */
export async function report({ night, ledger = [], logger = log } = {}) {
  const counts = {};
  for (const entry of ledger) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  const summary = Object.entries(counts).map(([status, n]) => `${n} ${status}`).join(', ') || 'nothing';
  logger('reporter', `night ${night}: ${summary} (morning report not built yet)`);
  return { night, counts };
}
