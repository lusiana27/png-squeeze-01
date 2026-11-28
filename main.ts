// PNG Squeeze — smallest lossless PNG encoder.
// Reads /input/<id>/image.png, writes a smaller lossless /output/<id>/image.png.
// Node 22, standard library only (node:fs, node:path, node:zlib).
// Approach: decode to RGBA, pick the cheapest colour form (palette / grey / RGB /
// RGBA / transparent-key), pick the cheapest per-row filter mix, then compress the
// filtered bytes with a zopfli-style optimal-parse DEFLATE (hash chains, shortest
// path over length/distance candidates, dynamic Huffman, fixed-size block splits),
// falling back to zlib level 9 whenever the custom encoder does not win.
// Everything is deterministic: all work budgets are fixed counts, no clock reads.

import { inflateSync, deflateSync } from "node:zlib";
import * as fs from "node:fs";
import * as path from "node:path";

export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface Decoded {
  rgba: Uint8Array;
  width: number;
  height: number;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function decodePng(bytes: Uint8Array): Decoded {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { w: number; h: number; ct: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === "IHDR") {
      header = { w: view.getUint32(at - len - 4 + 0), h: 0, ct: 0 };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { w: dv.getUint32(0), h: dv.getUint32(4), ct: data[9] };
    } else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
  }
  if (header === null) throw new Error("missing IHDR");
  const bpp = CHANNELS[header.ct];
  const stride = header.w * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(header.h * stride);
  for (let y = 0; y < header.h; y++) {
    const ft = raw[y * (stride + 1)];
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
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = header.w * header.h;
  const rgba = new Uint8Array(n * 4);
  if (header.ct === 6) {
    rgba.set(samples);
  } else if (header.ct === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255;
    }
  } else if (header.ct === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
    }
  } else if (header.ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s]; rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1];
    }
  } else {
    const count = palette === null ? 0 : palette.length / 3;
    const lut = new Uint8Array(count * 4);
    for (let e = 0; e < count; e++) {
      lut[e * 4] = palette![e * 3];
      lut[e * 4 + 1] = palette![e * 3 + 1];
      lut[e * 4 + 2] = palette![e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width: header.w, height: header.h };
}

export interface Colour {
  rgba: number[];
  word: number;
  count: number;
}

export interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null;
}

export function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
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
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c)! };
    });
  }
  return { opaque, grey, colours };
}

// A transparent key exists when every non-opaque pixel is fully transparent,
// all of them share one colour, and no opaque pixel uses that colour.
export function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

export function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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

export function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const arr = [...colours];
  if (order === "nn") {
    const used = new Uint8Array(arr.length);
    const byCount = [...arr].sort((x, y) => y.count - x.count || x.word - y.word);
    const start = arr.indexOf(byCount[0]);
    const out: Colour[] = [];
    let cur = start;
    used[cur] = 1;
    out.push(arr[cur]);
    const dist2 = (a: Colour, b: Colour): number => {
      const dr = a.rgba[0] - b.rgba[0];
      const dg = a.rgba[1] - b.rgba[1];
      const db = a.rgba[2] - b.rgba[2];
      const da = (a.rgba[3] - b.rgba[3]) * 2;
      return dr * dr + dg * dg + db * db + da * da;
    };
    for (let k = 1; k < arr.length; k++) {
      let best = -1;
      let bd = Infinity;
      for (let j = 0; j < arr.length; j++) {
        if (used[j]) continue;
        const d = dist2(arr[cur], arr[j]);
        if (d < bd) { bd = d; best = j; }
      }
      used[best] = 1;
      out.push(arr[best]);
      cur = best;
    }
    const transp = out.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
    const opaq = out.filter((c) => c.rgba[3] === 255);
    return [...transp, ...opaq];
  }
  return arr.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === "luminance") return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

export interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

export function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): PaletteForm {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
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
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { plte, trns, indices };
}

export function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++)
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

export function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

export function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const p = (row[i - 1] << 8) | row[i];
    if (seen[p] !== stamp) { seen[p] = stamp; n++; }
  }
  return n;
}

export type FilterChoice = number | "minsum" | "pairs" | "brute";

const BRUTE_CONTEXT = 32768;

export function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === "number") {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === "minsum") cost = signedSum(trial[t].subarray(1));
      else if (choice === "pairs") cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

export interface Form {
  name: string;
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

export function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ["count", "luminance", "nn"]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        name: "pal-" + order,
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: [0],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[ct];
  forms.push({
    name: "ct" + ct + (key !== null ? "-key" : ""),
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, "brute"],
  });
  return forms;
}

export function chunkBytes(f: Form): number {
  return (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);
}

// ---- Custom DEFLATE (zopfli-style optimal parse) ----

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_SYM = new Uint16Array(259);
for (let li = 0; li < 29; li++) for (let l = LEN_BASE[li]; l <= (li === 28 ? 258 : LEN_BASE[li + 1] - 1); l++) LEN_SYM[l] = 257 + li;
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

function distSym(d: number): number {
  let s = 0;
  while (s < 29 && DIST_BASE[s + 1] <= d) s++;
  return s;
}
const DIST_SYM_TABLE = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_SYM_TABLE[d] = distSym(d);

class BitW {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  totalBits = 0;
  put(code: number, len: number): void {
    this.acc |= code << this.nbits;
    this.nbits += len;
    this.totalBits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align(): void {
    if (this.nbits) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  append(src: Uint8Array, bits: number): void {
    let si = 0;
    let rem = bits;
    while (rem >= 8) {
      this.put(src[si++], 8);
      rem -= 8;
    }
    if (rem > 0) this.put(src[si] & ((1 << rem) - 1), rem);
  }
  get buf(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

function huffLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return len;
  if (m === 1) {
    len[syms[0]] = 1;
    return len;
  }
  const order = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  const nodes = order.map((s) => ({ f: freq[s], sym: s, left: null as unknown, right: null as unknown }));
  type Node = { f: number; sym: number; left: Node | null; right: Node | null };
  const typedNodes = nodes as unknown as Node[];
  let qi = 0;
  const internal: Node[] = [];
  const pop = (): Node => {
    const a = qi < typedNodes.length ? typedNodes[qi] : null;
    const b = internal.length ? internal[0] : null;
    if (b && (!a || b.f < a.f)) return internal.shift()!;
    return typedNodes[qi++];
  };
  while (qi < typedNodes.length || internal.length > 1) {
    const x = pop();
    const y = pop();
    internal.push({ f: x.f + y.f, sym: -1, left: x, right: y });
  }
  const root = internal.length ? internal[0] : typedNodes[0];
  const depths = new Int32Array(n);
  const walk = (nd: Node, d: number): void => {
    if (nd.sym >= 0) {
      depths[nd.sym] = d;
      return;
    }
    walk(nd.left!, d + 1);
    walk(nd.right!, d + 1);
  };
  walk(root, 0);
  // Length-limit to maxBits: clamp, then repair Kraft (scaled integer, exact) by
  // lengthening the deepest codes until Kraft <= 1, then complete the code so
  // Kraft is exactly 1 (zlib rejects an incomplete code-length table).
  const bl = new Int32Array(maxBits + 1);
  for (const s of syms) {
    const d = Math.min(depths[s], maxBits);
    depths[s] = d;
    bl[d]++;
  }
  let kraftNum = 0;
  for (let b = 1; b <= maxBits; b++) kraftNum += bl[b] * (1 << (maxBits - b));
  const limit = 1 << maxBits;
  while (kraftNum > limit) {
    let d = maxBits - 1;
    while (d > 0 && bl[d] === 0) d--;
    if (d === 0) break;
    bl[d]--;
    bl[d + 1]++;
    kraftNum -= 1 << (maxBits - d - 1);
  }
  while (kraftNum < limit) {
    let d = maxBits;
    while (d > 1 && bl[d] === 0) d--;
    if (d === 1) break;
    bl[d]--;
    bl[d - 1]++;
    kraftNum += 1 << (maxBits - d);
  }
  {
    const ord2 = syms.slice().sort((a, b) => depths[a] - depths[b] || a - b);
    let idx = 0;
    for (let b = 1; b <= maxBits; b++) for (let k = 0; k < bl[b]; k++) depths[ord2[idx++]] = b;
  }
  for (const s of syms) len[s] = depths[s] === 0 ? 1 : depths[s];
  return len;
}

function huffCodes(len: Uint8Array): Uint16Array {
  const codes = new Uint16Array(len.length);
  const blCount = new Int32Array(16);
  for (let i = 0; i < len.length; i++) if (len[i]) blCount[len[i]]++;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  for (let i = 0; i < len.length; i++) {
    if (len[i]) {
      const c = next[len[i]]++;
      let rev = 0;
      for (let k = 0; k < len[i]; k++) rev = (rev << 1) | ((c >> k) & 1);
      codes[i] = rev;
    }
  }
  return codes;
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function hash3(d: Uint8Array, p: number): number {
  return (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK);
}

interface Chains {
  head: Int32Array;
  prev: Int32Array;
}

function buildChains(n: number): Chains {
  return { head: new Int32Array(HASH_SIZE).fill(-1), prev: new Int32Array(n).fill(-1) };
}

function insertChain(data: Uint8Array, chains: Chains, pos: number): void {
  const h = hash3(data, pos);
  chains.prev[pos] = chains.head[h];
  chains.head[h] = pos;
}

const _dists = new Int32Array(259);
const _out = new Int32Array(64);

let _u32: Uint32Array | null = null;

// Aligned word view of the current buffer (8 zero pad bytes) so match
// extension can compare 4 bytes with one word load. Rebuilt per encode;
// the buffer is copied so the view never reads out of range.
function setDataWords(data: Uint8Array): void {
  const n = data.length;
  const copy = new Uint8Array(n + 8);
  copy.set(data);
  _u32 = new Uint32Array(copy.buffer, 0, (n + 8) >> 2);
}

function findMatches(data: Uint8Array, chains: Chains, pos: number, maxChain: number, goodLen: number): number {
  const n = data.length;
  if (pos + 3 > n) return 0;
  const { head, prev } = chains;
  const h = hash3(data, pos);
  let bestLen = 2;
  let cur = head[h];
  let chain = 0;
  const maxLen = Math.min(258, n - pos);
  while (cur !== -1 && chain < maxChain) {
    const dist = pos - cur;
    if (dist > 32768) break;
    // Skip entries that cannot beat the current best length: when the byte
    // at bestLen differs, this entry's match is at most bestLen long. This
    // prunes most chain steps (zlib uses the same check).
    if (bestLen >= 3 && bestLen < maxLen && data[cur + bestLen] !== data[pos + bestLen]) {
      cur = prev[cur];
      chain++;
      continue;
    }
    let l = 0;
    if ((pos & 3) === (cur & 3)) {
      // Leading bytes to word alignment, then 32-bit word compares.
      const lead = (-pos) & 3;
      while (l < lead && l < maxLen && data[cur + l] === data[pos + l]) l++;
      if (l >= lead) {
        const wpos = (pos + l) >> 2;
        const wcur = (cur + l) >> 2;
        const maxW = (maxLen - l) >> 2;
        let w = 0;
        while (w < maxW && _u32![wcur + w] === _u32![wpos + w]) w++;
        l += w * 4;
        while (l < maxLen && data[cur + l] === data[pos + l]) l++;
      }
    } else {
      while (l < maxLen && data[cur + l] === data[pos + l]) l++;
    }
    if (l > 2) {
      if (l > bestLen) bestLen = l;
      for (let k = 3; k <= l; k++) if (_dists[k] === 0 || dist < _dists[k]) _dists[k] = dist;
      if (l >= goodLen && dist < 4096) break;
      if (l >= maxLen) break;
    }
    cur = prev[cur];
    chain++;
  }
  if (bestLen < 3) return 0;
  let cnt = 0;
  for (let bi = 0; bi < LEN_BOUNDS.length; bi++) {
    const b = LEN_BOUNDS[bi];
    if (b > bestLen) break;
    if (_dists[b]) {
      _out[cnt * 2] = b;
      _out[cnt * 2 + 1] = _dists[b];
      cnt++;
    }
  }
  if (cnt === 0 || _out[(cnt - 1) * 2] !== bestLen) {
    _out[cnt * 2] = bestLen;
    _out[cnt * 2 + 1] = _dists[bestLen] || 1;
    cnt++;
  }
  for (let k = 3; k <= bestLen; k++) _dists[k] = 0;
  return cnt;
}

type Token = [number, number, number]; // [kind, len-or-byte, dist]; kind 0 = literal, 1 = match

interface CandList {
  candPos: Int32Array;
  candOff: Int32Array;
  candData: Int32Array;
}

function greedyParse(data: Uint8Array, maxChain: number, goodLen = 32): { toks: Token[]; litFreq: Uint32Array; distFreq: Uint32Array; cand: CandList } {
  setDataWords(data);
  const n = data.length;
  const chains = buildChains(n);
  const toks: Token[] = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  const candPos: number[] = [];
  const candOff: number[] = [];
  const candData: number[] = [];
  let pos = 0;
  while (pos < n) {
    const cnt = findMatches(data, chains, pos, maxChain, goodLen);
    if (cnt > 0) {
      candPos.push(pos);
      candOff.push(candData.length);
      for (let i = 0; i < cnt; i++) candData.push(_out[i * 2], _out[i * 2 + 1]);
    }
    insertChain(data, chains, pos);
    if (cnt > 0) {
      const len = _out[(cnt - 1) * 2];
      const dist = _out[(cnt - 1) * 2 + 1];
      if (pos + 1 < n) {
        const cnt2 = findMatches(data, chains, pos + 1, maxChain, goodLen);
        if (cnt2 > 0) {
          candPos.push(pos + 1);
          candOff.push(candData.length);
          for (let i = 0; i < cnt2; i++) candData.push(_out[i * 2], _out[i * 2 + 1]);
        }
        if (cnt2 > 0 && _out[(cnt2 - 1) * 2] > len) {
          litFreq[data[pos]]++;
          toks.push([0, data[pos], 0]);
          pos++;
          continue;
        }
      }
      const sym = LEN_SYM[len];
      litFreq[sym]++;
      distFreq[DIST_SYM_TABLE[dist]]++;
      toks.push([1, len, dist]);
      for (let k = pos + 1; k < pos + len && k + 2 < n; k++) insertChain(data, chains, k);
      pos += len;
    } else {
      litFreq[data[pos]]++;
      toks.push([0, data[pos], 0]);
      pos++;
    }
  }
  litFreq[256]++;
  return { toks, litFreq, distFreq, cand: { candPos: Int32Array.from(candPos), candOff: Int32Array.from(candOff), candData: Int32Array.from(candData) } };
}

function costsFromLengths(len: Uint8Array): Float64Array {
  const c = new Float64Array(len.length);
  for (let i = 0; i < len.length; i++) c[i] = len[i] || 64;
  return c;
}

function makeMatchCost(litCost: Float64Array, distCost: Float64Array): Float64Array {
  const t = new Float64Array(29 * 30);
  for (let li = 0; li < 29; li++) {
    const ls = 257 + li;
    for (let ds = 0; ds < 30; ds++) t[li * 30 + ds] = litCost[ls] + LEN_EXTRA[li] + distCost[ds] + DIST_EXTRA[ds];
  }
  return t;
}

function optimalParse(data: Uint8Array, cand: CandList, litCost: Float64Array, distCost: Float64Array): { toks: Token[]; litFreq: Uint32Array; distFreq: Uint32Array } {
  const matchCost = makeMatchCost(litCost, distCost);
  const n = data.length;
  const INF = 1e18;
  const dp = new Float64Array(n + 1).fill(INF);
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  dp[0] = 0;
  let ci = 0;
  const np = cand.candPos.length;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === INF) continue;
    const lc = base + litCost[data[i]];
    if (lc < dp[i + 1]) {
      dp[i + 1] = lc;
      choice[i + 1] = 0;
    }
    while (ci < np && cand.candPos[ci] < i) ci++;
    if (ci < np && cand.candPos[ci] === i) {
      const off = cand.candOff[ci];
      const end = ci + 1 < np ? cand.candOff[ci + 1] : cand.candData.length;
      for (let o = off; o < end; o += 2) {
        const len = cand.candData[o];
        const dist = cand.candData[o + 1];
        if (i + len > n) continue;
        const c = base + matchCost[(LEN_SYM[len] - 257) * 30 + DIST_SYM_TABLE[dist]];
        if (c < dp[i + len]) {
          dp[i + len] = c;
          choice[i + len] = len;
          choiceDist[i + len] = dist;
        }
      }
    }
  }
  const toks: Token[] = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  let i = n;
  while (i > 0) {
    const len = choice[i];
    if (len === 0) {
      const b = data[i - 1];
      litFreq[b]++;
      toks.push([0, b, 0]);
      i--;
    } else {
      const dist = choiceDist[i];
      litFreq[LEN_SYM[len]]++;
      distFreq[DIST_SYM_TABLE[dist]]++;
      toks.push([1, len, dist]);
      i -= len;
    }
  }
  toks.reverse();
  litFreq[256]++;
  return { toks, litFreq, distFreq };
}

// Full optimal parse: match search at every position, with incremental chains
// and a "same" shortcut inside runs (reuse the previous position's match).
function optimalParseFull(data: Uint8Array, litCost: Float64Array, distCost: Float64Array, maxChain: number, goodLen = 258): { toks: Token[]; litFreq: Uint32Array; distFreq: Uint32Array } {
  setDataWords(data);
  const matchCost = makeMatchCost(litCost, distCost);
  const n = data.length;
  const chains = buildChains(n);
  const runEnd = new Int32Array(n);
  runEnd[n - 1] = n - 1;
  for (let i = n - 2; i >= 0; i--) runEnd[i] = data[i] === data[i + 1] ? runEnd[i + 1] : i;
  const INF = 1e18;
  const dp = new Float64Array(n + 1).fill(INF);
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  dp[0] = 0;
  let prevLen = 0;
  let prevDist = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === INF) continue;
    const lc = base + litCost[data[i]];
    if (lc < dp[i + 1]) {
      dp[i + 1] = lc;
      choice[i + 1] = 0;
    }
    let shortcut = false;
    if (i > 0 && data[i] === data[i - 1] && prevLen >= 3) {
      let len = prevLen - 1;
      let dist = prevDist;
      const maxL = Math.min(258, n - i);
      while (len < maxL && data[i + len] === data[i - dist + len]) len++;
      const l1 = Math.min(258, n - i, runEnd[i] - i + 1);
      if (l1 >= len) {
        len = l1;
        dist = 1;
      }
      if (len >= 16) {
        const c = base + matchCost[(LEN_SYM[len] - 257) * 30 + DIST_SYM_TABLE[dist]];
        if (c < dp[i + len]) {
          dp[i + len] = c;
          choice[i + len] = len;
          choiceDist[i + len] = dist;
        }
        prevLen = len;
        prevDist = dist;
        shortcut = true;
      }
    }
    if (!shortcut) {
      const cnt = findMatches(data, chains, i, maxChain, goodLen);
      for (let o = 0; o < cnt; o++) {
        const len = _out[o * 2];
        const dist = _out[o * 2 + 1];
        if (i + len > n) continue;
        const c = base + matchCost[(LEN_SYM[len] - 257) * 30 + DIST_SYM_TABLE[dist]];
        if (c < dp[i + len]) {
          dp[i + len] = c;
          choice[i + len] = len;
          choiceDist[i + len] = dist;
        }
      }
      prevLen = cnt > 0 ? _out[(cnt - 1) * 2] : 0;
      prevDist = cnt > 0 ? _out[(cnt - 1) * 2 + 1] : 0;
    }
    if (i + 2 < n) insertChain(data, chains, i);
  }
  const toks: Token[] = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  let i = n;
  while (i > 0) {
    const len = choice[i];
    if (len === 0) {
      const b = data[i - 1];
      litFreq[b]++;
      toks.push([0, b, 0]);
      i--;
    } else {
      const dist = choiceDist[i];
      litFreq[LEN_SYM[len]]++;
      distFreq[DIST_SYM_TABLE[dist]]++;
      toks.push([1, len, dist]);
      i -= len;
    }
  }
  toks.reverse();
  litFreq[256]++;
  return { toks, litFreq, distFreq };
}

function emitBlockBits(toks: Token[], last: boolean): { buf: Uint8Array; bits: number } {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (const t of toks) {
    if (t[0] === 0) litFreq[t[1]]++;
    else {
      litFreq[LEN_SYM[t[1]]]++;
      distFreq[distSym(t[2])]++;
    }
  }
  litFreq[256]++;
  const litLen = huffLengths(litFreq, 15);
  const distLen = huffLengths(distFreq, 15);
  const litCode = huffCodes(litLen);
  const distCode = huffCodes(distLen);
  const fixLitLen = new Uint8Array(288);
  for (let i = 0; i < 288; i++) fixLitLen[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const fixDistLen = new Uint8Array(32).fill(5);
  const fixLitCode = huffCodes(fixLitLen);
  const fixDistCode = huffCodes(fixDistLen);
  const emit = (dyn: boolean): { buf: Uint8Array; bits: number } => {
    const bw = new BitW();
    bw.put(last ? 1 : 0, 1);
    if (dyn) {
      bw.put(2, 2);
      let nLit = 257;
      for (let i = 286; i >= 257; i--) if (litLen[i] > 0) {
        nLit = i + 1;
        break;
      }
      let nDist = 1;
      for (let i = 31; i >= 1; i--) if (distLen[i] > 0) {
        nDist = i + 1;
        break;
      }
      const combined = new Uint8Array(nLit + nDist);
      for (let i = 0; i < nLit; i++) combined[i] = litLen[i];
      for (let i = 0; i < nDist; i++) combined[nLit + i] = distLen[i];
      const syms: [number, number][] = [];
      for (let i = 0; i < combined.length;) {
        const v = combined[i];
        if (v === 0) {
          let run = 0;
          while (i + run < combined.length && combined[i + run] === 0 && run < 138) run++;
          while (run >= 11) {
            const take = Math.min(run, 138);
            syms.push([18, take]);
            i += take;
            run -= take;
          }
          if (run >= 3) {
            syms.push([17, run]);
            i += run;
            run = 0;
          }
          while (run > 0) {
            syms.push([0, 0]);
            i++;
            run--;
          }
        } else {
          syms.push([v, 0]);
          i++;
          let run = 0;
          while (i + run < combined.length && combined[i + run] === v && run < 6) run++;
          while (run >= 3) {
            const take = Math.min(run, 6);
            syms.push([16, take]);
            i += take;
            run -= take;
          }
          while (run > 0) {
            syms.push([v, 0]);
            i++;
            run--;
          }
        }
      }
      const clFreq = new Uint32Array(19);
      for (const [s] of syms) clFreq[s]++;
      const clLen = huffLengths(clFreq, 7);
      const clCode = huffCodes(clLen);
      const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
      let hclen = 19;
      while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;
      bw.put(nLit - 257, 5);
      bw.put(nDist - 1, 5);
      bw.put(hclen - 4, 4);
      for (let k = 0; k < hclen; k++) bw.put(clLen[order[k]], 3);
      for (const [s, rep] of syms) {
        bw.put(clCode[s], clLen[s]);
        if (s === 16) bw.put(rep - 3, 2);
        else if (s === 17) bw.put(rep - 3, 3);
        else if (s === 18) bw.put(rep - 11, 7);
      }
      for (const t of toks) {
        if (t[0] === 0) bw.put(litCode[t[1]], litLen[t[1]]);
        else {
          const sym = LEN_SYM[t[1]];
          bw.put(litCode[sym], litLen[sym]);
          const li = sym - 257;
          bw.put(t[1] - LEN_BASE[li], LEN_EXTRA[li]);
          const ds = distSym(t[2]);
          bw.put(distCode[ds], distLen[ds]);
          bw.put(t[2] - DIST_BASE[ds], DIST_EXTRA[ds]);
        }
      }
      bw.put(litCode[256], litLen[256]);
    } else {
      bw.put(1, 2);
      for (const t of toks) {
        if (t[0] === 0) bw.put(fixLitCode[t[1]], fixLitLen[t[1]]);
        else {
          const sym = LEN_SYM[t[1]];
          bw.put(fixLitCode[sym], fixLitLen[sym]);
          const li = sym - 257;
          bw.put(t[1] - LEN_BASE[li], LEN_EXTRA[li]);
          const ds = distSym(t[2]);
          bw.put(fixDistCode[ds], fixDistLen[ds]);
          bw.put(t[2] - DIST_BASE[ds], DIST_EXTRA[ds]);
        }
      }
      bw.put(fixLitCode[256], fixLitLen[256]);
    }
    bw.align();
    return { buf: bw.buf, bits: bw.totalBits };
  };
  const dyn = emit(true);
  const fix = emit(false);
  return dyn.bits <= fix.bits ? dyn : fix;
}

function emitBlock(toks: Token[], last: boolean): Uint8Array {
  return emitBlockBits(toks, last).buf;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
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

function emitSplit(data: Uint8Array, toks: Token[], blockSizes: number[]): Uint8Array {
  const parts: Token[][] = [];
  let tpos = 0;
  let dpos = 0;
  for (let b = 0; b < blockSizes.length; b++) {
    const target = b === blockSizes.length - 1 ? data.length : dpos + blockSizes[b];
    const start = tpos;
    while (tpos < toks.length && dpos < target) {
      dpos += toks[tpos][0] === 0 ? 1 : toks[tpos][1];
      tpos++;
    }
    parts.push(toks.slice(start, tpos));
  }
  if (tpos < toks.length) parts[parts.length - 1].push(...toks.slice(tpos));
  // Block splitting: a 128 KiB part whose two halves have different symbol
  // statistics is cheaper as two blocks with separate Huffman trees. Try the
  // byte midpoint of each large part and keep the split when it saves bits.
  const finalParts: Token[][] = [];
  for (const p of parts) {
    let bytes = 0;
    for (const t of p) bytes += t[0] === 0 ? 1 : t[1];
    if (bytes <= 16384) {
      finalParts.push(p);
      continue;
    }
    const whole = emitBlockBits(p, false).bits;
    const half = bytes / 2;
    let i = 0;
    let acc = 0;
    while (i < p.length && acc < half) {
      acc += p[i][0] === 0 ? 1 : p[i][1];
      i++;
    }
    const p1 = p.slice(0, i);
    const p2 = p.slice(i);
    const split = emitBlockBits(p1, false).bits + emitBlockBits(p2, false).bits;
    if (split < whole) finalParts.push(p1, p2);
    else finalParts.push(p);
  }
  const shared = new BitW();
  finalParts.forEach((p, i) => {
    const best = emitBlockBits(p, i === finalParts.length - 1);
    shared.append(best.buf, best.bits);
  });
  shared.align();
  return shared.buf;
}

function wrapZlib(deflateBytes: Uint8Array, raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflateBytes, 2);
  new DataView(out.buffer).setUint32(2 + deflateBytes.length, adler32(raw));
  return out;
}

function blockSizesFor(data: Uint8Array): number[] {
  const sizes: number[] = [];
  let rem = data.length;
  while (rem > 0) {
    const s = Math.min(131072, rem);
    sizes.push(s);
    rem -= s;
  }
  return sizes;
}

// Fast path: optimal parse over the greedy parse's candidate list. The deep
// chain (1024) and no early exit (goodLen 258) are what make it beat zlib
// on rich data; the old goodLen 32 stopped at the first 32-byte match and
// lost ~5,000 bytes on i002.
function deflateFast(data: Uint8Array): Uint8Array {
  const g = greedyParse(data, 1024, 258);
  let litLen = huffLengths(g.litFreq, 15);
  let distLen = huffLengths(g.distFreq, 15);
  let toks = g.toks;
  for (let it = 0; it < 2; it++) {
    const litCost = costsFromLengths(litLen);
    const distCost = costsFromLengths(distLen);
    const r = optimalParse(data, g.cand, litCost, distCost);
    toks = r.toks;
    litLen = huffLengths(r.litFreq, 15);
    distLen = huffLengths(r.distFreq, 15);
  }
  return wrapZlib(emitSplit(data, toks, blockSizesFor(data)), data);
}

// Full path: optimal parse with a match search at every position. The
// initial Huffman costs come from a cheap greedy parse (chain 32); the
// full parse itself uses the given chain length. A second iteration
// refines the costs and helps a little on very run-heavy data.
function deflateFull(data: Uint8Array, mc: number, iters: number): Uint8Array {
  const g = greedyParse(data, 32, 32);
  let litLen = huffLengths(g.litFreq, 15);
  let distLen = huffLengths(g.distFreq, 15);
  let toks = g.toks;
  for (let it = 0; it < iters; it++) {
    const litCost = costsFromLengths(litLen);
    const distCost = costsFromLengths(distLen);
    const r = optimalParseFull(data, litCost, distCost, mc, 258);
    toks = r.toks;
    litLen = huffLengths(r.litFreq, 15);
    distLen = huffLengths(r.distFreq, 15);
  }
  return wrapZlib(emitSplit(data, toks, blockSizesFor(data)), data);
}

export function runFraction(data: Uint8Array): number {
  let run = 0;
  for (let i = 1; i < data.length; i++) if (data[i] === data[i - 1]) run++;
  return data.length > 1 ? run / (data.length - 1) : 0;
}

// Custom DEFLATE, chosen per buffer by measured byte count (never by a
// guess). The caller passes its already-computed level-9 stream so it is
// not deflated twice. Run-heavy data gets the full optimal parse: chain
// 1024 where the run shortcut keeps it fast (run fraction >= 0.9), chain
// 256 otherwise, with a second cost-refining iteration on the most
// run-heavy buffers. Run-poor data first tries the fast candidate-DP
// (deep chain, no early exit); only when that does not beat zlib does it
// pay for a full parse.
export function deflateBest(data: Uint8Array, z9pre?: Uint8Array): Uint8Array {
  const z9 = z9pre ?? deflateSync(data, { level: 9 });
  let best = z9;
  const rf = runFraction(data);
  if (rf >= 0.5) {
    const mc = rf >= 0.9 ? 1024 : 256;
    const iters = rf >= 0.95 ? 2 : 1;
    const custom = deflateFull(data, mc, iters);
    if (custom.length < best.length) best = custom;
  } else {
    const fast = deflateFast(data);
    if (fast.length < best.length) best = fast;
    else {
      const full = deflateFull(data, 256, 1);
      if (full.length < best.length) best = full;
    }
  }
  // Z_FILTERED is only worth computing when the custom encoder did not
  // already beat plain level 9; on the practice set it never runs, which
  // saves a full deflate pass per buffer, and it stays as a safety net.
  if (best === z9) {
    const zf = deflateSync(data, { level: 9, strategy: 1 });
    if (zf.length < best.length) best = zf;
  }
  return best;
}

// ---- PNG writer ----

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcData = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i++) crcData[i] = type.charCodeAt(i);
  crcData.set(data, 4);
  dv.setUint32(8 + data.length, crc32(crcData));
  return out;
}

export function encodePng(width: number, height: number, colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Uint8Array[] = [sig, chunk("IHDR", ihdr)];
  if (plte !== null) parts.push(chunk("PLTE", plte));
  if (trns !== null) parts.push(chunk("tRNS", trns));
  parts.push(chunk("IDAT", idat));
  parts.push(chunk("IEND", new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---- Per-image pipeline ----

interface Candidate {
  form: Form;
  filterName: string;
  buf: Uint8Array;
  z6: number;
}

export function compressImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  const cands: Candidate[] = [];
  for (const form of forms) {
    for (const f of form.filters) {
      const buf = filtered(form.samples, width, height, form.bpp, f);
      const z6 = deflateSync(buf, { level: 6 }).length + chunkBytes(form);
      cands.push({ form, filterName: String(f), buf, z6 });
    }
  }
  cands.sort((a, b) => a.z6 - b.z6);
  const top = cands.slice(0, 1);
  let bestPng: Uint8Array | null = null;
  let bestSize = Infinity;
  for (const c of top) {
    const overhead = chunkBytes(c.form) + 57;
    const z9b = deflateSync(c.buf, { level: 9 });
    let size = z9b.length + overhead;
    let idat = z9b;
    if (c === top[0]) {
      const custom = deflateBest(c.buf, z9b);
      const csize = custom.length + overhead;
      if (csize < size) {
        size = csize;
        idat = custom;
      }
    }
    if (size < bestSize) {
      bestSize = size;
      bestPng = encodePng(width, height, c.form.colourType, c.form.plte, c.form.trns, idat);
    }
  }
  return bestPng!;
}

export function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "practice/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "out";
  const ids = fs.readdirSync(inputDir).filter((d) => fs.statSync(path.join(inputDir, d)).isDirectory()).sort();
  for (const id of ids) {
    const inPath = path.join(inputDir, id, "image.png");
    if (!fs.existsSync(inPath)) continue;
    const bytes = fs.readFileSync(inPath);
    const { rgba, width, height } = decodePng(new Uint8Array(bytes));
    const png = compressImage(rgba, width, height);
    const outDir = path.join(outputDir, id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "image.png"), png);
  }
}

main();
