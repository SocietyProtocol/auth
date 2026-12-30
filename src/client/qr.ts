/**
 * A QR code for a pairing link, as rows of dark and light. Only what that needs: text as bytes, the
 * lowest error correction, versions 1 to 20 (858 bytes), and always mask 0, which every reader accepts.
 */
export function qrCode(text: string): boolean[][] {
  const data = new TextEncoder().encode(text);
  const version =
    CHECK_BYTES.findIndex((_, i) => data.length + (i < 9 ? 2 : 3) <= dataBytes(i + 1)) + 1;
  if (!version) throw new Error('Too long for a QR code');
  return draw(version, addChecks(version, pack(version, data)));
}

// By version: check bytes per block, and number of blocks.
const CHECK_BYTES = [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28];
const BLOCKS = [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8];

/** All bytes that fit in a version, data and checks together. */
function totalBytes(version: number): number {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const marks = Math.floor(version / 7) + 2;
    bits -= (25 * marks - 10) * marks - 55;
    if (version >= 7) bits -= 36;
  }
  return bits >> 3;
}
const dataBytes = (version: number) =>
  totalBytes(version) - CHECK_BYTES[version - 1]! * BLOCKS[version - 1]!;

function pack(version: number, data: Uint8Array): number[] {
  const bits: number[] = [];
  const add = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  add(0b0100, 4); // bytes
  add(data.length, version < 10 ? 8 : 16);
  data.forEach((b) => add(b, 8));
  add(0, 4);
  const bytes = Array.from({ length: Math.ceil(bits.length / 8) }, (_, i) =>
    parseInt(
      bits
        .slice(i * 8, i * 8 + 8)
        .join('')
        .padEnd(8, '0'),
      2,
    ),
  );
  for (let pad = 0xec; bytes.length < dataBytes(version); pad ^= 0xec ^ 0x11) bytes.push(pad);
  return bytes.slice(0, dataBytes(version)); // the end mark may be cut when the code is full
}

/** Multiplication in the field of 256 that QR codes use. */
function times(a: number, b: number): number {
  let product = 0;
  for (let i = 7; i >= 0; i--)
    product = (product << 1) ^ ((product >> 7) * 0x11d) ^ (((b >> i) & 1) * a);
  return product;
}

/** Reed-Solomon check bytes for one block. */
function checksOf(block: number[], count: number): number[] {
  const divisor = Array<number>(count - 1)
    .fill(0)
    .concat(1);
  for (let i = 0, root = 1; i < count; i++, root = times(root, 2))
    for (let j = 0; j < count; j++) divisor[j] = times(divisor[j]!, root) ^ (divisor[j + 1] ?? 0);
  const rest = Array<number>(count).fill(0);
  for (const byte of block) {
    const factor = byte ^ rest.shift()!;
    rest.push(0);
    divisor.forEach((d, i) => (rest[i]! ^= times(d, factor)));
  }
  return rest;
}

/** Splits into blocks, adds the check bytes, and mixes the blocks. */
function addChecks(version: number, data: number[]): number[] {
  const [count, blocks] = [CHECK_BYTES[version - 1]!, BLOCKS[version - 1]!];
  const short = Math.floor(data.length / blocks);
  const firstLong = blocks - (data.length % blocks);
  let at = 0;
  const parts = Array.from({ length: blocks }, (_, i) =>
    data.slice(at, (at += short + (i >= firstLong ? 1 : 0))),
  );
  const checks = parts.map((p) => checksOf(p, count));
  const mixed: number[] = [];
  for (let i = 0; i <= short; i++) for (const p of parts) if (i < p.length) mixed.push(p[i]!);
  for (let i = 0; i < count; i++) for (const c of checks) mixed.push(c[i]!);
  return mixed;
}

function draw(version: number, bytes: number[]): boolean[][] {
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => Array<boolean | undefined>(size).fill(undefined));
  const set = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && y >= 0 && x < size && y < size) grid[y]![x] = dark;
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // The small squares. Not where the big corner squares are.
  const marks = version === 1 ? 0 : Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (marks * 2 - 2)) * 2;
  const places = Array.from({ length: marks }, (_, i) =>
    i ? size - 7 - (marks - 1 - i) * step : 6,
  );
  for (const x of places)
    for (const y of places) {
      const last = size - 7;
      if ((x === 6 && y === 6) || (x === 6 && y === last) || (x === last && y === 6)) continue;
      for (let dx = -2; dx <= 2; dx++)
        for (let dy = -2; dy <= 2; dy++)
          set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  for (const [x, y] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const)
    for (let dx = -4; dx <= 4; dx++)
      for (let dy = -4; dy <= 4; dy++) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        set(x + dx, y + dy, ring !== 2 && ring !== 4);
      }

  const format = 0b111011111000100; // lowest error correction with mask 0
  const bit = (value: number, i: number) => ((value >> i) & 1) === 1;
  for (let i = 0; i < 15; i++) {
    const dark = bit(format, i);
    set(8, i < 6 ? i : i < 8 ? i + 1 : size - 15 + i, dark);
    set(i < 8 ? size - 1 - i : i < 9 ? 7 : 14 - i, 8, dark);
  }
  set(8, size - 8, true);
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >> 11) * 0x1f25);
    for (let i = 0; i < 18; i++) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, bit((version << 12) | rest, i));
      set(b, a, bit((version << 12) | rest, i));
    }
  }

  // The data runs up and down in columns two wide, from the right.
  let i = 0;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let n = 0; n < size; n++) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - n : n;
      for (const x of [right, right - 1])
        if (grid[y]![x] === undefined) {
          const dark = bit(bytes[i >> 3] ?? 0, 7 - (i & 7));
          i++;
          set(x, y, dark !== ((x + y) % 2 === 0));
        }
    }
  }
  return grid as boolean[][];
}
