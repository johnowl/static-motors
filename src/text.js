// Text normalization shared by the indexer (Node) and the browser, so a query
// is always tokenized exactly like the indexed text.

/** Lowercase, strip accents (Škoda → skoda, Citroën → citroen). */
export function normalize(text) {
  return String(text)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/[øœæ]/g, (c) => ({ ø: "o", œ: "oe", æ: "ae" })[c]);
}

/**
 * Tokens for indexing. Each whitespace-separated word contributes its
 * alphanumeric parts and, if it had punctuation, the joined form too:
 * "C-HR" → c, hr, chr · "ID.3" → id, 3, id3 · "2.0" → 2, 0, 20.
 */
export function indexTokens(text) {
  const out = new Set();
  for (const word of normalize(text).split(/\s+/)) {
    const parts = word.split(/[^a-z0-9]+/).filter(Boolean);
    for (const p of parts) out.add(p);
    if (parts.length > 1) out.add(parts.join(""));
  }
  return [...out];
}

/**
 * Tokens for a query: one per word, punctuation removed ("c-hr" → chr), so it
 * matches the joined form above. The last word is a prefix while typing
 * (unless the query ends with a space).
 */
export function queryTokens(query) {
  const tokens = normalize(query)
    .split(/\s+/)
    .map((w) => w.replace(/[^a-z0-9]+/g, ""))
    .filter(Boolean);
  return { tokens, lastIsPrefix: tokens.length > 0 && !/\s$/.test(query) };
}

/** Edits allowed for a typo, by token length. */
export function maxEdits(length) {
  return length < 4 ? 0 : length < 8 ? 1 : 2;
}

/**
 * Optimal string alignment distance (Levenshtein + adjacent transpositions),
 * giving up early once it is certainly above `max`.
 */
export function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

/** Tokens for an enum key such as "plugin_hybrid" → plugin, hybrid, pluginhybrid. */
export function keyTokens(key) {
  if (!/^[a-z0-9_]+$/.test(key)) return [];
  const parts = key.split("_").filter(Boolean);
  return parts.length > 1 ? [...parts, parts.join("")] : parts;
}
