// png-squeeze — squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Usage: node main.ts
//   Answers all 8 instances of a set in one run: reads /input/<id>/image.png,
//   writes /output/<id>/image.png (creating /output/<id>/). For local practice
//   runs the directories come from MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR,
//   exactly like the kit's starter (defaults /input and /output).
//
// Strategy (all lossless, every RGBA pixel decodes bit-identical, including
// the RGB of fully-transparent pixels):
//   1. Decode the input PNG (any colour type 0/2/3/4/6, bit depth 8,
//      non-interlaced) to raw RGBA.
//   2. Analyse the pixels and build candidate encodings:
//        - palette (type 3 + tRNS) when <= 256 distinct RGBA colours
//        - grey (type 0) / grey+alpha (type 4) when R == G == B everywhere
//        - RGB (type 2) when every alpha is 255
//        - RGBA (type 6) always
//   3. For each candidate, filter scanlines with several strategies
//      (per-row minimum |residual|, per-row minimum entropy estimate,
//      all-None, and the five fixed filters) and shortlist by a cheap size
//      estimate, always keeping the all-None and all-Paeth streams.
//   4. Rank the shortlist cheaply with zlib level 6, then compress the best
//      one or two with zlib level 9 (default + filtered strategies).
//   5. Run an optimal-parse DEFLATE (zopfli-lite: hash-chain LZ77,
//      shortest-path parse, package-merge length-limited Huffman, 256 KiB
//      blocks, fixed/dynamic per block) on the winning filtered stream and
//      keep whichever is smaller.
//   6. PNG output uses only IHDR, PLTE, tRNS, IDAT, IEND — one zlib stream.
// Deterministic: no clock, no randomness, no environment-dependent variation —
// every budget is a fixed amount of work, so the same input always yields
// byte-identical output. If one instance fails, its input is copied through
// unchanged (a valid, if unscored, answer) so the other seven still count.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { inflateSync, deflateSync, constants as zc } from "node:zlib";

// Fixed work budgets for the optimal parser (deterministic: never the clock).
// A 60 s wall covers the whole set of 8, so effort is capped by counts, not time.
// MAX_CHAIN 256 + slack 64 after a 32+ match keeps rich images near their
// best bytes while the whole set stays well under the wall on 1 CPU
// (measured 28 s for the practice set on this VM; chain 512 buys ~10 more
// points for +2 s and is not worth the thinner margin).
const OPT_MAX_CHAIN = 256;
const OPT_GOOD_SLACK = 64;

// ---------------------------------------------------------------- CRC32
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG decode
interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array; // width*height*4
}

const BPP_BY_TYPE: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePNG(buf: Uint8Array): Decoded {
  if (
    buf.length < 8 ||
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    throw new Error("not a PNG file");
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (off + 12 <= buf.length) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const len = dv.getUint32(off);
    const type = String.fromCharCode(
      buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7],
    );
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = dv.getUint32(off + 8);
      height = dv.getUint32(off + 12);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (!width || !height) throw new Error("missing IHDR");
  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error("interlaced PNG not supported");
  if (!(colourType in BPP_BY_TYPE)) throw new Error(`unsupported colour type ${colourType}`);
  const bpp = BPP_BY_TYPE[colourType];
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) throw new Error("IDAT too short");
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const recon = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? recon[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v: number;
      switch (filter) {
        case 0: v = row[i]; break;
        case 1: v = row[i] + a; break;
        case 2: v = row[i] + b; break;
        case 3: v = row[i] + ((a + b) >> 1); break;
        case 4: v = row[i] + paeth(a, b, c); break;
        default: throw new Error(`bad filter ${filter}`);
      }
      recon[i] = v & 0xff;
    }
    prev.set(recon);
    const outBase = y * width * 4;
    if (colourType === 6) {
      rgba.set(recon, outBase);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[outBase + x * 4] = recon[x * 3];
        rgba[outBase + x * 4 + 1] = recon[x * 3 + 1];
        rgba[outBase + x * 4 + 2] = recon[x * 3 + 2];
        rgba[outBase + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = recon[x];
        rgba[outBase + x * 4] = g;
        rgba[outBase + x * 4 + 1] = g;
        rgba[outBase + x * 4 + 2] = g;
        rgba[outBase + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = recon[x * 2];
        rgba[outBase + x * 4] = g;
        rgba[outBase + x * 4 + 1] = g;
        rgba[outBase + x * 4 + 2] = g;
        rgba[outBase + x * 4 + 3] = recon[x * 2 + 1];
      }
    } else if (colourType === 3) {
      if (!palette) throw new Error("palette image without PLTE");
      for (let x = 0; x < width; x++) {
        const idx = recon[x];
        const a = trns && idx < trns.length ? trns[idx] : 255;
        rgba[outBase + x * 4] = palette[idx * 3];
        rgba[outBase + x * 4 + 1] = palette[idx * 3 + 1];
        rgba[outBase + x * 4 + 2] = palette[idx * 3 + 2];
        rgba[outBase + x * 4 + 3] = a;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
interface Analysis {
  unique: number;
  allGrey: boolean;
  allOpaque: boolean;
  hasAlpha: boolean; // any alpha != 255
  paletteFreq: Map<number, number>; // rgba key -> count
}

function analyse(rgba: Uint8Array): Analysis {
  const freq = new Map<number, number>();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    freq.set(key, (freq.get(key) ?? 0) + 1);
  }
  return {
    unique: freq.size,
    allGrey,
    allOpaque,
    hasAlpha: !allOpaque,
    paletteFreq: freq,
  };
}

// ---------------------------------------------------------------- filtering
function filterRow(
  row: Uint8Array, prev: Uint8Array, bpp: number, ftype: number,
): Uint8Array {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let pred: number;
    switch (ftype) {
      case 0: pred = 0; break;
      case 1: pred = a; break;
      case 2: pred = b; break;
      case 3: pred = (a + b) >> 1; break;
      default: pred = paeth(a, b, c); break;
    }
    out[i] = (row[i] - pred) & 0xff;
  }
  return out;
}

// Sum of |signed byte| — classic filter heuristic.
function sumAbs(buf: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Cheap entropy estimate of a filtered buffer (bits, via byte histogram).
function entropyBits(buf: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < buf.length; i++) hist[buf[i]]++;
  let bits = 0;
  const n = buf.length;
  for (let i = 0; i < 256; i++) {
    if (hist[i] > 0) {
      const p = hist[i] / n;
      bits -= hist[i] * Math.log2(p);
    }
  }
  return bits / 8; // approx bytes
}

// Build filtered scanline data for one colour-type plane.
// strategy: 'minAbs' | 'minEntropy' | 'none' | 'sub' | 'up' | 'paeth'
function buildFiltered(
  plane: Uint8Array, width: number, height: number, bpp: number,
  strategy: string,
): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const prev = new Uint8Array(stride);
  let o = 0;
  const cands = new Array<Uint8Array>(5);
  for (let y = 0; y < height; y++) {
    const row = plane.subarray(y * stride, (y + 1) * stride);
    let ftype = 0;
    if (strategy === "none") {
      ftype = 0;
    } else if (strategy === "sub") {
      ftype = 1;
    } else if (strategy === "up") {
      ftype = 2;
    } else if (strategy === "paeth") {
      ftype = 4;
    } else if (strategy === "avg") {
      ftype = 3;
    } else {
      // evaluate all 5 filters, pick by heuristic
      let best = Infinity;
      for (let f = 0; f < 5; f++) {
        cands[f] = filterRow(row, prev, bpp, f);
        const score = strategy === "minEntropy"
          ? entropyBits(cands[f])
          : sumAbs(cands[f]);
        if (score < best) {
          best = score;
          ftype = f;
        }
      }
    }
    const filtered = ftype === 0 && strategy !== "minAbs" && strategy !== "minEntropy"
      ? filterRow(row, prev, bpp, 0)
      : (cands[ftype] ?? filterRow(row, prev, bpp, ftype));
    out[o++] = ftype;
    out.set(filtered, o);
    o += stride;
    prev.set(row);
  }
  return out;
}

// ---------------------------------------------------------------- plane builders
interface Candidate {
  colourType: number;
  bitDepth: 8;
  palette: Uint8Array | null; // RGB triples
  trns: Uint8Array | null;
  plane: Uint8Array; // packed pixels per colour type
  bpp: number;
  label: string;
}

function buildCandidates(
  dec: Decoded, an: Analysis,
): Candidate[] {
  const { width, height, rgba } = dec;
  const n = width * height;
  const out: Candidate[] = [];

  // RGBA plane (always valid)
  out.push({
    colourType: 6, bitDepth: 8, palette: null, trns: null,
    plane: rgba, bpp: 4, label: "rgba",
  });

  if (an.allOpaque) {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgb[j] = rgba[i];
      rgb[j + 1] = rgba[i + 1];
      rgb[j + 2] = rgba[i + 2];
    }
    out.push({
      colourType: 2, bitDepth: 8, palette: null, trns: null,
      plane: rgb, bpp: 3, label: "rgb",
    });
  }

  if (an.allGrey) {
    if (an.allOpaque) {
      const grey = new Uint8Array(n);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j++) grey[j] = rgba[i];
      out.push({
        colourType: 0, bitDepth: 8, palette: null, trns: null,
        plane: grey, bpp: 1, label: "grey",
      });
    } else {
      const ga = new Uint8Array(n * 2);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j += 2) {
        ga[j] = rgba[i];
        ga[j + 1] = rgba[i + 3];
      }
      out.push({
        colourType: 4, bitDepth: 8, palette: null, trns: null,
        plane: ga, bpp: 2, label: "grey+alpha",
      });
    }
  }

  if (an.unique <= 256) {
    // Two palette orderings: frequency-descending and first-seen.
    const entries = [...an.paletteFreq.entries()];
    const byFreq = [...entries].sort((a, b) => b[1] - a[1]);
    const orders: [string, [number, number][]][] = [
      ["palette-freq", byFreq],
      ["palette-first", entries],
    ];
    for (const [label, order] of orders) {
      const index = new Map<number, number>();
      const pal = new Uint8Array(order.length * 3);
      const trnsFull = new Uint8Array(order.length);
      let hasTrns = false;
      order.forEach(([key], idx) => {
        index.set(key, idx);
        pal[idx * 3] = (key >>> 24) & 0xff;
        pal[idx * 3 + 1] = (key >>> 16) & 0xff;
        pal[idx * 3 + 2] = (key >>> 8) & 0xff;
        const a = key & 0xff;
        trnsFull[idx] = a;
        if (a !== 255) hasTrns = true;
      });
      const plane = new Uint8Array(n);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
        const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
        plane[j] = index.get(key)!;
      }
      // tRNS may be truncated at the last non-opaque entry.
      let trns: Uint8Array | null = null;
      if (hasTrns) {
        let last = trnsFull.length - 1;
        while (last > 0 && trnsFull[last] === 255) last--;
        trns = trnsFull.subarray(0, last + 1);
      }
      out.push({
        colourType: 3, bitDepth: 8, palette: pal, trns,
        plane, bpp: 1, label,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- PNG encode
function encodePNG(
  cand: Candidate, width: number, height: number, idat: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = cand.colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
  ];
  if (cand.palette) parts.push(chunk("PLTE", cand.palette));
  if (cand.trns) parts.push(chunk("tRNS", cand.trns));
  parts.push(chunk("IDAT", idat));
  parts.push(chunk("IEND", new Uint8Array(0)));
  return concat(parts);
}

// ----------------------------------------------------------------
// Optimal-parse DEFLATE (zopfli-lite): hash-chain LZ77 + shortest-path
// parse with a Huffman cost model, iterated once with dynamic Huffman
// costs, emitted in 256 KiB blocks each with its own fixed/dynamic
// Huffman choice. Falls back to zlib when it loses or fails.
// All effort is capped by fixed counts (chain length, block size, passes),
// never by the clock, so the output is deterministic.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len: number): [number, number, number] {
  // Length 258 has two encodings: code 284 + 5 extra bits, or code 285
  // with no extra bits. Code 285 is 5 bits cheaper: always use it.
  if (len === 258) return [285, 0, 0];
  for (let i = 0; i < 29; i++) {
    const max = LEN_BASE[i] + (LEN_EXTRA[i] ? (1 << LEN_EXTRA[i]) - 1 : 0);
    if (len <= max) return [257 + i, LEN_EXTRA[i], len - LEN_BASE[i]];
  }
  return [285, 0, 0];
}
function distCodeOf(d: number): [number, number, number] {
  for (let i = 0; i < 30; i++) {
    const max = DIST_BASE[i] + (DIST_EXTRA[i] ? (1 << DIST_EXTRA[i]) - 1 : 0);
    if (d <= max) return [i, DIST_EXTRA[i], d - DIST_BASE[i]];
  }
  return [29, 13, d - 24577];
}
function fixedLitLen(sym: number): number {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}

function adler32(buf: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < buf.length; i++) {
    a += buf[i];
    b += a;
    if ((i & 0x1fff) === 0x1fff) {
      a %= MOD;
      b %= MOD;
    }
  }
  a %= MOD;
  b %= MOD;
  return ((b << 16) | a) >>> 0;
}

class BitWriter {
  bytes: number[] = [];
  bitBuf = 0;
  bitCnt = 0;
  writeBits(value: number, count: number): void {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Huffman codes are emitted MSB-first.
  writeCode(code: number, len: number): void {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  alignByte(): void {
    if (this.bitCnt > 0) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  toBytes(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

function huffmanLengths(freq: Int32Array | number[], maxBits = 15): Uint8Array | null {
  const n = freq.length;
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return null;
  if (syms.length === 1) {
    const out = new Uint8Array(n);
    out[syms[0]] = 1;
    return out;
  }
  // Package-merge: optimal length-limited Huffman code lengths.
  // Each round pairs the current list into packages (summed weights),
  // merges them with the original weights, and keeps the 2n-2 smallest.
  // After maxBits-1 rounds, a symbol's code length is how many times it
  // occurs in the final list (counting through packages).
  interface Item { w: number; syms: number[]; packaged: boolean }
  const originals: Item[] = syms
    .map((s) => ({ w: freq[s], syms: [s], packaged: false }))
    .sort((a, b) => a.w - b.w || a.syms[0] - b.syms[0]);
  const keep = 2 * syms.length - 2;
  const cmp = (a: Item, b: Item): number =>
    a.w - b.w || (a.packaged ? 0 : 1) - (b.packaged ? 0 : 1);
  let list: Item[] = originals;
  for (let round = 0; round < maxBits - 1; round++) {
    const packaged: Item[] = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packaged.push({
        w: list[i].w + list[i + 1].w,
        syms: [...list[i].syms, ...list[i + 1].syms],
        packaged: true,
      });
    }
    const merged: Item[] = [...packaged];
    if (list.length % 2 === 1) merged.push(list[list.length - 1]);
    for (const o of originals) merged.push(o);
    merged.sort(cmp);
    list = merged.slice(0, keep);
  }
  const lengths = new Uint8Array(n);
  for (const item of list) {
    for (const s of item.syms) lengths[s]++;
  }
  // Verify: every used symbol has a length, max <= maxBits, Kraft == 1.
  let kraft = 0;
  for (const s of syms) {
    if (lengths[s] === 0 || lengths[s] > maxBits) return null;
    kraft += 1 / (1 << lengths[s]);
  }
  if (Math.abs(kraft - 1) > 1e-9) return null;
  return lengths;
}

function symbolFrequencies(syms: Sym[]): { lit: Int32Array; dist: Int32Array } {
  const lit = new Int32Array(288);
  const dist = new Int32Array(30);
  for (const s of syms) {
    if (s.lit !== undefined) lit[s.lit]++;
    else {
      lit[lenCodeOf(s.len!)[0]]++;
      dist[distCodeOf(s.dist!)[0]]++;
    }
  }
  lit[256]++; // end of block
  return { lit, dist };
}

function canonicalCodes(lengths: Uint8Array): Uint16Array {
  const maxBits = Math.max(...lengths);
  const blCount = new Array<number>(maxBits + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Array<number>(maxBits + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l) codes[i] = nextCode[l]++;
  }
  return codes;
}

// Fixed Huffman codes (RFC 1951).
const FIXED_LIT_LEN = new Uint8Array(288);
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = fixedLitLen(i);
const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

interface Sym { lit?: number; len?: number; dist?: number }

function computeMatches(
  data: Uint8Array,
): { matchLen: Uint16Array; matchDist: Uint16Array } {
  const n = data.length;
  const matchLen = new Uint16Array(n);
  const matchDist = new Uint16Array(n);
  const HASH_SIZE = 1 << 15;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // Long chain like zlib level 9: in smooth gradient data the best match
  // (previous row, distance ~stride) sits deep in its hash chain. Once a
  // good match is found the chain budget shrinks (zlib-style), and a match
  // of 64+ is good enough to stop searching (zlib's "nice length").
  // The chain cap is a fixed count, never a clock: the same input always
  // takes the same path.
  const MAX_CHAIN = OPT_MAX_CHAIN;
  const NICE_LEN = 64;
  for (let pos = 0; pos + 3 <= n; pos++) {
    const h = (((data[pos] << 16) ^ (data[pos + 1] << 8) ^ data[pos + 2]) * 0x9e3779b1) >>> 17 & 0x7fff;
    let cand = head[h];
    prev[pos] = cand;
    head[h] = pos;
    if (cand < 0) continue;
    const maxLen = Math.min(258, n - pos);
    let bestLen = 2;
    let bestDist = 0;
    let steps = 0;
    let chainLimit = MAX_CHAIN;
    const limit = Math.max(0, pos - 32768);
    while (cand >= limit && steps < chainLimit) {
      steps++;
      const dist = pos - cand;
      // Quick reject: can this candidate beat bestLen?
      if (bestLen < maxLen && data[cand + bestLen] !== data[pos + bestLen]) {
        cand = prev[cand];
        continue;
      }
      let len = 0;
      while (len < maxLen && data[cand + len] === data[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= maxLen || len >= NICE_LEN) break;
        if (len >= 32) chainLimit = Math.min(chainLimit, steps + OPT_GOOD_SLACK);
      }
      cand = prev[cand];
    }
    if (bestLen >= 3) {
      matchLen[pos] = bestLen;
      matchDist[pos] = bestDist;
    }
  }
  return { matchLen, matchDist };
}

const SPARSE_LENS = [3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 24, 32, 48, 64, 96, 128, 192, 258];

function parseBlock(
  data: Uint8Array, start: number, end: number,
  matchLen: Uint16Array, matchDist: Uint16Array,
  litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array,
): Sym[] {
  const m = end - start;
  const cost = new Float64Array(m + 1).fill(Infinity);
  const choice = new Int16Array(m + 1);
  const choiceDist = new Int32Array(m + 1);
  cost[0] = 0;
  for (let i = 0; i < m; i++) {
    const c = cost[i];
    if (!isFinite(c)) continue;
    const pos = start + i;
    const lc = c + litCost[data[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choice[i + 1] = 0;
    }
    const L = matchLen[pos];
    if (L >= 3) {
      const dc = distCost[matchDist[pos]];
      const maxL = Math.min(L, end - pos);
      for (const s of SPARSE_LENS) {
        if (s > maxL) break;
        const mc = c + lenCost[s] + dc;
        if (mc < cost[i + s]) {
          cost[i + s] = mc;
          choice[i + s] = s;
          choiceDist[i + s] = matchDist[pos];
        }
      }
      if (maxL > 3 && !SPARSE_LENS.includes(maxL)) {
        const mc = c + lenCost[maxL] + dc;
        if (mc < cost[i + maxL]) {
          cost[i + maxL] = mc;
          choice[i + maxL] = maxL;
          choiceDist[i + maxL] = matchDist[pos];
        }
      }
    }
  }
  const syms: Sym[] = [];
  let i = m;
  while (i > 0) {
    const ch = choice[i];
    if (ch === 0) {
      syms.push({ lit: data[start + i - 1] });
      i -= 1;
    } else {
      syms.push({ len: ch, dist: choiceDist[i] });
      i -= ch;
    }
  }
  syms.reverse();
  return syms;
}

function costTables(
  litLen: Uint8Array, distLen: Uint8Array,
): { litCost: Float64Array; lenCost: Float64Array; distCost: Float64Array } {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i];
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const [sym, extra] = lenCodeOf(len);
    lenCost[len] = litLen[sym] + extra;
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const [sym, extra] = distCodeOf(d);
    distCost[d] = distLen[sym] + extra;
  }
  return { litCost, lenCost, distCost };
}

function emitFixedBlock(bw: BitWriter, syms: Sym[], isFinal: boolean): void {
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(1, 2); // BTYPE = 01 fixed
  for (const s of syms) {
    if (s.lit !== undefined) {
      bw.writeCode(FIXED_LIT_CODE[s.lit], FIXED_LIT_LEN[s.lit]);
    } else {
      const [lsym, lextra, lval] = lenCodeOf(s.len!);
      bw.writeCode(FIXED_LIT_CODE[lsym], FIXED_LIT_LEN[lsym]);
      if (lextra) bw.writeBits(lval, lextra);
      const [dsym, dextra, dval] = distCodeOf(s.dist!);
      bw.writeCode(FIXED_DIST_CODE[dsym], FIXED_DIST_LEN[dsym]);
      if (dextra) bw.writeBits(dval, dextra);
    }
  }
  bw.writeCode(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
}

function emitDynamicBlock(
  bw: BitWriter, syms: Sym[], isFinal: boolean,
  litLen: Uint8Array, distLen: Uint8Array,
): boolean {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  // Trim trailing zero-length codes (keep at least 257 lit, 1 dist).
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // Build the code-length sequence + RLE.
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const rle: [number, number, number][] = []; // [symbol, extraBits, extraValue]
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push([18, 7, take - 11]);
        left -= take;
      }
      if (left >= 3) {
        rle.push([17, 3, left - 3]);
        left = 0;
      }
      while (left > 0) {
        rle.push([0, 0, 0]);
        left--;
      }
    } else {
      rle.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push([16, 2, take - 3]);
        left -= take;
      }
      while (left > 0) {
        rle.push([v, 0, 0]);
        left--;
      }
    }
    i += run;
  }
  // Huffman over the 19 code-length symbols.
  const clFreq = new Int32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  if (!clLen) return false;
  // Need at least one non-zero code-length code; a single-symbol code is
  // invalid in DEFLATE, so require >= 2 distinct symbols.
  let distinct = 0;
  for (let k = 0; k < 19; k++) if (clLen[k] > 0) distinct++;
  if (distinct < 2) return false;
  const clCode = canonicalCodes(clLen);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;

  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2); // BTYPE = 10 dynamic
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLen[order[k]], 3);
  for (const [s, eb, ev] of rle) {
    bw.writeCode(clCode[s], clLen[s]);
    if (eb) bw.writeBits(ev, eb);
  }
  for (const s of syms) {
    if (s.lit !== undefined) {
      bw.writeCode(litCode[s.lit], litLen[s.lit]);
    } else {
      const [lsym, lextra, lval] = lenCodeOf(s.len!);
      bw.writeCode(litCode[lsym], litLen[lsym]);
      if (lextra) bw.writeBits(lval, lextra);
      const [dsym, dextra, dval] = distCodeOf(s.dist!);
      bw.writeCode(distCode[dsym], distLen[dsym]);
      if (dextra) bw.writeBits(dval, dextra);
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
  return true;
}

function fixedBlockBitSize(syms: Sym[]): number {
  let bits = 3; // header
  for (const s of syms) {
    if (s.lit !== undefined) {
      bits += FIXED_LIT_LEN[s.lit];
    } else {
      const [lsym, lextra] = lenCodeOf(s.len!);
      bits += FIXED_LIT_LEN[lsym] + lextra;
      const [, dextra] = distCodeOf(s.dist!);
      bits += 5 + dextra;
    }
  }
  bits += FIXED_LIT_LEN[256];
  return bits;
}

function dynamicBlockBitSize(syms: Sym[], litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 3 + 5 + 5 + 4; // header + HLIT/HDIST/HCLEN (approx, +3*HCLEN below)
  // Approximate: header code lengths + RLE symbols + data.
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  bits += 3 * 19; // upper bound for code-length code table
  bits += (hlit + hdist) * 4; // upper bound for RLE of lengths
  for (const s of syms) {
    if (s.lit !== undefined) {
      bits += litLen[s.lit];
    } else {
      const [lsym, lextra] = lenCodeOf(s.len!);
      bits += litLen[lsym] + lextra;
      const [dsym, dextra] = distCodeOf(s.dist!);
      bits += distLen[dsym] + dextra;
    }
  }
  bits += litLen[256];
  return bits;
}

// Compress one filtered stream with the optimal parser.
// Returns raw DEFLATE bytes, or null on failure.
function deflateOptimal(data: Uint8Array): Uint8Array | null {
  try {
    const { matchLen, matchDist } = computeMatches(data);
    const BLOCK = 262144;
    const bw = new BitWriter();
    const nBlocks = Math.ceil(data.length / BLOCK);
    for (let b = 0; b < nBlocks; b++) {
      const start = b * BLOCK;
      const end = Math.min(data.length, start + BLOCK);
      const isFinal = b === nBlocks - 1;
      // Pass 1: parse with fixed Huffman costs.
      let ct = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
      let syms = parseBlock(data, start, end, matchLen, matchDist, ct.litCost, ct.lenCost, ct.distCost);
      // Dynamic Huffman built from THIS parse's own frequencies, so every
      // symbol the parse uses has a code. (Building it from a different
      // parse's frequencies silently drops symbols: the corruption bug.)
      let litLen: Uint8Array | null = null;
      let distLen: Uint8Array | null = null;
      const tryDynamic = (s: Sym[]): { lit: Uint8Array; dist: Uint8Array } | null => {
        const fr = symbolFrequencies(s);
        // A table with a single used symbol is an incomplete Huffman code
        // (Kraft sum 1/2): some strict decoders reject it. Pad it with a
        // dummy symbol of frequency 1 so the code is complete (Kraft == 1)
        // at negligible cost; the dummy is never emitted in the data.
        const pad = (f: Int32Array): void => {
          let used = 0;
          let firstUnused = -1;
          for (let i = 0; i < f.length; i++) {
            if (f[i] > 0) used++;
            else if (firstUnused < 0) firstUnused = i;
          }
          if (used === 1 && firstUnused >= 0) f[firstUnused] = 1;
        };
        pad(fr.lit);
        pad(fr.dist);
        const hl = huffmanLengths(fr.lit, 15);
        const hd = huffmanLengths(fr.dist, 15);
        if (!hl || !hd) return null;
        return { lit: hl, dist: hd };
      };
      const dyn1 = tryDynamic(syms);
      if (dyn1) {
        litLen = dyn1.lit;
        distLen = dyn1.dist;
        // Pass 2: re-parse with the dynamic costs, rebuild the table from
        // the NEW parse, keep whichever (parse, table) pair is smaller.
        const ct2 = costTables(dyn1.lit, dyn1.dist);
        const syms2 = parseBlock(data, start, end, matchLen, matchDist, ct2.litCost, ct2.lenCost, ct2.distCost);
        const dyn2 = tryDynamic(syms2);
        if (dyn2 && dynamicBlockBitSize(syms2, dyn2.lit, dyn2.dist) < dynamicBlockBitSize(syms, dyn1.lit, dyn1.dist)) {
          syms = syms2;
          litLen = dyn2.lit;
          distLen = dyn2.dist;
        }
      }
      if (litLen && distLen && dynamicBlockBitSize(syms, litLen, distLen) < fixedBlockBitSize(syms)) {
        const ok = emitDynamicBlock(bw, syms, isFinal, litLen, distLen);
        if (!ok) emitFixedBlock(bw, syms, isFinal);
      } else {
        emitFixedBlock(bw, syms, isFinal);
      }
    }
    bw.alignByte();
    return bw.toBytes();
  } catch {
    return null;
  }
}

function zlibWrap(rawDeflate: Uint8Array, original: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(rawDeflate, 2);
  const dv = new DataView(out.buffer);
  dv.setUint32(2 + rawDeflate.length, adler32(original));
  return out;
}

// ---------------------------------------------------------------- main
// Compress one screenshot (already decoded) to the smallest lossless PNG
// we can find within fixed work budgets. Returns the PNG bytes.
function squeezeOne(dec: Decoded, inBytes: number): { png: Uint8Array; desc: string; an: Analysis } {
  const an = analyse(dec.rgba);
  const cands = buildCandidates(dec, an);

  const strategies = ["minAbs", "minEntropy", "none", "sub", "up", "avg", "paeth"];
  interface Scored {
    cand: Candidate;
    strategy: string;
    filtered: Uint8Array;
    estimate: number; // cheap size estimate (bytes)
  }
  const scored: Scored[] = [];
  for (const cand of cands) {
    for (const strategy of strategies) {
      const filtered = buildFiltered(
        cand.plane, dec.width, dec.height, cand.bpp, strategy,
      );
      // Cheap estimate: entropy of the filtered stream + a fixed overhead
      // factor. It only shortlists; real sizes are measured with zlib.
      const est = entropyBits(filtered) * 1.04 + 64;
      scored.push({ cand, strategy, filtered, estimate: est });
    }
  }
  // Shortlist: the 3 most promising by estimate, the best stream of every
  // colour type, and always the all-None and all-Paeth streams of every
  // candidate. (The estimate alone can bury a stream that zlib loves: on
  // transparent captures all-None beats every filtered stream by ~25%.)
  scored.sort((a, b) => a.estimate - b.estimate);
  const finalists: Scored[] = [];
  const seenStream = new Set<string>();
  const seenType = new Set<string>();
  const addFinalist = (s: Scored): void => {
    const k = s.cand.label + "/" + s.strategy;
    if (!seenStream.has(k)) {
      seenStream.add(k);
      finalists.push(s);
    }
  };
  for (const s of scored.slice(0, 3)) addFinalist(s);
  for (const s of scored) {
    if (!seenType.has(s.cand.label)) {
      seenType.add(s.cand.label);
      addFinalist(s);
    }
  }
  for (const s of scored) {
    if (s.strategy === "none" || s.strategy === "paeth") addFinalist(s);
  }

  // Phase 1: rank the shortlist cheaply with zlib level 6.
  const ranked = finalists.map((f) => ({
    f,
    l6: deflateSync(Buffer.from(f.filtered), {
      level: 6, strategy: zc.Z_DEFAULT_STRATEGY, memLevel: 9,
    } as never).length,
  }));
  ranked.sort((a, b) => a.l6 - b.l6);
  // Phase 2: zlib level 9 on the best stream, plus any stream within 1% of
  // it at level 6 (level 6 can mis-rank close streams by a hair), and the
  // filtered strategy on the best of those.
  const bestL6 = ranked[0].l6;
  const stage2 = ranked.filter((r) => r.l6 <= bestL6 * 1.01).slice(0, 3);
  let best: Uint8Array | null = null;
  let bestDesc = "";
  let bestFiltered: Uint8Array | null = null;
  let bestCand: Candidate | null = null;
  for (const { f } of stage2) {
    const idat = new Uint8Array(
      deflateSync(Buffer.from(f.filtered), {
        level: 9, strategy: zc.Z_DEFAULT_STRATEGY, memLevel: 9,
      } as never),
    );
    const png = encodePNG(f.cand, dec.width, dec.height, idat);
    if (!best || png.length < best.length) {
      best = png;
      bestDesc = `${f.cand.label}/${f.strategy}/z0`;
      bestFiltered = f.filtered;
      bestCand = f.cand;
    }
  }
  if (bestFiltered && bestCand) {
    const idat = new Uint8Array(
      deflateSync(Buffer.from(bestFiltered), {
        level: 9, strategy: zc.Z_FILTERED, memLevel: 9,
      } as never),
    );
    const png = encodePNG(bestCand, dec.width, dec.height, idat);
    if (!best || png.length < best.length) {
      best = png;
      bestDesc = bestDesc.replace(/\/z0$/, "/z1");
    }
  }
  if (!best) throw new Error("no candidate produced output");

  // Optimal-parse DEFLATE on the winning filtered stream: usually a few
  // percent smaller than zlib level 9. On failure the zlib result stands,
  // so this path is pure upside.
  if (bestFiltered && bestCand) {
    const raw = deflateOptimal(bestFiltered);
    if (raw) {
      const idat = zlibWrap(raw, bestFiltered);
      const png = encodePNG(bestCand, dec.width, dec.height, idat);
      if (png.length < best.length) {
        best = png;
        bestDesc += "+optdeflate";
      }
    }
  }
  // One stderr line per instance: input size, output size, ratio, winner.
  // (stdout stays clean in case the grader reads it.)
  console.error(
    `png-squeeze: ${inBytes}B -> ${best.length}B ` +
    `(${(100 * best.length / inBytes).toFixed(1)}%) ` +
    `[${bestDesc}] unique=${an.unique} grey=${an.allGrey} ` +
    `opaque=${an.allOpaque} ${dec.width}x${dec.height}`,
  );
  return { png: best, desc: bestDesc, an };
}

function main(): void {
  // Same layout as the kit's starter: directories from the environment,
  // defaulting to /input and /output.
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const ids = readdirSync(inputDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const id of ids) {
    const inPath = join(inputDir, id, "image.png");
    const outDir = join(outputDir, id);
    const outPath = join(outDir, "image.png");
    mkdirSync(outDir, { recursive: true });
    try {
      const inBuf = new Uint8Array(readFileSync(inPath));
      const dec = decodePNG(inBuf);
      if (dec.width !== 1280 || dec.height !== 720) {
        throw new Error(`unexpected size ${dec.width}x${dec.height}`);
      }
      const { png } = squeezeOne(dec, inBuf.length);
      writeFileSync(outPath, png);
    } catch (err) {
      // Never let one bad instance kill the other seven: copy the stored
      // input through unchanged. It is a valid PNG of the right image, so
      // the instance stays answered (0 points) instead of unanswered.
      console.error(`png-squeeze: ${id} failed (${err}), copying input through`);
      try {
        writeFileSync(outPath, readFileSync(inPath));
      } catch (err2) {
        console.error(`png-squeeze: ${id} fallback copy failed (${err2}), leaving no answer`);
      }
    }
  }
}

main();
