// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Strategy: for each screenshot, try every exact representation the PNG format
// allows (palette / grey / grey+alpha / RGB / RGBA, plus a tRNS key when the
// image has a single transparent value), choose each row's filter by several
// strategies including a brute-force per-row search scored by real deflate
// cost, then compress the winning filtered stream with a from-scratch
// optimal-parsing DEFLATE encoder (hash-chain matching + shortest-path
// dynamic programming + per-block dynamic Huffman), falling back to Node's
// zlib level 9 whenever it is smaller. Everything is deterministic: no clock,
// no randomness, no environment reads; the same input always yields the same
// bytes.
//
// Runs as: node /bot/main.ts   (Node 22, stdlib only)
//   input:  $MAKEFUN_INPUT_DIR/<id>/image.png  (default /input)
//   output: $MAKEFUN_OUTPUT_DIR/<id>/image.png (default /output)

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG container: CRC-32, chunk assembly, decode, filters.
// ---------------------------------------------------------------------------

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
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

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const parts = [PNG_SIG, chunkBytes('IHDR', ihdr)];
  if (plte) parts.push(chunkBytes('PLTE', plte));
  if (trns) parts.push(chunkBytes('tRNS', trns));
  parts.push(chunkBytes('IDAT', idat));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Filter one row (cur, stride samples, bpp bytes per pixel) by `type` into out.
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

// Decode any PNG the contest accepts into RGBA (also handles the stored
// type-6 input). Throws on unreadable input.
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`bad CRC on ${type}`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header) throw new Error('two IHDR');
      header = { width: 0, height: 0, depth: data[8], colourType: data[9] };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header.width = dv.getUint32(0);
      header.height = dv.getUint32(4);
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!(header.colourType in CHANNELS)) throw new Error('bad colour type');
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('non-empty IEND');
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!header || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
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
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: opacity, greyness, colour census, transparent key.
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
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
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { word, count, r: b[0], g: b[1], b: b[2], a: b[3] };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey sample or RGB triple) the image may
// key by tRNS instead of carrying an alpha channel: every non-opaque pixel
// is that exact value at alpha 0, and no opaque pixel shares the value.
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Forms: the exact representations a screenshot can take.
// ---------------------------------------------------------------------------

function paletteForm(rgba, colours, order, firstSeen) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'scan') return (firstSeen.get(x.word) ?? 0) - (firstSeen.get(y.word) ?? 0);
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    // First-appearance order, for the scan-order palette trial.
    const firstSeen = new Map();
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
    for (let i = 0; i < u32.length; i++) {
      if (!firstSeen.has(u32[i])) firstSeen.set(u32[i], i);
    }
    for (const order of ['count', 'luminance', 'scan']) {
      const f = paletteForm(rgba, colours, order, firstSeen);
      // Brute force is only worth its cost on the luminance order (and the
      // channels form below); count/scan are screened unfiltered + minsum.
      f.filters = order === 'luminance' ? [0, 'minsum', 'brute'] : [0, 'minsum'];
      forms.push(f);
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// Filter strategies.
// ---------------------------------------------------------------------------

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Fewest-distinct-byte-pairs cost, with a caller-owned stamp table.
function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter every row of `samples` by `choice` into a fresh raw buffer.
// choice: a fixed type 0..4, 'minsum', 'pairs', or 'brute' (each row's five
// filters weighed by a real level-4 deflate of the row after the 32 KiB
// written before it).
function filterSamples(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      for (let t = 0; t < 5; t++) {
        filterRowInto(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = before.length === 0
          ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
          : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    } else {
      for (let t = 0; t < 5; t++) {
        filterRowInto(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = choice === 'minsum' ? signedSum(trial[t].subarray(1)) : pairsCost(trial[t].subarray(1), seen, ++stamp);
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// DEFLATE, from scratch: optimal parsing + dynamic Huffman.
//
// A shortest-path (dynamic programming) parse over the whole input, scored
// by the bit cost of each literal/match under a Huffman cost model, followed
// by per-block dynamic Huffman coding. Two passes: the first scored with
// fixed-Huffman costs, the second with dynamic costs taken from the first
// pass's token frequencies. The stream is always verified by inflating it
// back and comparing bytes; on any failure the caller keeps zlib's output.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length code (257..285) and extra bits for a match length 3..258.
const LEN_CODE = new Uint16Array(259);
const LEN_CODE_EXTRA = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const span = 1 << LEN_EXTRA[c];
  for (let k = 0; k < span; k++) {
    const len = LEN_BASE[c] + k;
    if (len <= 258) {
      LEN_CODE[len] = 257 + c;
      LEN_CODE_EXTRA[len] = LEN_EXTRA[c];
    }
  }
}
// The longest length of each length code (257..285): the only lengths a
// match relaxation needs to try, the match cost being flat inside a code.
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// Distance code (0..29) and extra bits for a distance 1..32768.
const DIST_CODE = new Uint8Array(32769);
const DIST_CODE_EXTRA = new Uint8Array(32769);
for (let c = 0; c < 30; c++) {
  const span = 1 << DIST_EXTRA[c];
  for (let k = 0; k < span; k++) {
    const d = DIST_BASE[c] + k;
    if (d <= 32768) {
      DIST_CODE[d] = c;
      DIST_CODE_EXTRA[d] = DIST_EXTRA[c];
    }
  }
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Bit writer: bits accumulate least-significant-bit first, as DEFLATE wants.
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.at = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  ensure(n) {
    if (this.at + n > this.buf.length) {
      const grown = new Uint8Array(Math.max(this.buf.length * 2, this.at + n + 65536));
      grown.set(this.buf.subarray(0, this.at));
      this.buf = grown;
    }
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.ensure(1);
      this.buf[this.at++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // A Huffman code: its bits go most-significant first.
  code(value, count) {
    for (let i = count - 1; i >= 0; i--) this.bits((value >>> i) & 1, 1);
  }
  finish() {
    if (this.nbits > 0) {
      this.ensure(1);
      this.buf[this.at++] = this.acc & 0xff;
      this.acc = 0;
      this.nbits = 0;
    }
    return this.buf.subarray(0, this.at);
  }
}

// Huffman code lengths from frequencies, limited to maxBits. Heap-built tree,
// then a repair that shortens any over-long code while keeping the Kraft sum
// at most 1 (shorten the longest code to maxBits, lengthen the deepest
// under-limit code by one bit to pay for it).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Binary heap of tree nodes, smallest frequency first (ties: earlier first).
  const heapFreq = [];
  const heapNode = [];
  const swap = (i, j) => {
    let t = heapFreq[i];
    heapFreq[i] = heapFreq[j];
    heapFreq[j] = t;
    t = heapNode[i];
    heapNode[i] = heapNode[j];
    heapNode[j] = t;
  };
  const push = (f, node) => {
    heapFreq.push(f);
    heapNode.push(node);
    let i = heapFreq.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapFreq[p] <= heapFreq[i]) break;
      swap(i, p);
      i = p;
    }
  };
  const pop = () => {
    const f = heapFreq[0];
    const node = heapNode[0];
    const lf = heapFreq.pop();
    const ln = heapNode.pop();
    if (heapFreq.length > 0) {
      heapFreq[0] = lf;
      heapNode[0] = ln;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heapFreq.length && heapFreq[l] < heapFreq[m]) m = l;
        if (r < heapFreq.length && heapFreq[r] < heapFreq[m]) m = r;
        if (m === i) break;
        swap(i, m);
        i = m;
      }
    }
    return [f, node];
  };
  // Node ids: 0..n-1 are leaves (symbols); n.. are internal nodes.
  const parent = new Int32Array(2 * n).fill(-1);
  let nextNode = n;
  for (const s of used) push(freq[s], s);
  while (heapFreq.length > 1) {
    const [f1, a] = pop();
    const [f2, b] = pop();
    parent[a] = nextNode;
    parent[b] = nextNode;
    push(f1 + f2, nextNode);
    nextNode++;
  }
  const root = heapNode[0];
  for (const s of used) {
    let d = 0;
    let node = s;
    while (node !== root) {
      node = parent[node];
      d++;
    }
    lengths[s] = d;
  }
  // Repair over-long codes.
  for (;;) {
    let over = -1;
    let overLen = maxBits;
    for (const s of used) {
      if (lengths[s] > overLen) {
        over = s;
        overLen = lengths[s];
      }
    }
    if (over === -1) break;
    let under = -1;
    let underLen = -1;
    for (const s of used) {
      if (s !== over && lengths[s] < maxBits && lengths[s] > underLen) {
        under = s;
        underLen = lengths[s];
      }
    }
    if (under === -1) {
      // Every other code is already at maxBits: shortening alone keeps
      // Kraft at most 1 (n codes of maxBits, n <= 2^maxBits here).
      lengths[over] = maxBits;
      break;
    }
    lengths[over] = maxBits;
    lengths[under] = underLen + 1;
  }
  // Complete the code (Kraft exactly 1) when there are at least two symbols:
  // the decoder's code-length table must be complete, and completing only
  // shortens codes. Shortening the longest code always fits the deficit,
  // which is a multiple of that code's Kraft share.
  if (used.length >= 2) {
    const kraftUnits = () => {
      let u = 0;
      for (const s of used) u += 1 << (maxBits - lengths[s]);
      return u;
    };
    const full = 1 << maxBits;
    while (kraftUnits() < full) {
      let longest = -1;
      let longestLen = 0;
      for (const s of used) {
        if (lengths[s] > longestLen) {
          longest = s;
          longestLen = lengths[s];
        }
      }
      if (longestLen <= 1) break;
      lengths[longest] = longestLen - 1;
    }
  }
  return lengths;
}

// Canonical Huffman codes from lengths: returns {codes, lengths}.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const count = new Uint32Array(maxLen + 1);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) count[lengths[s]]++;
  const nextCode = new Uint32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + count[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let s = 0; s < n; s++) {
    const len = lengths[s];
    if (len > 0) codes[s] = nextCode[len]++;
  }
  return { codes, lengths };
}

function fixedLitCosts() {
  const c = new Float64Array(288);
  for (let s = 0; s < 288; s++) c[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return c;
}

// One optimal-parse pass over `data` with the given per-symbol bit costs.
// litCost: cost of each literal/length symbol (0..287); distCost: per distance
// code (0..29). Returns tokens as parallel arrays plus frequencies.
// A per-position cache of the match candidates a search found: for each
// position, up to four (length, distance) pairs. The search itself never
// consults the cost model (it only chases long matches), so a later parse
// with different costs can reuse the same candidates and skip searching.
function dpParse(data, litCost, distCost, opts = {}) {
  const MAX_CHAIN = opts.maxChain ?? 128;
  const NICE_LEN = opts.niceLen ?? 32;
  const n = data.length;
  const cache = opts.cache ?? null;
  let cacheLen = null;
  let cacheDist = null;
  let cacheCount = null;
  if (opts.buildCache) {
    cacheLen = new Uint16Array(n * 8);
    cacheDist = new Uint16Array(n * 8);
    cacheCount = new Uint8Array(n);
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const inLen = new Uint16Array(n + 1); // step length arriving at j (0 = literal)
  const inDist = new Uint16Array(n + 1);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  let inserted = 0;
  const hashAt = (p) => {
    const h = (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
    return (Math.imul(h, 2654435761) >>> 17) & 32767;
  };
  for (let i = 0; i < n; i++) {
    // Insert every position before i into the hash chains.
    while (inserted < i) {
      const p = inserted++;
      if (p + 2 < n) {
        const h = hashAt(p);
        prev[p] = head[h];
        head[h] = p;
      }
    }
    const base = cost[i];
    if (base === Infinity) continue;
    // Literal step.
    const litC = base + litCost[data[i]];
    if (litC < cost[i + 1]) {
      cost[i + 1] = litC;
      inLen[i + 1] = 0;
    }
    // Matches, if at least 3 bytes remain.
    if (i + 3 <= n) {
      let cands = null;
      if (cache !== null) {
        // Reuse the cached candidates for this position.
        cands = [];
        const cnt = cache.count[i];
        for (let q = 0; q < cnt; q++) {
          cands.push([cache.len[i * 8 + q], cache.dist[i * 8 + q]]);
        }
      } else {
      const h = hashAt(i);
      // Best match overall and per distance band: the Pareto frontier the
      // parse can choose from. Bands split the distance range finely, so a
      // short near match is not lost behind a long far one.
      const BANDS = [16, 64, 256, 1024, 4096, 16384];
      const bandLen = [0, 0, 0, 0, 0, 0, 0];
      const bandDist = [0, 0, 0, 0, 0, 0, 0];
      let bestLen = 0;
      let bestDist = 0;
      // Consider one candidate start: the longest match there, but only a
      // full compare when it can beat the best length so far. Returns true
      // when the search can stop (a 258 match was found).
      const consider = (cand) => {
        const dist = i - cand;
        let len = 0;
        const maxLen = Math.min(258, n - i);
        if (bestLen < maxLen) {
          let a = cand;
          let b = i;
          const limit = i + maxLen;
          if (bestLen > 0 && data[cand + bestLen] !== data[i + bestLen]) {
            // Cannot beat bestLen; skip the full compare.
          } else {
            // Compare 4 bytes at a time (DataView reads are unaligned-safe).
            while (b + 4 <= limit && dv.getUint32(a) === dv.getUint32(b)) {
              a += 4;
              b += 4;
            }
            while (b < limit && data[a] === data[b]) {
              a++;
              b++;
            }
            len = b - i;
          }
        }
        if (len > 0) {
          if (len > bestLen) {
            bestLen = len;
            bestDist = dist;
            if (len >= NICE_LEN) chain = Math.max(4, chain >> 2);
            if (len >= 258) return true;
          }
          let band = 0;
          while (band < BANDS.length && dist > BANDS[band]) band++;
          if (len > bandLen[band] || (len === bandLen[band] && dist < bandDist[band])) {
            bandLen[band] = len;
            bandDist[band] = dist;
          }
        }
        return false;
      };
      let cand = head[h];
      let depth = 0;
      let chain = MAX_CHAIN;
      while (cand >= 0 && depth < chain) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (consider(cand)) break;
        cand = prev[cand];
        depth++;
      }
      // Row-distance checks: in row-structured data the same column of a
      // row above is the match the flooded hash chains hide. Cheap to test
      // directly (the triple must match first), and only while no 258 match
      // is held.
      const rowStride = opts.rowStride ?? 0;
      if (rowStride > 0 && bestLen < 258) {
        const rows = opts.rowChecks ?? 32;
        for (let k = 1; k <= rows; k++) {
          const d = k * rowStride;
          if (d > i || d > 32768) break;
          const c = i - d;
          if (data[c] !== data[i] || data[c + 1] !== data[i + 1] || data[c + 2] !== data[i + 2]) continue;
          if (consider(c)) break;
        }
      }
      // Deep extension: where neither the chains nor the rows above found
      // much, walk the chains further; most positions never reach this.
      if (bestLen < (opts.deepBelow ?? 8) && cand >= 0) {
        chain = opts.deepChain ?? 512;
        while (cand >= 0 && depth < chain) {
          const dist = i - cand;
          if (dist > 32768) break;
          if (consider(cand)) break;
          cand = prev[cand];
          depth++;
        }
      }
      // Relax matches at the length-code boundaries (the match cost is flat
      // inside a length code) plus the longest length, for the best match
      // overall and the best of each distance band.
      cands = [[bestLen, bestDist]];
      for (let b = 0; b < bandLen.length; b++) if (bandLen[b] >= 3) cands.push([bandLen[b], bandDist[b]]);
      if (cacheLen !== null) {
        const at = i * 8;
        let cnt = 0;
        for (let q = 0; q < cands.length && cnt < 8; q++) {
          if (cands[q][0] >= 3 && cands[q][1] > 0) {
            cacheLen[at + cnt] = cands[q][0];
            cacheDist[at + cnt] = cands[q][1];
            cnt++;
          }
        }
        cacheCount[i] = cnt;
      }
      } // end of search branch
      for (let k = 0; k < cands.length; k++) {
        const L = cands[k][0];
        const D = cands[k][1];
        if (L < 3 || D === 0) continue;
        const dc = distCost[DIST_CODE[D]] + DIST_CODE_EXTRA[D];
        for (let m = 0; m < LEN_BOUNDS.length; m++) {
          const len = LEN_BOUNDS[m];
          if (len > L) break;
          const c = base + litCost[LEN_CODE[len]] + LEN_CODE_EXTRA[len] + dc;
          if (c < cost[i + len]) {
            cost[i + len] = c;
            inLen[i + len] = len;
            inDist[i + len] = D;
          }
        }
        if (LEN_CODE[L] !== LEN_CODE[LEN_BOUNDS[LEN_BOUNDS.length - 1]]) {
          const c = base + litCost[LEN_CODE[L]] + LEN_CODE_EXTRA[L] + dc;
          if (c < cost[i + L]) {
            cost[i + L] = c;
            inLen[i + L] = L;
            inDist[i + L] = D;
          }
        }
      }
    }
  }
  // Backtrack into tokens (reversed, then flipped).
  const lens = [];
  const syms = [];
  let j = n;
  while (j > 0) {
    const len = inLen[j];
    if (len === 0) {
      lens.push(0);
      syms.push(data[j - 1]);
      j -= 1;
    } else {
      lens.push(len);
      syms.push(inDist[j]);
      j -= len;
    }
  }
  lens.reverse();
  syms.reverse();
  const out = { lens, syms };
  if (cacheLen !== null) out.cache = { len: cacheLen, dist: cacheDist, count: cacheCount };
  return out;
}

function frequenciesOf(lens, syms) {
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(30);
  for (let t = 0; t < lens.length; t++) {
    if (lens[t] === 0) freqLit[syms[t]]++;
    else {
      freqLit[LEN_CODE[lens[t]]]++;
      freqDist[DIST_CODE[syms[t]]]++;
    }
  }
  freqLit[256]++; // end of block
  return { freqLit, freqDist };
}

// Encode one token list as a dynamic-Huffman deflate block sequence.
// Returns the raw deflate bytes (no zlib wrapper), or null on any anomaly.
function encodeDynamicBlocks(lens, syms, dataLength, blockBytes = 131072) {
  // Split tokens into blocks of at most blockBytes input bytes.
  const blocks = [];
  let start = 0;
  let bytes = 0;
  for (let t = 0; t < lens.length; t++) {
    bytes += lens[t] === 0 ? 1 : lens[t];
    if (bytes >= blockBytes || t === lens.length - 1) {
      blocks.push([start, t + 1]);
      start = t + 1;
      bytes = 0;
    }
  }
  if (blocks.length === 0) blocks.push([0, 0]);
  const out = new BitWriter(dataLength + 4096);
  const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  for (let bi = 0; bi < blocks.length; bi++) {
    const [from, to] = blocks[bi];
    const last = bi === blocks.length - 1;
    const freqLit = new Uint32Array(288);
    const freqDist = new Uint32Array(30);
    for (let t = from; t < to; t++) {
      if (lens[t] === 0) freqLit[syms[t]]++;
      else {
        freqLit[LEN_CODE[lens[t]]]++;
        freqDist[DIST_CODE[syms[t]]]++;
      }
    }
    freqLit[256]++;
    // Ensure at least two literal symbols (a single-symbol code is invalid).
    let litUsed = 0;
    for (let s = 0; s < 288; s++) if (freqLit[s] > 0) litUsed++;
    if (litUsed < 2) freqLit[0] === 0 ? (freqLit[0] = 1) : (freqLit[1] = 1);
    const litLengths = huffmanLengths(freqLit, 15);
    // Distance alphabet: at least one code; if no match, emit a fixed block.
    let distUsed = 0;
    let maxDistSym = 0;
    for (let s = 0; s < 30; s++) {
      if (freqDist[s] > 0) {
        distUsed++;
        maxDistSym = s;
      }
    }
    if (distUsed === 0) {
      // Fixed-Huffman block for an all-literal run.
      out.bits(last ? 1 : 0, 1);
      out.bits(1, 2);
      const fixed = fixedLitCosts();
      for (let t = from; t < to; t++) {
        if (lens[t] === 0) {
          const s = syms[t];
          out.code(s < 144 ? 0x30 + s : 0x190 + (s - 144), s < 144 ? 8 : 9);
        } else {
          const code = LEN_CODE[lens[t]];
          out.code(code < 280 ? code - 256 : 0xc0 + (code - 280), code < 280 ? 7 : 8);
          const e = LEN_CODE_EXTRA[lens[t]];
          if (e > 0) out.bits(lens[t] - LEN_BASE[code - 257], e);
          const dc = DIST_CODE[syms[t]];
          out.code(dc, 5);
          const de = DIST_CODE_EXTRA[syms[t]];
          if (de > 0) out.bits(syms[t] - DIST_BASE[dc], de);
        }
      }
      out.code(0, 7); // end of block (256)
      continue;
    }
    const distLengths = huffmanLengths(freqDist, 15);
    let maxLitSym = 256;
    for (let s = 287; s > 256; s--) {
      if (freqLit[s] > 0) {
        maxLitSym = s;
        break;
      }
    }
    const hlit = maxLitSym + 1;
    const hdist = maxDistSym + 1;
    const litCodes = canonicalCodes(litLengths);
    const distCodes = canonicalCodes(distLengths);
    // Code-length code over the lit+dist lengths.
    const seq = new Uint8Array(hlit + hdist);
    for (let s = 0; s < hlit; s++) seq[s] = litLengths[s];
    for (let s = 0; s < hdist; s++) seq[hlit + s] = distLengths[s];
    // RLE the sequence into (symbol, extra) pairs.
    const rleSyms = [];
    const rleExtra = [];
    let rleExtraBits = [];
    for (let i = 0; i < seq.length; ) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      if (v === 0) {
        let left = run;
        while (left >= 11) {
          const take = Math.min(left, 138);
          rleSyms.push(18);
          rleExtra.push(take - 11);
          rleExtraBits.push(7);
          left -= take;
        }
        if (left >= 3) {
          rleSyms.push(17);
          rleExtra.push(left - 3);
          rleExtraBits.push(3);
          left = 0;
        }
        while (left > 0) {
          rleSyms.push(0);
          rleExtra.push(0);
          rleExtraBits.push(0);
          left--;
        }
      } else {
        rleSyms.push(v);
        rleExtra.push(0);
        rleExtraBits.push(0);
        let left = run - 1;
        while (left >= 3) {
          const take = Math.min(left, 6);
          rleSyms.push(16);
          rleExtra.push(take - 3);
          rleExtraBits.push(2);
          left -= take;
        }
        while (left > 0) {
          rleSyms.push(v);
          rleExtra.push(0);
          rleExtraBits.push(0);
          left--;
        }
      }
      i += run;
    }
    const freqClen = new Uint32Array(19);
    for (const s of rleSyms) freqClen[s]++;
    const clenLengths = huffmanLengths(freqClen, 7);
    const clenCodes = canonicalCodes(clenLengths);
    let hclen = 19;
    while (hclen > 4 && clenLengths[CLEN_ORDER[hclen - 1]] === 0) hclen--;
    // Header.
    out.bits(last ? 1 : 0, 1);
    out.bits(2, 2); // dynamic
    out.bits(hlit - 257, 5);
    out.bits(hdist - 1, 5);
    out.bits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) out.bits(clenLengths[CLEN_ORDER[k]], 3);
    for (let k = 0; k < rleSyms.length; k++) {
      const s = rleSyms[k];
      out.code(clenCodes.codes[s], clenLengths[s]);
      if (rleExtraBits[k] > 0) out.bits(rleExtra[k], rleExtraBits[k]);
    }
    // Tokens.
    for (let t = from; t < to; t++) {
      if (lens[t] === 0) {
        const s = syms[t];
        out.code(litCodes.codes[s], litLengths[s]);
      } else {
        const code = LEN_CODE[lens[t]];
        out.code(litCodes.codes[code], litLengths[code]);
        const e = LEN_CODE_EXTRA[lens[t]];
        if (e > 0) out.bits(lens[t] - LEN_BASE[code - 257], e);
        const dc = DIST_CODE[syms[t]];
        out.code(distCodes.codes[dc], distLengths[dc]);
        const de = DIST_CODE_EXTRA[syms[t]];
        if (de > 0) out.bits(syms[t] - DIST_BASE[dc], de);
      }
    }
    out.code(litCodes.codes[256], litLengths[256]);
  }
  return out.finish();
}

// The full optimal-parse deflate of `data` as a zlib stream, or null.
// opts: { iterations: DP passes (2 = fixed costs, then dynamic costs),
//         blockBytes: input bytes per dynamic-Huffman block }.
function deflateOptimal(data, opts = {}) {
  const iterations = opts.iterations ?? 2;
  const blockBytes = opts.blockBytes ?? 262144;
  try {
    const fixedLit = fixedLitCosts();
    const fixedDist = new Float64Array(30).fill(5);
    let pass = dpParse(data, fixedLit, fixedDist, { ...opts, buildCache: true });
    const cache = pass.cache ?? null;
    for (let it = 1; it < iterations; it++) {
      const { freqLit, freqDist } = frequenciesOf(pass.lens, pass.syms);
      const dynLit = new Float64Array(288);
      const litLen = huffmanLengths(freqLit, 15);
      for (let s = 0; s < 288; s++) dynLit[s] = litLen[s] > 0 ? litLen[s] : 12;
      const dynDist = new Float64Array(30);
      const distLen = huffmanLengths(freqDist, 15);
      for (let s = 0; s < 30; s++) dynDist[s] = distLen[s] > 0 ? distLen[s] : 12;
      pass = dpParse(data, dynLit, dynDist, { ...opts, cache });
    }
    const raw = encodeDynamicBlocks(pass.lens, pass.syms, data.length, blockBytes);
    if (raw === null) return null;
    const out = new Uint8Array(raw.length + 6);
    out[0] = 0x78;
    out[1] = 0x9c;
    out.set(raw, 2);
    const v = new DataView(out.buffer);
    v.setUint32(raw.length + 2, adler32(data));
    // Verify: the stream must inflate back to exactly `data`.
    const back = inflateSync(out);
    if (back.length !== data.length) return null;
    for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) return null;
    return out;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Screening: every form x filter choice, weighed by zlib, then the winner
// re-compressed at level 9 and by the optimal-parse encoder.
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8 };
const FINAL_OPTS = { level: 9, memLevel: 9 };

function compressImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const overhead = chunkOverhead(form);
    for (const choice of form.filters) {
      const data = filterSamples(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN_OPTS);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  // Final compression of the winning filtered stream. The row stride
  // (one row's bytes, filter byte included) steers the match search. Three
  // optimal-parse passes: later passes reuse the first pass's match cache,
  // so they cost only the dynamic-programming re-parse.
  let idat = deflateSync(best.data, FINAL_OPTS);
  const mine = deflateOptimal(best.data, { rowStride: width * best.form.bpp + 1, iterations: 2 });
  if (mine !== null && mine.length < idat.length) idat = mine;
  return assemblePng(width, height, best.form.colourType, best.form.plte, best.form.trns, idat);
}

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    if (image.width !== 1280 || image.height !== 720) throw new Error(`${id}: not 1280x720`);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), compressImage(image.rgba, image.width, image.height));
  }
}

main();
