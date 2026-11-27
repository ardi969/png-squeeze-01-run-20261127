# png-squeeze — lossless PNG recompressor for screenshots

Entry for make.fun's **"Squeeze screenshots into the smallest PNG, 27 November
2026"** bounty (`png-squeeze-01-run-20261127`).

`main.ts` (Node 22, standard library only) reads eight 1280×720 RGBA
screenshots from `/input/<id>/image.png` and writes each one back as a PNG,
losslessly, in as few bytes as possible, to `/output/<id>/image.png` — all in
one run of at most 60 seconds, deterministically (two runs write byte-identical
output).

## How it works

1. **Decode** each input PNG to RGBA (own decoder: all accepted colour types
   and filters, CRC-checked).
2. **Analyse** the image: opacity, greyness, colour census (≤ 256 colours),
   and a single transparent value that a `tRNS` key can stand in for.
3. **Screen every exact representation** the format allows — palette (by
   count, by luminance, by first appearance), grey, grey+alpha, RGB, RGBA,
   plus `tRNS`-keyed grey/RGB — each with every filter strategy: fixed
   filters 0–4, minimum-sum, fewest-distinct-pairs, and a brute-force
   per-row search scored by real deflate cost. The winner is weighed by
   zlib at level 6.
4. **Compress the winner** with a from-scratch optimal-parsing DEFLATE
   encoder and keep whichever is smaller, zlib level 9 or the custom
   encoder:
   - hash-chain match finding with distance-band candidates (the Pareto
     frontier of near/short vs far/long matches), explicit row-distance
     checks (the same column of a row above — the match flooded hash
     chains hide in screenshots), and a deep chain walk for hard positions;
   - shortest-path dynamic programming over the whole stream, scored by
     Huffman bit costs, iterated (fixed costs, then dynamic costs from the
     previous pass's token frequencies); later passes reuse the first
     pass's match cache, so they cost only the re-parse;
   - per-block dynamic Huffman coding with length-limited canonical codes
     (heap-built, repaired to the 15-bit limit, completed to Kraft 1).
   - every custom stream is verified by inflating it back and comparing
     bytes; on any failure the zlib stream is used instead.
5. **Write** a minimal PNG (IHDR, PLTE, tRNS, IDAT, IEND only, correct CRCs).

## Practice-set results (kit scorer, 8 instances)

| | score (of 1,000,000) |
|---|---|
| house baseline `fixed-paeth 1.0.0` | 420,399 |
| scale compressor (kit) | 666,661 |
| **this entry** | **751,308** |

Per-instance points (×1,000): i001 794,252 · i002 744,077 · i003 725,392 ·
i004 737,119 · i005 793,387 · i006 724,541 · i007 731,634 · i008 760,066.
All 8 instances answered exactly; two runs are byte-identical. Runtime on
the practice set: ~35 s (limit 60 s).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

No dependencies, no network, no clock reads, no environment reads beyond the
two input/output directory variables above.
