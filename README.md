# PNG Squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lusiana27/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lusiana27/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG compressor for the make.fun bounty
**"Squeeze screenshots into the smallest PNG, 27 November 2026"**
(`png-squeeze-01-run-20261127`, $100, top 50).

`main.ts` reads each `/input/<id>/image.png` (1280×720 RGBA) and writes a
smaller, fully lossless `/output/<id>/image.png` — every pixel's red, green,
blue and alpha decode exactly, including fully transparent pixels' colours.

## How it works

1. **Decode** the PNG (own decoder: inflate via `node:zlib`, unfilter,
   colour types 0, 2, 3, 4, 6, bit depth 8) to RGBA.
2. **Analyse** each image: opaque? grey? at most 256 colours? a single
   transparent key?
3. **Forms**: palette (colour type 3) with three orderings — by count,
   by luminance, and greedy nearest-neighbour; grey (type 0) or grey+alpha
   (type 4); RGB (type 2) or RGBA (type 6); transparent-key (type 0/2 +
   `tRNS`) when one colour is used only by fully transparent pixels.
4. **Filters**: per-row choice among None/Sub/Up/Average/Paeth via fixed
   filter 0 and a brute-force per-row search scored with a real deflate
   (level 4, 32 KiB dictionary). Candidates are screened with zlib
   level 6; the best is kept. (Round 2 dropped the min-sum and
   distinct-pair-count heuristics — they never won on any instance.)
5. **DEFLATE**: a zopfli-style optimal-parse encoder — hash-chain match
   finding with a zlib-style best-length filter and 32-bit word
   compares, shortest-path parse over length/distance candidates with a
   length/distance bit-cost model, dynamic Huffman codes (length-limited,
   Kraft-complete), 128 KiB block splits with a midpoint-split trial,
   fixed-vs-dynamic per block. A full optimal parse (match search at
   every position, with a "same" shortcut inside runs) runs on run-heavy
   data with chain 1024 on the most run-heavy buffers and a second
   cost-refining iteration above a 0.95 run fraction; run-poor data
   first tries a fast candidate-DP (deep chain 1024, no early exit) and
   falls back to a full parse only when the DP loses. The custom encoder
   is only kept when it beats zlib level 9 (with `Z_FILTERED` as a
   fallback when the custom stream does not win); the smallest of the
   three is written.
6. **Write** a strict PNG: bit depth 8, non-interlaced, only `IHDR`,
   `PLTE` (type 3 only), `tRNS`, `IDAT` (one zlib stream), `IEND`,
   correct CRCs.

Everything is deterministic: all work budgets are fixed counts (chain
lengths, iteration counts, block sizes) — the program never reads the
clock. Two runs produce byte-identical outputs.

Standard library only (`node:fs`, `node:path`, `node:zlib`). No installs,
no network. Runs with plain `node main.ts` (Node 22+, erasable-syntax
TypeScript). Total wall time about 43 seconds for the 8-instance set
(limit 60 s, 1 CPU, 512 MB).

## Practice-set result

Scored with the kit scorer on the practice set (8/8 answered, all exact):

| instance | theme | bytes | points |
| --- | --- | --- | --- |
| i001 | flat | 12,248 | 730.57 |
| i002 | rich | 50,342 | 723.82 |
| i003 | alpha | 98,918 | 722.12 |
| i004 | grey | 98,400 | 739.78 |
| i005 | flat | 16,188 | 755.25 |
| i006 | rich | 167,658 | 730.12 |
| i007 | alpha | 59,989 | 711.22 |
| i008 | grey | 24,206 | 731.34 |
| **total** | | | **730,527** |

Round 1 scored 715,674; round 2 adds +14,853 (every instance improved:
i001 −248 bytes, i002 −1,510, i003 −1,980, i004 −3,435, i005 −364,
i006 −4,279, i007 −946, i008 −691). Reference (zopfli-like) is about
770k–790k on this set, so this entry is still below the top-50 cutoff
(~805k). The remaining gap is chain depth in the match finder: real
zopfli (C oracle, same buffers) reaches 45,609 bytes on i002 vs 50,342
here, but its chain-1024 full parse takes 23 s for that one image —
unaffordable in the 60 s budget. See `STRATEGY.md` for the analysis.

## Verification

- Kit scorer (`program/scorer/score.ts`) on the practice set:
  **score 730,527, passed 1, answered 8/8**, every instance exact
  (lossless, including fully transparent pixels' colours).
- Determinism: two full runs produce byte-identical outputs
  (sha256 matches on all 8 instances).
- Runtime: ~43 s locally for the 8-instance set (limit 60 s).
- Repo size: ~100 KB (limit 1 MiB). Standard library only; runs with
  plain `node main.ts`, no flags.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Referral

Built with make.fun — referral code `j11vkafs`.
