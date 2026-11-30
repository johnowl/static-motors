// Reverse dependency index: which output files read which data.
//
// Recording (entity, field) → outputs for every read would be ~40 edges per
// car page. Instead the index keeps two dimensions, both as Roaring bitmaps
// over output ids:
//
//   entity  "car:1000042"     → outputs that read anything from that car
//   field   "car.price_eur"   → outputs that read that field of any car
//
// outputs to rebuild for "price of car X changed" = entity[X] ∩ field[car.price_eur]
//
// The intersection may include an output that read X.color and Y.price (a
// harmless extra rebuild) but never misses one, so it is a safe
// over-approximation. A hash per output then gives "early cutoff": rebuilt
// files whose bytes did not change are not published.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { RoaringBitmap } from "./roaring.js";

export const hashOf = (content) => createHash("sha1").update(content).digest("hex").slice(0, 16);
const typeOf = (entity) => entity.split(":")[0];

export class DepsIndex {
  constructor() {
    this.outputs = []; // { path, template, hash }
    this.byPath = new Map();
    this.entities = new Map(); // entity → output ids (sorted array while building)
    this.fields = new Map(); // "type.field" → output ids
    this.templates = new Map(); // template file → output ids
  }

  static push(map, key, id) {
    const list = map.get(key);
    if (!list) map.set(key, [id]);
    else if (list[list.length - 1] !== id) list.push(id);
  }

  /** Records one rendered output. Must be called in increasing output order. */
  add(path, template, { reads, templates }, content) {
    const id = this.outputs.length;
    this.outputs.push({ path, template, hash: hashOf(content) });
    this.byPath.set(path, id);
    for (const r of reads) {
      const [entity, field] = r.split("\t");
      DepsIndex.push(this.entities, entity, id);
      DepsIndex.push(this.fields, `${typeOf(entity)}.${field}`, id);
    }
    for (const t of templates) DepsIndex.push(this.templates, t, id);
    return id;
  }

  // ------------------------------------------------------------ queries

  bitmap(map, key) {
    const v = map.get(key);
    if (!v) return new RoaringBitmap();
    if (v instanceof RoaringBitmap) return v;
    const bm = RoaringBitmap.fromSorted(v);
    map.set(key, bm);
    return bm;
  }

  /**
   * changes: [{ entity: "car:1000042", fields: ["price_eur", …] }]
   * → RoaringBitmap of output ids that must be re-rendered.
   */
  affected(changes) {
    const parts = [];
    for (const { entity, fields } of changes) {
      const readers = this.bitmap(this.entities, entity);
      if (readers.isEmpty()) continue;
      const type = typeOf(entity);
      const byField = RoaringBitmap.orMany(fields.map((f) => this.bitmap(this.fields, `${type}.${f}`)));
      parts.push(readers.and(byField));
    }
    return RoaringBitmap.orMany(parts);
  }

  /** Outputs that used a template file (a template edit rebuilds exactly these). */
  usersOfTemplate(file) {
    return this.bitmap(this.templates, file);
  }

  // ------------------------------------------- incremental maintenance

  /** Appends a new output (e.g. a page for a new car); its reads are set with replaceReads. */
  appendOutput(path, template, content) {
    const id = this.outputs.length;
    this.outputs.push({ path, template, hash: hashOf(content) });
    this.byPath.set(path, id);
    return id;
  }

  /**
   * Re-rendered outputs may read different data now (a new branch of an `if`),
   * so their old edges are dropped from every bitmap and the new ones added.
   * pages: Map(outputId → { reads, templates })
   */
  replaceReads(pages) {
    if (pages.size === 0) return;
    const ids = RoaringBitmap.fromSorted([...pages.keys()].sort((a, b) => a - b));
    for (const section of ["entities", "fields", "templates"]) {
      for (const [key] of this[section]) {
        const bm = this.bitmap(this[section], key);
        if (bm.andCardinality(ids) > 0) this[section].set(key, bm.andNot(ids));
      }
    }
    const add = (section, key, one) => this[section].set(key, this.bitmap(this[section], key).or(one));
    for (const [id, { reads, templates }] of pages) {
      const one = RoaringBitmap.fromSorted([id]);
      for (const r of reads) {
        const [entity, field] = r.split("\t");
        add("entities", entity, one);
        add("fields", `${typeOf(entity)}.${field}`, one);
      }
      for (const t of templates) add("templates", t, one);
    }
  }

  /** What one output read: entities, "type.field" keys and template files. */
  readsOf(outputId) {
    const result = {};
    for (const section of ["entities", "fields", "templates"]) {
      result[section] = [];
      for (const [key] of this[section]) if (this.bitmap(this[section], key).has(outputId)) result[section].push(key);
    }
    return result;
  }

  // ------------------------------------------------------ persistence
  //
  // state/deps/outputs.tsv   id → path, template, hash
  // state/deps/index.bin     JSON header + Roaring bitmaps for entities, fields, templates

  save(dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "outputs.tsv"), this.outputs.map((o, i) => `${i}\t${o.path}\t${o.template}\t${o.hash}`).join("\n") + "\n");
    const header = { entities: {}, fields: {}, templates: {} };
    const parts = [];
    let off = 0;
    for (const section of ["entities", "fields", "templates"]) {
      for (const key of this[section].keys()) {
        const bytes = this.bitmap(this[section], key).serialize();
        header[section][key] = off;
        parts.push(bytes);
        off += bytes.length; // serialize() output is already a multiple of 4
      }
    }
    const json = new TextEncoder().encode(JSON.stringify(header));
    const pad = (4 - ((4 + json.length) % 4)) % 4;
    const out = new Uint8Array(4 + json.length + pad + off);
    new DataView(out.buffer).setUint32(0, json.length, true);
    out.set(json, 4);
    let pos = 4 + json.length + pad;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.length;
    }
    writeFileSync(join(dir, "index.bin"), out);
    return { outputs: this.outputs.length, entities: this.entities.size, fields: this.fields.size, templates: this.templates.size, bytes: out.length };
  }

  static load(dir) {
    const deps = new DepsIndex();
    for (const line of readFileSync(join(dir, "outputs.tsv"), "utf8").split("\n")) {
      if (!line) continue;
      const [id, path, template, hash] = line.split("\t");
      deps.outputs[Number(id)] = { path, template, hash };
      deps.byPath.set(path, Number(id));
    }
    const file = readFileSync(join(dir, "index.bin"));
    const buf = file.buffer.slice(file.byteOffset, file.byteOffset + file.length);
    const len = new DataView(buf).getUint32(0, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len)));
    const base = 4 + len + ((4 - ((4 + len) % 4)) % 4);
    for (const section of ["entities", "fields", "templates"]) {
      for (const [key, off] of Object.entries(header[section])) {
        deps[section].set(key, RoaringBitmap.deserialize(buf, base + off));
      }
    }
    return deps;
  }
}
