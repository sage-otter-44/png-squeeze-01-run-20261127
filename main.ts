// png-squeeze-01: lossless PNG recompressor for 1280x720 RGBA screenshots.
// One program answers 8 instances in one run: it decodes each stored PNG,
// picks the smallest exact representation (palette / grey / RGB / grey+alpha /
// RGBA, with tRNS keys where they apply), chooses each row's PNG filter by
// brute-force compression cost, and writes the filtered data with a
// zopfli-style optimal-parsing deflate (hash-chain longest matches, two
// candidates per position, dynamic-programming parse, two cost iterations,
// length-limited Huffman codes). A zlib level-9 stream of the same filtered
// data is kept as a fallback and the smaller stream wins. Fully deterministic:
// fixed work amounts only, no clock, no randomness, no environment reads.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
// Decode a PNG (bit depth 8, colour types 0/2/3/4/6) to RGBA.
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!header || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('bad inflate length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    } else throw new Error('bad filter type ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
// Filtered rows of `samples` by `choice`: a fixed filter (0-4), 'minsum',
// 'pairs' or 'brute' (each row's filter picked by compressing that row with
// zlib level 4 after the preceding 32 KiB as dictionary).
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (!raw) raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) { const row = new Uint8Array(stride + 1); row[0] = t; trial.push(row); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- Forms
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
// Two-phase screen: first every form with its non-brute filter choices
// (zlib level 6), then brute force only for forms within 10% of the best —
// brute force gains at most a few percent, so a form further behind cannot win.
function screen(rgba, width, height) {
  let best = null;
  const cands = [];
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    let formBest = null;
    for (const choice of form.filters) {
      if (choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunkBytes(form);
      if (formBest === null || bytes < formBest.bytes) formBest = { form, choice, data, bytes };
    }
    cands.push(formBest);
    if (best === null || formBest.bytes < best.bytes) best = formBest;
  }
  for (const c of cands) {
    if (!c.form.filters.includes('brute')) continue;
    if (c.bytes > best.bytes * 1.1) continue;
    const size = height * (width * c.form.bpp + 1);
    const data = filtered(c.form.samples, width, height, c.form.bpp, 'brute');
    const bytes = deflateSync(data, SCREEN).length + chunkBytes(c.form);
    if (bytes < best.bytes) best = { form: c.form, choice: 'brute', data, bytes };
  }
  return best;
}

// ---------------------------------------------------------------- Deflate
// Optimal-parsing DEFLATE in the manner of zopfli: hash-chain longest
// matches (longest match plus the best match within distance 1024, which is
// often cheaper), dynamic-programming parse over log-spaced candidate
// lengths, two cost iterations (fixed Huffman costs, then the dynamic costs
// from the first parse), length-limited Huffman codes, fixed-size blocks.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(len) {
  if (len < 11) return 257 + len - 3;
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function distSym(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
const FIXED_LIT_COST = new Float64Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_COST[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_COST = new Float64Array(30).fill(5);
const CAND = [3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 160, 192, 224, 258];
const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;

class Matcher {
  constructor(n) {
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(n);
    this.n = n;
    this.cl = 0; this.cd = 0;
  }
  hash(d, i) { return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK; }
  insert(d, i) {
    const h = this.hash(d, i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  // Longest match at i; also records the best match within distance 1024 in
  // this.cl / this.cd. Returns len | (dist << 10), or 0.
  longest(d, i, limit, niceLen) {
    const n = this.n;
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) { this.cl = 0; this.cd = 0; return 0; }
    const h = this.hash(d, i);
    let cand = this.head[h];
    let bestLen = 2, bestDist = 0;
    let closeLen = 2, closeDist = 0;
    let chain = 0;
    const minPos = i > WINDOW ? i - WINDOW : 0;
    while (cand >= minPos && chain < limit) {
      chain++;
      if (d[cand + bestLen] === d[i + bestLen]) {
        let l = 0;
        const max4 = maxLen - 3;
        while (l < max4) {
          const a = d[cand + l] | (d[cand + l + 1] << 8) | (d[cand + l + 2] << 16) | (d[cand + l + 3] << 24);
          const b = d[i + l] | (d[i + l + 1] << 8) | (d[i + l + 2] << 16) | (d[i + l + 3] << 24);
          if (a !== b) break;
          l += 4;
        }
        while (l < maxLen && d[cand + l] === d[i + l]) l++;
        if (l > bestLen) {
          bestLen = l; bestDist = i - cand;
          if (l >= niceLen) break;
        }
        if (i - cand <= 1024 && l > closeLen) { closeLen = l; closeDist = i - cand; }
      }
      cand = this.prev[cand];
    }
    this.cl = closeLen >= 3 ? closeLen : 0;
    this.cd = closeDist;
    return bestLen >= 3 ? bestLen | (bestDist << 10) : 0;
  }
}

function huffLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const nodes = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) nodes.push({ f: freq[i], s: i, l: -1, r: -1 });
  if (nodes.length === 0) return len;
  if (nodes.length === 1) { len[nodes[0].s] = 1; return len; }
  const H = [];
  const hpush = (x) => { H.push(x); let i = H.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (nodes[H[p]].f <= nodes[H[i]].f) break; const t = H[p]; H[p] = H[i]; H[i] = t; i = p; } };
  const hpop = () => { const top = H[0]; const last = H.pop(); if (H.length) { H[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < H.length && nodes[H[l]].f < nodes[H[m]].f) m = l; if (r < H.length && nodes[H[r]].f < nodes[H[m]].f) m = r; if (m === i) break; const t = H[m]; H[m] = H[i]; H[i] = t; i = m; } } return top; };
  for (let i = 0; i < nodes.length; i++) hpush(i);
  while (H.length > 1) {
    const a = hpop(), b = hpop();
    nodes.push({ f: nodes[a].f + nodes[b].f, s: -1, l: a, r: b });
    hpush(nodes.length - 1);
  }
  const root = hpop();
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  const stack = [[root, 0]];
  while (stack.length) {
    const [nd, d] = stack.pop();
    if (nodes[nd].s >= 0) {
      if (d > maxBits) { len[nodes[nd].s] = maxBits; overflow++; }
      else { len[nodes[nd].s] = d; blCount[d]++; }
    } else { stack.push([nodes[nd].l, d + 1]); stack.push([nodes[nd].r, d + 1]); }
  }
  if (overflow > 0) {
    do {
      let m = maxBits - 1;
      while (blCount[m] === 0) m--;
      blCount[m]--; blCount[m + 1] += 2; blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    const syms = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
    syms.sort((a, b) => freq[b] - freq[a]);
    let k = 0;
    for (let bits = 1; bits <= maxBits; bits++) for (let j = 0; j < blCount[bits]; j++) len[syms[k++]] = bits;
  }
  return len;
}

function tryMatch(packed, i, c, costs, choice, choiceDist, lenCost, distCostArr, candList) {
  const mlen = packed & 1023, mdist = packed >>> 10;
  const base = c + distCostArr[mdist];
  for (let ci = 0; ci < candList.length; ci++) {
    const l = candList[ci];
    if (l > mlen) break;
    const nc = base + lenCost[l];
    if (nc < costs[i + l]) { costs[i + l] = nc; choice[i + l] = l; choiceDist[i + l] = mdist; }
  }
  if (mlen > 3) {
    let found = false;
    for (let ci = 0; ci < candList.length; ci++) if (candList[ci] === mlen) { found = true; break; }
    if (!found) {
      const nc = base + lenCost[mlen];
      if (nc < costs[i + mlen]) { costs[i + mlen] = nc; choice[i + mlen] = mlen; choiceDist[i + mlen] = mdist; }
    }
  }
}

function dpParse(d, start, end, litCost, distCost, getMatch, getMatch2, candList) {
  const n = end - start;
  const costs = new Float64Array(n + 1).fill(Infinity);
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  costs[0] = 0;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[lenSym(l)] + LEN_EXTRA[lenSym(l) - 257];
  const distCostArr = new Float64Array(32769);
  for (let dist = 1; dist <= 32768; dist++) distCostArr[dist] = distCost[distSym(dist)] + DIST_EXTRA[distSym(dist)];
  for (let i = 0; i < n; i++) {
    const c = costs[i];
    if (c === Infinity) continue;
    const pos = start + i;
    const lc = c + litCost[d[pos]];
    if (lc < costs[i + 1]) { costs[i + 1] = lc; choice[i + 1] = 0; }
    if (i + 2 < n) {
      const packed = getMatch(pos);
      if (packed) tryMatch(packed, i, c, costs, choice, choiceDist, lenCost, distCostArr, candList);
      const p2 = getMatch2(pos);
      if (p2 && p2 !== packed) tryMatch(p2, i, c, costs, choice, choiceDist, lenCost, distCostArr, candList);
    }
  }
  const syms = [];
  let i = n;
  while (i > 0) {
    const l = choice[i];
    if (l === 0) { syms.push(d[start + i - 1]); i -= 1; }
    else { syms.push(-((l << 16) | choiceDist[i])); i -= l; }
  }
  syms.reverse();
  return syms;
}

function parseFrequencies(syms) {
  const fl = new Uint32Array(288), fd = new Uint32Array(30);
  for (const s of syms) {
    if (s >= 0) fl[s]++;
    else { const l = (-s) >> 16, dist = (-s) & 0xffff; fl[lenSym(l)]++; fd[distSym(dist)]++; }
  }
  fl[256] = 1;
  return { fl, fd };
}

function codesFromLengths(len) {
  let maxBits = 0;
  for (const l of len) if (l > maxBits) maxBits = l;
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of len) if (l) blCount[l]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(len.length);
  for (let i = 0; i < len.length; i++) if (len[i]) codes[i] = nextCode[len[i]]++;
  return codes;
}

class BitWriter {
  constructor() { this.bytes = []; this.bitbuf = 0; this.bitcnt = 0; }
  bits(code, len) {
    this.bitbuf |= (code & ((1 << len) - 1)) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) { this.bytes.push(this.bitbuf & 0xff); this.bitbuf >>>= 8; this.bitcnt -= 8; }
  }
  huff(code, len) {
    let c = 0;
    for (let i = 0; i < len; i++) c = (c << 1) | ((code >> i) & 1);
    this.bits(c, len);
  }
  align() { if (this.bitcnt > 0) { this.bytes.push(this.bitbuf & 0xff); this.bitbuf = 0; this.bitcnt = 0; } }
}

function emitBlock(w, syms, litLen, distLen, bfinal) {
  const litCode = codesFromLengths(litLen);
  const distCode = codesFromLengths(distLen);
  let maxLit = 257, maxDist = 1;
  for (let i = 287; i >= 257; i--) if (litLen[i]) { maxLit = i + 1; break; }
  for (let i = 29; i >= 0; i--) if (distLen[i]) { maxDist = i + 1; break; }
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const all = new Uint8Array(maxLit + maxDist);
  all.set(litLen.subarray(0, maxLit));
  all.set(distLen.subarray(0, maxDist), maxLit);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push([18, take]); r -= take; }
      if (r >= 3) { seq.push([17, r]); r = 0; }
      while (r > 0) { seq.push([0, 1]); r--; }
    } else {
      seq.push([v, 1]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push([16, take]); r -= take; }
      while (r > 0) { seq.push([v, 1]); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = huffLengths(clFreq, 7);
  const clCode = codesFromLengths(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;
  w.bits(bfinal, 1);
  w.bits(2, 2);
  w.bits(maxLit - 257, 5);
  w.bits(maxDist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[order[k]], 3);
  for (const [s, rep] of seq) {
    w.huff(clCode[s], clLen[s]);
    if (s === 16) w.bits(rep - 3, 2);
    else if (s === 17) w.bits(rep - 3, 3);
    else if (s === 18) w.bits(rep - 11, 7);
  }
  for (const s of syms) {
    if (s >= 0) w.huff(litCode[s], litLen[s]);
    else {
      const l = (-s) >> 16, dist = (-s) & 0xffff;
      const ls = lenSym(l);
      w.huff(litCode[ls], litLen[ls]);
      const le = LEN_EXTRA[ls - 257];
      if (le) w.bits(l - LEN_BASE[ls - 257], le);
      const ds = distSym(dist);
      w.huff(distCode[ds], distLen[ds]);
      const de = DIST_EXTRA[ds];
      if (de) w.bits(dist - DIST_BASE[ds], de);
    }
  }
  w.huff(litCode[256], litLen[256]);
}

// Two-pass optimal deflate of `data`; returns a zlib stream.
// Effort is tiered by data size (fixed work, never the clock): small
// filtered images get the deepest search, large ones a cheaper one, so the
// whole 8-instance set stays inside the wall budget. Blocks are aligned to
// whole filtered rows, so each block's Huffman tree adapts to one band of
// the screenshot instead of straddling a row boundary.
function zopfDeflate(data, rowBytes) {
  const n = data.length;
  const tier = n <= 1300000 ? 0 : n <= 3000000 ? 1 : 2;
  const blockSize = tier === 0 ? 131072 : 262144;
  const rowsPerBlock = Math.max(1, Math.floor(blockSize / rowBytes));
  const block = rowsPerBlock * rowBytes;
  const chainLimit = tier === 0 ? 256 : 128;
  const niceLen = tier === 0 ? 258 : tier === 1 ? 258 : 128;
  const candList = CAND;
  const m = new Matcher(n);
  const cacheLen = new Uint16Array(n);
  const cacheDist = new Uint16Array(n);
  const cacheLen2 = new Uint16Array(n);
  const cacheDist2 = new Uint16Array(n);
  const w = new BitWriter();
  w.bits(0x78, 8); w.bits(0x9c, 8);
  for (let start = 0; start < n; start += block) {
    const end = Math.min(n, start + block);
    const bfinal = end === n ? 1 : 0;
    for (let i = start; i < end; i++) {
      const packed = m.longest(data, i, chainLimit, niceLen);
      cacheLen[i] = packed & 1023;
      cacheDist[i] = packed >>> 10;
      cacheLen2[i] = m.cl; cacheDist2[i] = m.cd;
      m.insert(data, i);
    }
    const getMatch = (pos) => { const l = cacheLen[pos]; return l >= 3 ? l | (cacheDist[pos] << 10) : 0; };
    const getMatch2 = (pos) => { const l = cacheLen2[pos]; return l >= 3 ? l | (cacheDist2[pos] << 10) : 0; };
    const syms1 = dpParse(data, start, end, FIXED_LIT_COST, FIXED_DIST_COST, getMatch, getMatch2, candList);
    const { fl, fd } = parseFrequencies(syms1);
    const litLen1 = huffLengths(fl, 15), distLen1 = huffLengths(fd, 15);
    const lc = new Float64Array(288), dc = new Float64Array(30);
    for (let i = 0; i < 288; i++) lc[i] = litLen1[i] || 1e9;
    for (let i = 0; i < 30; i++) dc[i] = distLen1[i] || 1e9;
    const syms2 = dpParse(data, start, end, lc, dc, getMatch, getMatch2, candList);
    const f2 = parseFrequencies(syms2);
    const litLen2 = huffLengths(f2.fl, 15), distLen2 = huffLengths(f2.fd, 15);
    emitBlock(w, syms2, litLen2, distLen2, bfinal);
  }
  w.align();
  const ad = adler32(data);
  const out = new Uint8Array(w.bytes.length + 4);
  out.set(w.bytes);
  out[w.bytes.length] = (ad >>> 24) & 0xff;
  out[w.bytes.length + 1] = (ad >>> 16) & 0xff;
  out[w.bytes.length + 2] = (ad >>> 8) & 0xff;
  out[w.bytes.length + 3] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------- Main
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  let st;
  try { st = statSync(join(INPUT_DIR, id, 'image.png')); } catch { continue; }
  if (!st.isFile()) continue;
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  const rowBytes = image.width * best.form.bpp + 1;
  const mine = zopfDeflate(best.data, rowBytes);
  const zlib9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const stream = mine.length <= zlib9.length ? mine : new Uint8Array(zlib9.buffer, zlib9.byteOffset, zlib9.length);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), pngOfForm(image.width, image.height, best.form, stream));
}
