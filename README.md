# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/testheroku000012-hub/png-squeeze-frey/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/testheroku000012-hub/png-squeeze-frey/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze a set of eight 1280x720 RGBA screenshots into the smallest lossless PNGs possible.

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100 in USDC).

## Usage

The program runs as `node main.ts` (Node 22+, no dependencies, `node:zlib` and `node:fs` only). It reads `/input/<id>/image.png` for instances `i001`–`i008` and writes `/output/<id>/image.png`, creating the output directories itself. For local practice, `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override the paths:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

One run answers the whole set in ~28 s (60 s wall budget). Deterministic: the same inputs always yield byte-identical outputs — no wall-clock reads, no randomness, no network.

## How it works

1. **Decode** the input PNG (any colour type 0/2/3/4/6, bit depth 8, non-interlaced) to raw RGBA.
2. **Analyse** the pixels and build candidate encodings: palette (type 3 + `tRNS`) when at most 256 distinct RGBA colours; grey (type 0) / grey+alpha (type 4) when R == G == B everywhere; RGB (type 2) when every alpha is 255; RGBA (type 6) always.
3. **Filter** scanlines with several strategies (per-row minimum residual, per-row minimum entropy estimate, all-None, and the fixed Sub/Up/Average/Paeth filters) and shortlist by a cheap size estimate, always keeping the all-None and all-Paeth streams.
4. **Compress** the finalists with zlib (level 6 first, level 9 for the winner) and keep the smallest.
5. **Optimal-parse DEFLATE** (zopfli-lite: hash-chain LZ77 + shortest-path parse with a Huffman cost model, package-merge length-limited Huffman, 256 KiB blocks each with its own fixed/dynamic choice) runs on the winner under a fixed work budget; the zlib result stands if it does not win.

Output uses only `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND` — one zlib stream, bit depth 8, non-interlaced. Every RGBA pixel decodes bit-identical, including the RGB of fully-transparent pixels.

## Practice results (kit practice set, official scorer)

| instance | theme | bytes | points (x1000) |
| --- | --- | --- | --- |
| i001 | flat | 12,496 | 718,370 |
| i002 | rich | 51,978 | 704,014 |
| i003 | alpha | 101,929 | 703,512 |
| i004 | grey | 109,512 | 672,751 |
| i005 | flat | 16,552 | 742,251 |
| i006 | rich | 173,843 | 707,868 |
| i007 | alpha | 60,890 | 701,871 |
| i008 | grey | 24,698 | 719,107 |
| **total** | | **554,798** | **708,718 / 1,000,000** |

Passed 8/8, lossless 8/8, deterministic across runs. House baseline fixed-paeth 1.0.0 scores 420,399 on the same set.

---

<sub>Entered on [make.fun](https://make.fun/?ref=rcae6s1a&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
