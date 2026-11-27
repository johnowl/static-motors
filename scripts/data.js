// Loads the catalog exactly as the build sees it (shared by build and update).

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function loadThumbs(schema) {
  const thumbs = new Map();
  const dir = schema.image?.dir ? resolve(schema.image.dir) : null;
  if (dir && existsSync(join(dir, "thumbs.tsv"))) {
    for (const line of readFileSync(join(dir, "thumbs.tsv"), "utf8").split("\n")) {
      const [id, hash] = line.split("\t");
      if (hash) thumbs.set(Number(id), hash);
    }
  }
  return thumbs;
}

/** Records with photo previews, ordered newest listing first (= doc id order). */
export function loadRecords(input, schema) {
  const records = readFileSync(input, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  records.sort((a, b) => (a.listed_at < b.listed_at ? 1 : a.listed_at > b.listed_at ? -1 : b.id - a.id));
  const thumbs = loadThumbs(schema);
  for (const r of records) r.thumb = thumbs.get(r.id) ?? null;
  return { records, thumbs };
}

export const siteData = (schema, count) => ({ name: schema.name, count });
