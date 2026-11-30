// Static map from a record field to the index parts it feeds (from the schema).
// Pages are found dynamically (dependency index); index parts are declared.

export function partsFor(schema, field) {
  const parts = [];
  if (field === "status") parts.push("all index parts (remove the car)", "sitemap");
  for (const f of schema.facets) if (f.field === field) parts.push(`facet:${f.parent ?? f.field}`);
  for (const f of schema.flags ?? []) if (f.field === field) parts.push(`flag:${field}`);
  for (const r of schema.ranges ?? []) if ((r.source ?? r.field) === field) parts.push(`range:${r.field}`);
  for (const s of schema.sorts ?? []) if (s.field === field) parts.push(`sort:${field}`);
  if (schema.search?.text?.includes(field) || schema.search?.facets?.includes(field)) parts.push("search");
  if (field === "listed_at") parts.push("doc order (newest first)", "sitemap");
  return [...new Set(parts)];
}
