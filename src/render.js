// Renders Liquid templates while recording every piece of data they read.
//
// Each entity handed to a template (a car, the site config, the label tables)
// is wrapped in a Proxy. LiquidJS checks a property with hasOwnProperty and
// then reads it, so both traps record "<entity>\t<field>" — including fields
// that do not exist yet, e.g. `{% if car.status == "sold" %}` before any car
// has a status. A condition that was evaluated is a dependency even when its
// branch did not render, which makes the recorded set complete for that output.

import { upFrom } from "../scripts/release.js";
import { cardHtml } from "./card.js";
import { Liquid } from "liquidjs";
import { thumbHashToDataURL } from "thumbhash";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const IGNORED = new Set(["next", "toLiquid", "toValue", "liquidMethodMissing", "then", "constructor", "size", "first", "last"]);
const num = new Intl.NumberFormat("en");
const eur = new Intl.NumberFormat("en", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });

/** Template files a root template pulls in through layout/render/include (static scan). */
export function templateClosure(root, name, seen = new Set()) {
  const file = name.endsWith(".liquid") ? name : `${name}.liquid`;
  if (seen.has(file)) return seen;
  seen.add(file);
  const source = readFileSync(join(root, file), "utf8");
  for (const m of source.matchAll(/\{%-?\s*(?:layout|render|include)\s+["']([^"']+)["']/g)) templateClosure(root, m[1], seen);
  return seen;
}

/**
 * root: the templates directory (of a release). siteUrl: the site's base URL.
 * channel: { name, prefix, noindex } — pages are published under prefix, while
 * data and photos live at the site root and are shared by every channel.
 */
export function createRenderer({ root = "templates", manifest, site, siteUrl, image, channel = { name: "production", prefix: "" }, assets }) {
  const liquid = new Liquid({ root, extname: ".liquid", cache: true, strictFilters: true });
  let reads = null; // the Set being filled by the render in progress (renders are synchronous)
  const record = (entity, field) => {
    if (reads && typeof field === "string" && !IGNORED.has(field)) reads.add(`${entity}\t${field}`);
  };
  const track = (entity, obj) => new Proxy(obj, {
    get(target, key, receiver) {
      record(entity, key);
      return Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      record(entity, key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });

  const labelMaps = new Map(manifest.facets.map((f) => [f.field, new Map(f.values.map((v) => [f.parent ? v.key.split("|")[1] : v.key, v.label]))]));

  const label = (raw, field) => {
    record("labels", field); // label tables are data too
    return labelMaps.get(field)?.get(String(raw)) ?? String(raw ?? "");
  };
  liquid.registerFilter("label", label);
  liquid.registerFilter("cards_html", (entries, root, dataRoot = root) => entries.map(({ car, id }, i) => cardHtml(
    track(`car:${car.id}`, car), id, { image, label: (field, raw) => label(raw, field),
      root, dataRoot, eager: i < 3, link: manifest.pages !== false }
  )).join(""));
  liquid.registerFilter("eur", (v) => eur.format(v));
  liquid.registerFilter("num", (v) => num.format(v));
  liquid.registerFilter("km", (v) => `${num.format(v)} km`);
  liquid.registerFilter("reg_date", (v) => String(v).split("-").reverse().join("/"));
  liquid.registerFilter("yesno", (v) => (v ? "Yes" : "No"));
  liquid.registerFilter("json", (v) => JSON.stringify(v ?? null).replace(/</g, "\\u003c"));
  liquid.registerFilter("thumb_url", (b64) => thumbHashToDataURL(Buffer.from(String(b64), "base64")));
  liquid.registerFilter("image_path", (id) => image.path.replace("{id}", id));
  liquid.registerFilter("results_url", (base, ...pairs) => {
    const params = new URLSearchParams();
    for (let i = 0; i + 1 < pairs.length; i += 2) params.append(pairs[i], pairs[i + 1]);
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  });

  const closures = new Map();
  const templatesOf = (name) => {
    if (!closures.has(name)) closures.set(name, [...templateClosure(root, name)]);
    return closures.get(name);
  };

  function render(template, context) {
    reads = new Set();
    try {
      const html = liquid.renderFileSync(template, context);
      return { html, reads, templates: templatesOf(template) };
    } finally {
      reads = null;
    }
  }

  // paths: `root` leads to the channel's pages and code, `data_root` to the
  // shared data and photos; URLs likewise (site_url / data_url)
  const prefix = channel.prefix ?? "";
  const up = upFrom(prefix);
  // first-party analytics (site-analytics): on when the environment names a server
  const analytics = process.env.ANALYTICS_URL
    ? { url: process.env.ANALYTICS_URL.replace(/\/$/, ""), site: process.env.ANALYTICS_SITE ?? "", key: process.env.ANALYTICS_KEY ?? "",
        consent: process.env.ANALYTICS_CONSENT === "implied" ? "implied" : "required" }
    : null;
  const common = {
    analytics,
    site: track("site", site), site_url: `${siteUrl}/${prefix}`.replace(/\/$/, ""), data_url: siteUrl, image,
    assets: assets ?? manifest.assets ?? { app: "app.js", css: "styles.css" },
    channel: { name: channel.name, noindex: Boolean(channel.noindex) },
  };

  return {
    renderHome: (records) => render("index", {
      ...common, root: "", data_root: up, home: "./",
      entries: records.slice(0, manifest.pageSize).map((car, id) => ({ car, id })),
      // files the page will need right away, so the browser can start them with the HTML
      preload: [manifest.core.file, manifest.delta?.file, manifest.deleted?.file].filter(Boolean),
      item_name: records.length === 1 ? (manifest.itemName?.one ?? "item") : (manifest.itemName?.other ?? "items"),
    }),
    renderCar: (car) => {
      const tracked = track(`car:${car.id}`, car);
      const view = analytics && { id: String(car.id), label: tracked.title, price: tracked.price_eur,
        attrs: { make: tracked.make, model: `${tracked.make}|${tracked.model}`, body_type: tracked.body_type, fuel: tracked.fuel } };
      return render("car", { ...common, car: tracked, sa_view: view, root: "../", data_root: `../${up}`, home: "../" });
    },
  };
}
