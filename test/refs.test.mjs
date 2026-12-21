import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { noCrossRefs, upstreamRef } from '../src/refs.mjs';

describe('noCrossRefs', () => {
  it('writes an upstream PR as code', () => {
    assert.equal(upstreamRef('bencoveney/barrelsby', 727), '`bencoveney/barrelsby#727`');
  });

  it('wraps GitHub URLs and bare references outside code spans', () => {
    assert.equal(
      noCrossRefs('See https://github.com/bencoveney/barrelsby/pull/727.'),
      'See `https://github.com/bencoveney/barrelsby/pull/727`.',
    );
    assert.equal(noCrossRefs('Same as bencoveney/barrelsby#727, and #12'), 'Same as `bencoveney/barrelsby#727`, and `#12`');
    assert.equal(noCrossRefs('(#5) GH-9'), '(`#5`) `GH-9`');
  });

  it('leaves code spans and non-references alone', () => {
    const text = 'Copy of `bencoveney/barrelsby#727`; job passport-saml#994@a40e467, color #fff';
    assert.equal(noCrossRefs(text), text);
    assert.equal(noCrossRefs(undefined), '');
  });
});
