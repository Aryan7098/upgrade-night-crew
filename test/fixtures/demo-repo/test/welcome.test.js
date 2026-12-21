import assert from 'node:assert/strict';
import test from 'node:test';

import { welcome } from '../src/welcome.js';

test('welcomes a visitor', () => {
  assert.equal(welcome('night crew'), 'Hello, night crew!');
});
