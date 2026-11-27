// A minimal, immutable Roaring bitmap in plain JavaScript.
//
// A 32-bit id is split in two halves:
//   - the high 16 bits select a *container* (keys[] is sorted),
//   - the low 16 bits are stored inside that container.
// A container holding <= 4096 values is an ArrayContainer (sorted Uint16Array,
// 2 bytes per value). Above that it becomes a BitmapContainer (65536 bits =
// 8 KB, fixed). 4096 * 2 bytes = 8 KB is exactly the break-even point.
//
// Every operation returns a new bitmap and never mutates its inputs, so
// containers can be shared freely between bitmaps (and can be zero-copy views
// over a fetched ArrayBuffer).
//
// The same file runs in Node (build time) and in the browser (query time).

export const ARRAY_MAX = 4096;
const WORDS = 2048; // 65536 bits / 32

if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) {
  throw new Error("roaring.js assumes a little-endian platform");
}

function popcount(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

function countWords(words) {
  let c = 0;
  for (let i = 0; i < WORDS; i++) c += popcount(words[i]);
  return c;
}

class ArrayContainer {
  constructor(values) {
    this.values = values; // sorted Uint16Array
  }
  get size() {
    return this.values.length;
  }
  has(v) {
    const a = this.values;
    let lo = 0;
    let hi = a.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >>> 1;
      const x = a[m];
      if (x < v) lo = m + 1;
      else if (x > v) hi = m - 1;
      else return true;
    }
    return false;
  }
}

class BitmapContainer {
  constructor(words, card) {
    this.words = words; // Uint32Array(2048)
    this.card = card;
  }
  get size() {
    return this.card;
  }
  has(v) {
    return ((this.words[v >>> 5] >>> (v & 31)) & 1) === 1;
  }
}

// ---------------------------------------------------------------- helpers

function wordsToArray(words, card) {
  const out = new Uint16Array(card);
  let k = 0;
  for (let i = 0; i < WORDS; i++) {
    let w = words[i];
    while (w !== 0) {
      const t = w & -w;
      out[k++] = (i << 5) + (31 - Math.clz32(t));
      w ^= t;
    }
  }
  return new ArrayContainer(out);
}

// Picks the right representation for a freshly computed bitmap container.
function fromWords(words, card) {
  if (card === 0) return null;
  return card <= ARRAY_MAX ? wordsToArray(words, card) : new BitmapContainer(words, card);
}

function setBits(words, values) {
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    words[v >>> 5] |= 1 << (v & 31);
  }
}

function lowerBound(a, v, lo) {
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (a[m] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

// ---------------------------------------------------- container operations

function andArrays(a, b) {
  if (a.length > b.length) [a, b] = [b, a];
  const out = new Uint16Array(a.length);
  let k = 0;
  if (b.length > a.length * 32) {
    // Very different sizes: binary-search the small side into the large one.
    let j = 0;
    for (let i = 0; i < a.length && j < b.length; i++) {
      const v = a[i];
      j = lowerBound(b, v, j);
      if (b[j] === v) out[k++] = v;
    }
  } else {
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const x = a[i];
      const y = b[j];
      if (x < y) i++;
      else if (x > y) j++;
      else {
        out[k++] = x;
        i++;
        j++;
      }
    }
  }
  return k === 0 ? null : new ArrayContainer(out.slice(0, k));
}

function andCardArrays(a, b) {
  if (a.length > b.length) [a, b] = [b, a];
  let k = 0;
  if (b.length > a.length * 32) {
    let j = 0;
    for (let i = 0; i < a.length && j < b.length; i++) {
      const v = a[i];
      j = lowerBound(b, v, j);
      if (b[j] === v) k++;
    }
  } else {
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const x = a[i];
      const y = b[j];
      if (x < y) i++;
      else if (x > y) j++;
      else {
        k++;
        i++;
        j++;
      }
    }
  }
  return k;
}

function and(a, b) {
  const aw = a.words;
  const bw = b.words;
  if (aw === undefined && bw === undefined) return andArrays(a.values, b.values);
  if (aw === undefined || bw === undefined) {
    const arr = aw === undefined ? a.values : b.values;
    const words = aw === undefined ? bw : aw;
    const out = new Uint16Array(arr.length);
    let k = 0;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if ((words[v >>> 5] >>> (v & 31)) & 1) out[k++] = v;
    }
    return k === 0 ? null : new ArrayContainer(out.slice(0, k));
  }
  const words = new Uint32Array(WORDS);
  let card = 0;
  for (let i = 0; i < WORDS; i++) {
    const w = aw[i] & bw[i];
    words[i] = w;
    card += popcount(w);
  }
  return fromWords(words, card);
}

function andCardinality(a, b) {
  const aw = a.words;
  const bw = b.words;
  if (aw === undefined && bw === undefined) return andCardArrays(a.values, b.values);
  if (aw === undefined || bw === undefined) {
    const arr = aw === undefined ? a.values : b.values;
    const words = aw === undefined ? bw : aw;
    let k = 0;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      k += (words[v >>> 5] >>> (v & 31)) & 1;
    }
    return k;
  }
  let card = 0;
  for (let i = 0; i < WORDS; i++) card += popcount(aw[i] & bw[i]);
  return card;
}

function or(a, b) {
  const aw = a.words;
  const bw = b.words;
  if (aw === undefined && bw === undefined) {
    const x = a.values;
    const y = b.values;
    if (x.length + y.length > ARRAY_MAX) {
      const words = new Uint32Array(WORDS);
      setBits(words, x);
      setBits(words, y);
      return fromWords(words, countWords(words));
    }
    const out = new Uint16Array(x.length + y.length);
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < x.length && j < y.length) {
      const p = x[i];
      const q = y[j];
      if (p < q) out[k++] = x[i++];
      else if (p > q) out[k++] = y[j++];
      else {
        out[k++] = p;
        i++;
        j++;
      }
    }
    while (i < x.length) out[k++] = x[i++];
    while (j < y.length) out[k++] = y[j++];
    return new ArrayContainer(out.slice(0, k));
  }
  if (aw === undefined || bw === undefined) {
    const arr = aw === undefined ? a.values : b.values;
    const src = aw === undefined ? b : a;
    const words = src.words.slice();
    let card = src.card;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      const bit = 1 << (v & 31);
      const idx = v >>> 5;
      if ((words[idx] & bit) === 0) {
        words[idx] |= bit;
        card++;
      }
    }
    return new BitmapContainer(words, card);
  }
  const words = new Uint32Array(WORDS);
  let card = 0;
  for (let i = 0; i < WORDS; i++) {
    const w = aw[i] | bw[i];
    words[i] = w;
    card += popcount(w);
  }
  return new BitmapContainer(words, card);
}

function andNot(a, b) {
  const aw = a.words;
  const bw = b.words;
  if (aw === undefined) {
    const x = a.values;
    const out = new Uint16Array(x.length);
    let k = 0;
    if (bw === undefined) {
      const y = b.values;
      let j = 0;
      for (let i = 0; i < x.length; i++) {
        const v = x[i];
        while (j < y.length && y[j] < v) j++;
        if (j >= y.length || y[j] !== v) out[k++] = v;
      }
    } else {
      for (let i = 0; i < x.length; i++) {
        const v = x[i];
        if (((bw[v >>> 5] >>> (v & 31)) & 1) === 0) out[k++] = v;
      }
    }
    return k === 0 ? null : new ArrayContainer(out.slice(0, k));
  }
  const words = aw.slice();
  if (bw === undefined) {
    let card = a.card;
    const y = b.values;
    for (let i = 0; i < y.length; i++) {
      const v = y[i];
      const bit = 1 << (v & 31);
      const idx = v >>> 5;
      if (words[idx] & bit) {
        words[idx] &= ~bit;
        card--;
      }
    }
    return fromWords(words, card);
  }
  let card = 0;
  for (let i = 0; i < WORDS; i++) {
    const w = words[i] & ~bw[i];
    words[i] = w;
    card += popcount(w);
  }
  return fromWords(words, card);
}

// ------------------------------------------------------------ the bitmap

export class RoaringBitmap {
  constructor(keys = [], containers = []) {
    this.keys = keys; // sorted array of high-16-bit keys
    this.containers = containers;
    this._size = -1;
  }

  /** Builds a bitmap from strictly increasing uint32 ids. */
  static fromSorted(ids) {
    const keys = [];
    const containers = [];
    let i = 0;
    while (i < ids.length) {
      const key = ids[i] >>> 16;
      let j = i;
      while (j < ids.length && ids[j] >>> 16 === key) j++;
      const n = j - i;
      if (n > ARRAY_MAX) {
        const words = new Uint32Array(WORDS);
        for (let k = i; k < j; k++) {
          const v = ids[k] & 0xffff;
          words[v >>> 5] |= 1 << (v & 31);
        }
        containers.push(new BitmapContainer(words, n));
      } else {
        const values = new Uint16Array(n);
        for (let k = i; k < j; k++) values[k - i] = ids[k] & 0xffff;
        containers.push(new ArrayContainer(values));
      }
      keys.push(key);
      i = j;
    }
    return new RoaringBitmap(keys, containers);
  }

  /** Builds a bitmap from any iterable of uint32 ids (any order, duplicates ok). */
  static from(iterable) {
    const sorted = Uint32Array.from(iterable).sort();
    let k = 0;
    for (let i = 0; i < sorted.length; i++) {
      if (i === 0 || sorted[i] !== sorted[i - 1]) sorted[k++] = sorted[i];
    }
    return RoaringBitmap.fromSorted(sorted.subarray(0, k));
  }

  /** All ids in [0, n). */
  static range(n) {
    const ids = new Uint32Array(n);
    for (let i = 0; i < n; i++) ids[i] = i;
    return RoaringBitmap.fromSorted(ids);
  }

  get size() {
    if (this._size < 0) {
      let s = 0;
      for (const c of this.containers) s += c.size;
      this._size = s;
    }
    return this._size;
  }

  isEmpty() {
    return this.containers.length === 0;
  }

  has(x) {
    const key = x >>> 16;
    const keys = this.keys;
    let lo = 0;
    let hi = keys.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >>> 1;
      const k = keys[m];
      if (k < key) lo = m + 1;
      else if (k > key) hi = m - 1;
      else return this.containers[m].has(x & 0xffff);
    }
    return false;
  }

  and(other) {
    const keys = [];
    const containers = [];
    let i = 0;
    let j = 0;
    while (i < this.keys.length && j < other.keys.length) {
      const a = this.keys[i];
      const b = other.keys[j];
      if (a < b) i++;
      else if (a > b) j++;
      else {
        const c = and(this.containers[i], other.containers[j]);
        if (c !== null) {
          keys.push(a);
          containers.push(c);
        }
        i++;
        j++;
      }
    }
    return new RoaringBitmap(keys, containers);
  }

  andCardinality(other) {
    let card = 0;
    let i = 0;
    let j = 0;
    while (i < this.keys.length && j < other.keys.length) {
      const a = this.keys[i];
      const b = other.keys[j];
      if (a < b) i++;
      else if (a > b) j++;
      else {
        card += andCardinality(this.containers[i], other.containers[j]);
        i++;
        j++;
      }
    }
    return card;
  }

  or(other) {
    const keys = [];
    const containers = [];
    let i = 0;
    let j = 0;
    while (i < this.keys.length || j < other.keys.length) {
      const a = i < this.keys.length ? this.keys[i] : Infinity;
      const b = j < other.keys.length ? other.keys[j] : Infinity;
      if (a < b) {
        keys.push(a);
        containers.push(this.containers[i++]);
      } else if (a > b) {
        keys.push(b);
        containers.push(other.containers[j++]);
      } else {
        keys.push(a);
        containers.push(or(this.containers[i++], other.containers[j++]));
      }
    }
    return new RoaringBitmap(keys, containers);
  }

  andNot(other) {
    const keys = [];
    const containers = [];
    let j = 0;
    for (let i = 0; i < this.keys.length; i++) {
      const a = this.keys[i];
      while (j < other.keys.length && other.keys[j] < a) j++;
      if (j < other.keys.length && other.keys[j] === a) {
        const c = andNot(this.containers[i], other.containers[j]);
        if (c !== null) {
          keys.push(a);
          containers.push(c);
        }
      } else {
        keys.push(a);
        containers.push(this.containers[i]);
      }
    }
    return new RoaringBitmap(keys, containers);
  }

  /** Union of many bitmaps, OR-ing each key into a single scratch buffer. */
  static orMany(bitmaps) {
    if (bitmaps.length === 0) return new RoaringBitmap();
    if (bitmaps.length === 1) return bitmaps[0];
    const byKey = new Map();
    for (const bm of bitmaps) {
      for (let i = 0; i < bm.keys.length; i++) {
        const list = byKey.get(bm.keys[i]);
        if (list) list.push(bm.containers[i]);
        else byKey.set(bm.keys[i], [bm.containers[i]]);
      }
    }
    const keys = [...byKey.keys()].sort((a, b) => a - b);
    const containers = keys.map((key) => {
      const list = byKey.get(key);
      if (list.length === 1) return list[0];
      if (list.length === 2) return or(list[0], list[1]);
      const words = new Uint32Array(WORDS);
      for (const c of list) {
        if (c.words !== undefined) {
          for (let i = 0; i < WORDS; i++) words[i] |= c.words[i];
        } else {
          setBits(words, c.values);
        }
      }
      const card = countWords(words);
      return card <= ARRAY_MAX ? wordsToArray(words, card) : new BitmapContainer(words, card);
    });
    return new RoaringBitmap(keys, containers);
  }

  /** Intersection of many bitmaps, smallest first so it shrinks fast. */
  static andMany(bitmaps) {
    if (bitmaps.length === 0) throw new Error("andMany needs at least one bitmap");
    const sorted = [...bitmaps].sort((a, b) => a.size - b.size);
    let acc = sorted[0];
    for (let i = 1; i < sorted.length && !acc.isEmpty(); i++) acc = acc.and(sorted[i]);
    return acc;
  }

  forEach(fn) {
    for (let i = 0; i < this.keys.length; i++) {
      const base = this.keys[i] << 16 >>> 0;
      const c = this.containers[i];
      if (c.words === undefined) {
        const v = c.values;
        for (let k = 0; k < v.length; k++) fn(base + v[k]);
      } else {
        const words = c.words;
        for (let w = 0; w < WORDS; w++) {
          let x = words[w];
          while (x !== 0) {
            const t = x & -x;
            fn(base + (w << 5) + (31 - Math.clz32(t)));
            x ^= t;
          }
        }
      }
    }
  }

  toArray() {
    const out = new Uint32Array(this.size);
    let k = 0;
    this.forEach((v) => {
      out[k++] = v;
    });
    return out;
  }

  /** Ids at ranks [offset, offset + limit) in ascending order (pagination). */
  slice(offset, limit) {
    const out = [];
    let skip = offset;
    for (let i = 0; i < this.keys.length && out.length < limit; i++) {
      const c = this.containers[i];
      if (skip >= c.size) {
        skip -= c.size; // skip a whole container without touching it
        continue;
      }
      const base = this.keys[i] << 16 >>> 0;
      if (c.words === undefined) {
        const v = c.values;
        for (let k = skip; k < v.length && out.length < limit; k++) out.push(base + v[k]);
      } else {
        const words = c.words;
        for (let w = 0; w < WORDS && out.length < limit; w++) {
          let x = words[w];
          while (x !== 0 && out.length < limit) {
            const t = x & -x;
            if (skip > 0) skip--;
            else out.push(base + (w << 5) + (31 - Math.clz32(t)));
            x ^= t;
          }
        }
      }
      skip = 0;
    }
    return out;
  }

  // ---------------------------------------------------------- serialization
  //
  // Layout (little-endian):
  //   u32 containerCount
  //   containerCount x { u16 key, u16 type (1 = array, 2 = bitmap), u32 cardinality }
  //   payloads in the same order, each starting 4-byte aligned:
  //     array:  cardinality deltas (v[i] - v[i-1]) as LEB128 varints, zero-padded
  //     bitmap: 2048 x u32
  //
  // Sorted uint16 values barely compress with gzip, but their gaps are small
  // numbers: delta + varint halves the gzipped size of array containers.

  serialize() {
    const n = this.keys.length;
    const payloads = this.containers.map((c) => {
      if (c.words !== undefined) return new Uint8Array(c.words.buffer, c.words.byteOffset, c.words.byteLength);
      const v = c.values;
      const out = new Uint8Array(v.length * 3);
      let k = 0;
      let prev = 0;
      for (let i = 0; i < v.length; i++) {
        let d = v[i] - prev;
        prev = v[i];
        while (d >= 0x80) {
          out[k++] = (d & 0x7f) | 0x80;
          d >>>= 7;
        }
        out[k++] = d;
      }
      return out.subarray(0, k);
    });
    let size = 4 + 8 * n;
    for (const p of payloads) size += (p.length + 3) & ~3;
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    view.setUint32(0, n, true);
    let pos = 4;
    for (let i = 0; i < n; i++) {
      const c = this.containers[i];
      view.setUint16(pos, this.keys[i], true);
      view.setUint16(pos + 2, c.words === undefined ? 1 : 2, true);
      view.setUint32(pos + 4, c.size, true);
      pos += 8;
    }
    for (const p of payloads) {
      out.set(p, pos);
      pos += (p.length + 3) & ~3;
    }
    return out;
  }

  /**
   * Reads a bitmap written by serialize(). Bitmap containers are zero-copy
   * views into `buffer` (safe: bitmaps are immutable); arrays are decoded.
   */
  static deserialize(buffer, byteOffset = 0) {
    if (byteOffset % 4 !== 0) {
      throw new Error("serialized bitmaps must start at a 4-byte aligned offset");
    }
    const view = new DataView(buffer, byteOffset);
    const bytes = new Uint8Array(buffer, byteOffset);
    const n = view.getUint32(0, true);
    const keys = new Array(n);
    const types = new Array(n);
    const cards = new Array(n);
    let pos = 4;
    for (let i = 0; i < n; i++) {
      keys[i] = view.getUint16(pos, true);
      types[i] = view.getUint16(pos + 2, true);
      cards[i] = view.getUint32(pos + 4, true);
      pos += 8;
    }
    const containers = new Array(n);
    for (let i = 0; i < n; i++) {
      if (types[i] === 1) {
        const values = new Uint16Array(cards[i]);
        let prev = 0;
        let p = pos;
        for (let k = 0; k < values.length; k++) {
          let d = 0;
          let shift = 0;
          let b;
          do {
            b = bytes[p++];
            d |= (b & 0x7f) << shift;
            shift += 7;
          } while (b & 0x80);
          prev += d;
          values[k] = prev;
        }
        containers[i] = new ArrayContainer(values);
        pos = (p + 3) & ~3;
      } else {
        containers[i] = new BitmapContainer(new Uint32Array(buffer, byteOffset + pos, WORDS), cards[i]);
        pos += WORDS * 4;
      }
    }
    return new RoaringBitmap(keys, containers);
  }

}
