import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { qrCode } from '../src/client/qr.ts';

it('draws the same codes as the npm package qrcode', () => {
  const all = createHash('sha256');
  for (let n = 1; n <= 858; n++) {
    const text = Array.from({ length: n }, (_, i) => 'wc:@?=&abcXYZ019-'[(i * 7 + n) % 17]).join(
      '',
    );
    all.update(
      qrCode(text)
        .map((row) => row.map(Number).join(''))
        .join('\n'),
    );
  }
  // Made with qrcode 1.5.3 (bytes, level L, mask 0) from the same texts, one for every length that fits.
  expect(all.digest('hex')).toBe(
    '6b4525df3464888a144957ce3659231a53b0639579f47ae9487177a8b1d6e437',
  );
  expect(() => qrCode('x'.repeat(859))).toThrow('Too long');
});
