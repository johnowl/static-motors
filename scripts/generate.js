// Generates a deterministic, realistic-looking synthetic car catalog as JSONL.
//
//   node scripts/generate.js --count 100000 --seed 42 --out data/cars.jsonl

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { BODY, COLORS, COUNTRIES, DEALER_PATTERNS, FEATURES, FUEL, MAKES, TIER_LEVEL } from "./catalog.js";

const TODAY = new Date(Date.UTC(2026, 10, 27)); // fixed "today" keeps the data reproducible
const NOW_YEAR = 2026 + 10 / 12;

export function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createGenerator(seed = 42) {
  const rand = mulberry32(seed);
  const chance = (p) => rand() < p;
  const between = (a, b) => a + (b - a) * rand();
  const int = (a, b) => Math.floor(between(a, b + 1));
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const gauss = () => {
    const u = 1 - rand();
    const v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const weighted = (items, weightOf) => {
    let total = 0;
    for (const it of items) total += Math.max(0, weightOf(it));
    let r = rand() * total;
    for (const it of items) {
      r -= Math.max(0, weightOf(it));
      if (r <= 0) return it;
    }
    return items[items.length - 1];
  };

  // Pre-build dealers: about one per 4,000 inhabitants of each city.
  const dealers = [];
  for (const country of COUNTRIES) {
    const names = DEALER_PATTERNS[country.code];
    for (const [city, pop] of country.cities) {
      const n = Math.max(3, Math.round(pop * 25));
      for (let i = 0; i < n; i++) {
        const name = pick(names.patterns).replace("{s}", pick(names.surnames)).replace("{c}", city);
        dealers.push({ name, city, country: country.code, size: 0.3 + rand() ** 3 * 5 });
      }
    }
  }
  const dealersByCountry = Object.groupBy
    ? Object.groupBy(dealers, (d) => d.country)
    : dealers.reduce((acc, d) => ((acc[d.country] ||= []).push(d), acc), {});

  // Model weights are relative within a make; the make weight sets its market share.
  const models = MAKES.flatMap((make) => {
    const total = make.models.reduce((sum, m) => sum + m.weight, 0);
    return make.models.map((model) => ({ make, model, share: (make.weight * model.weight) / total }));
  });

  function fuelWeight(code, year, body, onlyOption) {
    if (onlyOption) return 1;
    switch (code) {
      case "p": return 1;
      case "d": return (year < 2018 ? 0.9 : 0.35) * (body === "n" || body === "k" ? 4 : 1);
      case "h": return year >= 2012 ? 0.15 + 0.04 * (year - 2012) : 0;
      case "ph": return year >= 2016 ? 0.05 + 0.025 * (year - 2016) : 0;
      case "e": return year >= 2014 ? 0.04 * (year - 2013) : 0;
      case "l": return 0.18;
      case "c": return 0.1;
      default: return 0;
    }
  }

  function engineCc(fuel, hp) {
    if (fuel === "electric") return null;
    const table = fuel === "diesel"
      ? [[100, 1461], [130, 1598], [200, 1968], [260, 2143], [Infinity, 2993]]
      : [[75, 999], [100, 1197], [130, 1395], [160, 1498], [200, 1598], [270, 1984], [350, 2995], [450, 3982], [650, 3996], [Infinity, 6498]];
    return table.find(([max]) => hp < max)[1];
  }

  return function generate(index) {
    // ---- country / seller
    const country = weighted(COUNTRIES, (c) => c.weight);
    const seller_type = chance(0.72) ? "dealer" : "private";

    // ---- make / model (local brands are more common in their home market)
    const { make, model } = weighted(models, ({ make, share }) => share * (make.origin === country.code ? 1.8 : 1));

    // ---- condition and first registration
    const canBeNew = model.yearTo >= 2026 && seller_type === "dealer";
    let condition = "used";
    if (canBeNew) {
      const r = rand();
      condition = r < 0.07 ? "new" : r < 0.1 ? "demo" : r < 0.13 ? "pre_registered" : "used";
    }
    let year;
    let month;
    if (condition === "used") {
      const years = [];
      for (let y = model.yearFrom; y <= Math.min(model.yearTo, 2026); y++) years.push(y);
      year = weighted(years, (y) => Math.exp(-((y - 2019.5) ** 2) / (2 * 4.5 ** 2)) * (y === 2026 ? 0.3 : 1));
      month = year === 2026 ? int(1, 9) : int(1, 12);
    } else {
      year = condition === "new" ? 2026 : chance(0.6) ? 2026 : 2025;
      month = year === 2026 ? int(1, 10) : int(6, 12);
    }
    const age = Math.max(0, NOW_YEAR - (year + (month - 1) / 12));

    // ---- body, fuel, power
    const bodyCode = weighted(model.bodies, (b) => (b === model.bodies[0] ? 1 : 0.45));
    const fuelCode = weighted(model.fuels, (f) => fuelWeight(f, year, bodyCode, model.fuels.length === 1));
    const fuel = FUEL[fuelCode];
    const body_type = BODY[bodyCode];
    const hpPos = rand() ** 1.8;
    const power_hp = Math.round(model.hpMin + (model.hpMax - model.hpMin) * hpPos);
    const power_kw = Math.round(power_hp * 0.7355);
    const engine_cc = engineCc(fuel, power_hp);
    const tier = TIER_LEVEL[make.tier];

    // ---- transmission, gears, drivetrain
    let transmission;
    if (fuel === "electric" || fuel === "hybrid") transmission = "automatic";
    else {
      const pAuto = clamp(0.1 + tier * 0.7 + (year - 2010) * 0.02 + (power_hp > 250 ? 0.35 : 0), 0.05, 0.98);
      transmission = chance(pAuto) ? (chance(0.05) ? "semi_automatic" : "automatic") : "manual";
    }
    const gears = fuel === "electric" ? 1
      : transmission === "manual" ? (power_hp < 90 && chance(0.6) ? 5 : 6)
      : year < 2012 ? pick([5, 6, 7]) : pick([6, 7, 8, 8, 9]);
    let drivetrain;
    if (make.drive === "a") drivetrain = chance(0.9) ? "awd" : "fwd";
    else {
      const pAwd = (body_type === "suv" ? 0.3 : 0.06) + (power_hp > 300 ? 0.35 : 0) + (make.drive === "r" ? 0.15 : 0);
      drivetrain = chance(pAwd) ? "awd" : make.drive === "r" ? "rwd" : "fwd";
    }

    // ---- doors / seats
    const doors = { sedan: 4, estate: 5, suv: 5, coupe: 2, convertible: 2, van: chance(0.7) ? 5 : 4, pickup: 4 }[body_type]
      ?? (chance(year < 2015 ? 0.25 : 0.08) ? 3 : 5);
    const seats = body_type === "coupe" ? (make.tier === "sports" ? 2 : 4)
      : body_type === "convertible" ? (make.tier === "sports" || model.name === "Z4" || model.name === "MX-5" ? 2 : 4)
      : body_type === "van" ? pick([5, 5, 7, 7, 8, 3])
      : body_type === "suv" && model.basePrice > 45000 && chance(0.25) ? 7
      : 5;

    // ---- colors & interior
    const color = weighted(COLORS, (c) => c[1])[0];
    const metallic = chance(color === "white" ? 0.3 : color === "black" ? 0.55 : 0.7);
    const interior = weighted(
      [["cloth", 1 - tier * 0.7], ["part_leather", 0.25 + tier * 0.2], ["leather", 0.05 + tier * 0.6], ["alcantara", 0.02 + tier * 0.08]],
      (x) => x[1],
    )[0];

    // ---- energy and emissions
    const ageFactor = 1 + Math.max(0, 2020 - year) * 0.015;
    let consumption_l_100km = null;
    let co2_g_km = 0;
    let battery_kwh = null;
    let range_km = null;
    if (fuel === "electric") {
      battery_kwh = Math.round(clamp(35 + (model.basePrice - 30000) / 1400 + hpPos * 15 + (year - 2020) * 2, 22, 110));
      range_km = Math.round(battery_kwh * between(5.6, 6.8) * (year < 2019 ? 0.85 : 1));
    } else {
      const base = { petrol: 4.3 + power_hp / 70, diesel: 3.4 + power_hp / 95, hybrid: 3.7 + power_hp / 120,
        plugin_hybrid: 1.1 + power_hp / 450, lpg: (4.3 + power_hp / 70) * 1.25, cng: 3.3 + power_hp / 90 }[fuel];
      consumption_l_100km = Math.round(base * ageFactor * between(0.92, 1.08) * 10) / 10;
      const factor = { petrol: 23.7, diesel: 26.4, hybrid: 23.7, plugin_hybrid: 23.7, lpg: 16.5, cng: 27 }[fuel];
      co2_g_km = Math.round(consumption_l_100km * factor);
      if (fuel === "plugin_hybrid") {
        battery_kwh = Math.round(between(10, 25));
        range_km = Math.round(battery_kwh * between(3.5, 4.5));
      }
    }
    const emission_class = fuel === "electric" ? null
      : year <= 2008 ? "euro4" : year <= 2014 ? "euro5" : year <= 2017 ? "euro6" : year <= 2019 ? "euro6d_temp" : "euro6d";

    // ---- usage and history
    let mileage_km;
    if (condition === "new") mileage_km = int(0, 50);
    else if (condition !== "used") mileage_km = int(10, 9000);
    else mileage_km = Math.max(100, Math.round(age * clamp(14000 + gauss() * 5500, 3000, 40000) / 100) * 100);
    const previous_owners = condition === "new" ? 0
      : condition !== "used" ? 1
      : age < 3 ? (chance(0.9) ? 1 : 2)
      : Math.min(6, 1 + Math.floor((age / 5) * rand() * 2.2));
    const accident_free = chance(clamp(0.97 - age * 0.012, 0.75, 0.98));
    const full_service_history = condition !== "used" ? true : chance(clamp(0.85 - age * 0.025, 0.3, 0.9));
    const non_smoker = chance(0.72);
    const warranty_months = condition === "new" ? pick([24, 36, 36, 60])
      : condition !== "used" ? pick([24, 36])
      : seller_type === "dealer" ? (age < 5 ? pick([12, 12, 24, 0]) : pick([0, 12, 12]))
      : 0;

    // ---- equipment
    const features = [];
    for (const [key, base, perYear, perTier, applies] of FEATURES) {
      const ctx = { year, seats, body_type, fuel };
      if (applies && !applies(ctx)) continue;
      const p = clamp(base + perYear * (year - 2015) + perTier * tier, 0.01, 0.97);
      if (chance(p)) features.push(key);
    }

    // ---- price
    const bodyFactor = { convertible: 1.1, estate: 1.04, coupe: 1.05 }[body_type] ?? 1;
    const listPrice = model.basePrice * (1 + 1.3 * hpPos) * bodyFactor * (1 + features.length * 0.006)
      * (1 - 0.012 * (2026 - year)); // older model years were cheaper when new
    const retention = { sports: 0.93, luxury: 0.85, premium: 0.87, mainstream: 0.88, budget: 0.88 }[make.tier];
    let market;
    if (condition === "new") market = listPrice * between(0.9, 1);
    else if (condition !== "used") market = listPrice * between(0.78, 0.88);
    else {
      const expectedKm = Math.max(1, age * 14000);
      const kmFactor = clamp(1 - 0.12 * ((mileage_km - expectedKm) / 50000), 0.65, 1.15);
      market = listPrice * 0.8 * retention ** Math.max(0, age - 1) * kmFactor
        * (accident_free ? 1 : 0.85) * (full_service_history ? 1.03 : 0.97);
    }
    market = Math.max(market, 700);
    const ratio = Math.exp(gauss() * 0.065);
    let price_eur = market * ratio;
    price_eur = price_eur > 3000 ? Math.round(price_eur / 100) * 100 - (chance(0.4) ? 10 : 0) : Math.round(price_eur / 50) * 50;
    const price_rating = ratio < 0.93 ? "great" : ratio < 0.98 ? "good" : ratio <= 1.06 ? "fair" : "high";
    const vat_deductible = seller_type === "dealer" && age < 6 && chance(0.55);

    // ---- seller & location
    let seller_name;
    let city;
    if (seller_type === "dealer") {
      const dealer = weighted(dealersByCountry[country.code], (d) => d.size);
      seller_name = dealer.name;
      city = dealer.city;
    } else {
      seller_name = "Private seller";
      city = weighted(country.cities, (c) => c[1])[0];
    }

    // ---- naming
    const trims = make.trims;
    const trim = trims[clamp(Math.floor(hpPos * trims.length * 0.6 + rand() * trims.length * 0.6), 0, trims.length - 1)];
    const engineLabel = fuel === "electric" ? `${battery_kwh} kWh` : (engine_cc / 1000).toFixed(1);
    const tag = make.tags[fuelCode] ?? (fuel === "hybrid" ? "Hybrid" : fuel === "plugin_hybrid" ? "Plug-in Hybrid" : fuel === "lpg" ? "LPG" : fuel === "cng" ? "CNG" : "");
    const variant = [engineLabel, tag, trim].filter(Boolean).join(" ");

    const listedDaysAgo = Math.floor(75 * rand() ** 1.6);
    const listed = new Date(TODAY.getTime() - listedDaysAgo * 86400000);

    return {
      id: 1000001 + index,
      title: `${make.name} ${model.name} ${variant}`,
      make: make.name,
      model: model.name,
      variant,
      body_type,
      condition,
      first_registration: `${year}-${String(month).padStart(2, "0")}`,
      mileage_km,
      fuel,
      transmission,
      drivetrain,
      power_kw,
      power_hp,
      engine_cc,
      gears,
      doors,
      seats,
      color,
      metallic,
      interior,
      emission_class,
      co2_g_km,
      consumption_l_100km,
      battery_kwh,
      range_km,
      previous_owners,
      accident_free,
      full_service_history,
      warranty_months,
      non_smoker,
      features,
      price_eur,
      price_rating,
      vat_deductible,
      seller_type,
      seller_name,
      country: country.code,
      city,
      listed_at: listed.toISOString().slice(0, 10),
    };
  };
}

// ------------------------------------------------------------------- CLI

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
  return args;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  const count = Number(args.count ?? 100000);
  const seed = Number(args.seed ?? 42);
  const out = args.out ?? "data/cars.jsonl";
  mkdirSync(dirname(out), { recursive: true });
  const generate = createGenerator(seed);
  const stream = createWriteStream(out);
  const t0 = performance.now();
  let buffer = "";
  for (let i = 0; i < count; i++) {
    buffer += JSON.stringify(generate(i)) + "\n";
    if (buffer.length > 1 << 20) {
      stream.write(buffer);
      buffer = "";
    }
  }
  stream.end(buffer, () => {
    console.log(`Generated ${count.toLocaleString("en")} cars in ${Math.round(performance.now() - t0)} ms → ${out}`);
  });
}
