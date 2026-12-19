import assert from 'assert';

import { resample, resampleInterleaved } from '../src/resample.js';

describe('nearest neighbor resampling', () => {
  it('selects the same column at a half-pixel tie in a full row and a tile', () => {
    const row = Uint8Array.from({ length: 30 }, (_, i) => i);
    const [full] = resample([row], 30, 1, 44, 1);
    const [right] = resample([row.subarray(15)], 15, 1, 22, 1);

    // Both positions map to source column 22.5 in the full row.
    assert.strictEqual(full[33], 23);
    assert.strictEqual(right[11], full[33]);
  });

  it('reuses the same source column when downsampling multiple rows', () => {
    const pixels = Uint8Array.from({ length: 34 * 4 }, (_, i) => i);
    const [result] = resample([pixels], 34, 4, 28, 4);

    // Column 21 maps to 25.5 in each source row.
    for (let y = 0; y < 4; ++y) {
      assert.strictEqual(result[(28 * y) + 21], (34 * y) + 26);
    }
  });

  it('rounds a half-pixel tie up for every sample in an interleaved column', () => {
    const column = Uint8Array.from({ length: 30 }, (_, i) => i);
    const result = resampleInterleaved(column, 1, 15, 1, 22, 2);

    // Row 11 maps to 7.5, so take both samples from row 8.
    assert.deepStrictEqual(result.slice(22, 24), new Uint8Array([16, 17]));
  });
});
