import { test } from "node:test";
import assert from "node:assert/strict";
import { RoaringBitmap } from "../src/roaring.js";

// Deterministic PRNG so failures are reproducible.
function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Random sets mixing sparse and dense regions across several 16-bit keys,
// so array/array, array/bitmap and bitmap/bitmap paths are all exercised.
function randomSet(rand) {
  const set = new Set();
  const keys = 1 + Math.floor(rand() * 4);
  for (let k = 0; k < keys; k++) {
    const key = Math.floor(rand() * 5);
    const density = [0.001, 0.02, 0.06, 0.3, 0.9][Math.floor(rand() * 5)];
    const n = Math.floor(65536 * density * rand());
    for (let i = 0; i < n; i++) set.add(key * 65536 + Math.floor(rand() * 65536));
  }
  return set;
}

const sorted = (set) => [...set].sort((a, b) => a - b);
const arr = (bm) => Array.from(bm.toArray());

test("from / has / size / toArray", () => {
  const rand = mulberry32(1);
  for (let t = 0; t < 30; t++) {
    const s = randomSet(rand);
    const bm = RoaringBitmap.from(s);
    assert.equal(bm.size, s.size);
    assert.deepEqual(arr(bm), sorted(s));
    for (let i = 0; i < 200; i++) {
      const x = Math.floor(rand() * 5 * 65536);
      assert.equal(bm.has(x), s.has(x));
    }
  }
});

test("and / or / andNot / andCardinality match Set semantics", () => {
  const rand = mulberry32(2);
  for (let t = 0; t < 60; t++) {
    const sa = randomSet(rand);
    const sb = randomSet(rand);
    const a = RoaringBitmap.from(sa);
    const b = RoaringBitmap.from(sb);
    const inter = sorted(new Set([...sa].filter((x) => sb.has(x))));
    const union = sorted(new Set([...sa, ...sb]));
    const diff = sorted(new Set([...sa].filter((x) => !sb.has(x))));
    assert.deepEqual(arr(a.and(b)), inter, "and");
    assert.equal(a.andCardinality(b), inter.length, "andCardinality");
    assert.deepEqual(arr(a.or(b)), union, "or");
    assert.deepEqual(arr(a.andNot(b)), diff, "andNot");
    // results must keep the container invariant (array <= 4096 < bitmap)
    for (const bm of [a.and(b), a.or(b), a.andNot(b)]) {
      for (const c of bm.containers) {
        assert.ok(c.size > 0, "no empty containers");
        if (c.words === undefined) assert.ok(c.size <= 4096);
        else assert.ok(c.size > 4096);
      }
    }
    // inputs are never mutated
    assert.deepEqual(arr(a), sorted(sa));
    assert.deepEqual(arr(b), sorted(sb));
  }
});

test("orMany / andMany", () => {
  const rand = mulberry32(3);
  for (let t = 0; t < 20; t++) {
    const sets = Array.from({ length: 2 + Math.floor(rand() * 6) }, () => randomSet(rand));
    const bms = sets.map((s) => RoaringBitmap.from(s));
    const union = new Set(sets.flatMap((s) => [...s]));
    assert.deepEqual(arr(RoaringBitmap.orMany(bms)), sorted(union));
    const inter = sets.reduce((acc, s) => new Set([...acc].filter((x) => s.has(x))));
    assert.deepEqual(arr(RoaringBitmap.andMany(bms)), sorted(inter));
  }
});

test("slice paginates in ascending order", () => {
  const rand = mulberry32(4);
  for (let t = 0; t < 20; t++) {
    const s = sorted(randomSet(rand));
    const bm = RoaringBitmap.fromSorted(s);
    for (let i = 0; i < 10; i++) {
      const offset = Math.floor(rand() * (s.length + 10));
      const limit = 1 + Math.floor(rand() * 50);
      assert.deepEqual(bm.slice(offset, limit), s.slice(offset, offset + limit));
    }
  }
});

test("serialize / deserialize round-trip at an aligned offset", () => {
  const rand = mulberry32(5);
  for (let t = 0; t < 20; t++) {
    const s = randomSet(rand);
    const bm = RoaringBitmap.from(s);
    const bytes = bm.serialize();
    const buf = new Uint8Array(bytes.length + 8);
    buf.set(bytes, 8);
    const back = RoaringBitmap.deserialize(buf.buffer, 8);
    assert.deepEqual(arr(back), sorted(s));
  }
});

test("edge cases", () => {
  const empty = new RoaringBitmap();
  const full = RoaringBitmap.range(70000);
  assert.equal(empty.size, 0);
  assert.equal(full.size, 70000);
  assert.equal(full.and(empty).size, 0);
  assert.equal(full.or(empty).size, 70000);
  assert.equal(full.andNot(full).size, 0);
  assert.deepEqual(full.slice(69998, 10), [69998, 69999]);
  const big = RoaringBitmap.from([0, 4294967295, 65535, 65536]);
  assert.deepEqual(arr(big), [0, 65535, 65536, 4294967295]);
  assert.ok(big.has(4294967295));
});
