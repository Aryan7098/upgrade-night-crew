// Child process for the kill-mid-write test: writes the checkpoint over and
// over with a large payload until it is killed. Reports each finished write.
import { saveCheckpoint } from '../../src/state.mjs';

const payload = 'x'.repeat(2 * 1024 * 1024);

for (let version = 1; version <= Number.MAX_SAFE_INTEGER; version++) {
  await saveCheckpoint({ version, size: payload.length, payload });
  process.stdout.write(`wrote ${version}\n`);
}
