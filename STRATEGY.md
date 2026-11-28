# Strategy

## Approach

Lossless PNG size is decided by three choices, in order of impact:

1. **Colour form.** Palette (type 3) when ≤ 256 colours, grey (type 0)
   when R=G=B, grey+alpha (type 4), RGB (type 2), RGBA (type 6), and a
   transparent-key form (type 0/2 + `tRNS`) when a single colour is used
   only by fully transparent pixels. Palette order matters: by count, by
   luminance, and greedy nearest-neighbour are all tried.
2. **Filter.** Per-row choice among the five PNG filters. Fixed filter 0
   wins or nearly wins on most images; a brute-force per-row search
   (scored with a real deflate) wins on the flat/grey/rich images
   (i003, i004, i006). Candidates are compared by real compressed
   bytes (zlib level 6 screen, then level 9), never by a guess. The
   min-sum and distinct-pair-count heuristics never won anywhere and
   were dropped in round 2.
3. **DEFLATE.** The main lever. A zopfli-style optimal parse: hash-chain
   match finding (with a zlib-style best-length filter and 32-bit word
   compares), shortest-path parse with a length/distance bit-cost
   model, dynamic Huffman, 128 KiB block splits with a midpoint-split
   trial, fixed-vs-dynamic per block. A full optimal parse (match search
   at every position) is used on run-heavy data, with chain 1024 on the
   most run-heavy buffers and a second cost-refining iteration above a
   0.95 run fraction; run-poor data first tries a fast candidate-DP
   (deep chain, no early exit) and falls back to a full parse only when
   the DP loses. The custom stream is kept only when it beats zlib
   level 9 (and `Z_FILTERED` as a fallback).

## Practice-set benchmark (kit scorer, 8/8 exact)

Total **730,527** — i001 730.57, i002 723.82, i003 722.12, i004 739.78,
i005 755.25, i006 730.12, i007 711.22, i008 731.34.
Runtime ~43 s (limit 60 s); two runs byte-identical (sha256).

Round 1 was 715,674; round 2 adds **+14,853**. Per-instance bytes,
round 1 → round 2: i001 12,496 → 12,248; i002 51,852 → 50,342;
i003 100,898 → 98,918; i004 101,835 → 98,400; i005 16,552 → 16,188;
i006 171,937 → 167,658; i007 60,935 → 59,989; i008 24,897 → 24,206.

## What the measurements showed

- zlib level 9 alone: ~706k. The round-1 custom DEFLATE lifted it to
  ~716k; the round-2 encoder lifts it to ~731k.
- Real zopfli (C oracle, same filtered buffers, 5 iterations): 785,402.
  The round-2 encoder is still 5–8% behind true zopfli per instance
  (e.g. i002: oracle 45,609 vs round 2's 50,342). The remaining gap is
  mostly chain depth: a full optimal parse at chain 1024 reaches 47,952
  on i002 (vs 49,484 at chain 256), but takes 23 s for that one image —
  unaffordable in the 60 s budget. Iterations barely help the full parse
  (i002: 49,484 → 49,401 for 3 iterations); the candidate-DP converges
  after 2 iterations. So the gap is a JS time-budget limit, not a
  missing trick: matching zopfli-C quality would need ~4× the budget.
- Even zopfli-quality DEFLATE (~785k) is below the top-50 cutoff
  (~805k), so the target was out of reach for this round: it would need
  a better-than-zopfli encoder or better filters/forms on top of it,
  and every filter/form variant tried (fixed 1–4, minsum, pairs, brute,
  all palette orders) is already covered — filter 0 or brute wins on
  every instance under both zlib and the custom encoder.

## What round 2 changed (all measured with the kit scorer)

- **Match finding.** Two fixes, both large: (1) the greedy parse's
  early exit `goodLen = 32` stopped at the first 32-byte match and lost
  ~5,000 bytes on i002 — the candidate-DP now uses chain 1024 with
  `goodLen = 258` (i002: 55,441 → 50,399); (2) a zlib-style filter in
  `findMatches` skips chain entries whose byte at the current best
  length differs (they cannot beat it — the chain is distance-ordered,
  so the per-length minimum distance is preserved), plus 32-bit word
  compares for match extension: full parses run ~2.3× faster at
  identical byte counts.
- **Full optimal parse everywhere it pays.** Chain 1024 on the most
  run-heavy buffers (run fraction ≥ 0.9: i001, i005, i008), chain 256
  otherwise (i003, i004, i006), a second cost-refining iteration when
  the run fraction ≥ 0.95 (i001, i005). The initial Huffman costs come
  from a cheap greedy parse (chain 32 — measured better than chain 256
  on i004/i006 and faster). Run-poor data tries the fast candidate-DP
  first (wins on i002) and falls back to a full parse at chain 256 only
  when the DP loses (i007: 59,989 vs zlib's 60,935).
- **Block splitting.** Each 128 KiB block is tried split at its byte
  midpoint with separate Huffman trees; the split is kept when it saves
  bits (i006: −379 bytes, i003: −52, i007: −60).
- **Filter candidates trimmed.** `minsum` and `pairs` never won on any
  instance under either zlib or the custom encoder, so the candidate
  lists are now `[0]` (palette) and `[0, brute]` (colour types) — this
  also makes `brute` the top pick for i006, where it beats `pairs`
  under the custom encoder by ~1,000 bytes. A level-1 screen was
  rejected: it mis-ranks i001/i002/i005.
- **Deduplicated zlib work.** `compressImage` used to call level-9
  deflate four times per image (length, filtered length, bytes, plus
  once more inside `deflateBest`); it now deflates once and reuses the
  stream. `Z_FILTERED` is only computed when the custom encoder fails
  to beat level 9 (never on the practice set).
- **Rejected after measurement.** Palette 2-opt: with filter 0 the
  DEFLATE size is nearly invariant under palette relabelling (count vs
  nearest-neighbour differ by 2 bytes on i001); the three orders are
  already tried. Level-1 brute proxy: only 11% faster, worse bytes.
  memLevel 9: worse everywhere except i007 (−45 bytes, not worth a
  pass). Fixed-cost initial Huffman costs for the full parse: far worse
  (+4,315 bytes on i006) even after a second iteration.
