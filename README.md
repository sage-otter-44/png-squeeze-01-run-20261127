[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sage-otter-44/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/sage-otter-44/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01 — lossless PNG recompressor

One program, `main.ts` (Node 22, built-ins only, no dependencies), answers all
8 instances of a set in one run: it reads `/input/<id>/image.png`
(1280x720 RGBA), and writes a lossless, much smaller PNG to
`/output/<id>/image.png`.

## Approach

1. **Decode** the stored PNG (any filter, colour types 0/2/3/4/6) to RGBA.
2. **Pick the smallest exact representation** per image:
   palette (colour type 3, transparent entries first, ordered by count or by
   luminance) when the image holds at most 256 colours; grey (type 0) or
   grey+alpha (type 4) when every pixel is grey; RGB (type 2) or RGBA
   (type 6) otherwise; a single fully-transparent value shared by all
   non-opaque pixels is keyed with a short tRNS chunk instead of an alpha
   channel.
3. **Choose each row's PNG filter** by brute force: every row is tried under
   all five filters and kept under the one that compresses smallest with
   zlib level 4 after the preceding 32 KiB as dictionary (with the
   minimum-sum and distinct-pairs heuristics as candidates). The screen is
   two-phase: all forms are first weighed with their non-brute choices at
   zlib level 6, then brute force runs only for forms within 10% of the
   best, since brute force gains at most a few percent.
4. **Compress the filtered data with a zopfli-style optimal-parsing
   deflate**, written from scratch in this file: hash-chain longest-match
   search (longest match plus the best match within distance 1024, which is
   often cheaper), a dynamic-programming parse over log-spaced candidate
   match lengths, two cost iterations (fixed Huffman costs, then the dynamic
   costs from the first parse), and length-limited Huffman codes, in
   fixed-size blocks aligned to whole filtered rows. Effort is tiered by
   data size (deepest search for small filtered images, cheaper for large
   ones) with fixed work amounts, never the clock, so the whole set stays
   inside the 60-second wall and both executions write identical bytes.
5. A **zlib level-9 stream** of the same filtered data is computed as a
   fallback and the smaller stream wins.

## Practice-set verification (kit scorer)

| instance | theme | bytes | points (of 1000) |
|----------|-------|-------|------------------|
| i001 | flat | 12,382 | 724 |
| i002 | rich | 50,541 | 721 |
| i003 | alpha | 99,330 | 720 |
| i004 | grey | 98,949 | 736 |
| i005 | flat | 16,500 | 744 |
| i006 | rich | 171,244 | 717 |
| i007 | alpha | 60,506 | 706 |
| i008 | grey | 24,336 | 728 |

Total score **724,590** of 1,000,000 on the practice set (house baseline
fixed-paeth scores 420,399 on the same set). All 8 instances answered in
the required format (passed = 1). Whole-set run time about 32 seconds;
two consecutive runs produce byte-identical outputs.
