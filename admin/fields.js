// Vehicle form: groups, field types, and options taken from the built manifest
// (so selects offer exactly the values the site knows how to label).

const GROUPS = [
  ["Listing", [["title", "text"], ["make", "list"], ["model", "text"], ["variant", "text"], ["price_eur", "number"],
    ["price_rating", "select"], ["status", "status"], ["condition", "select"], ["listed_at", "date"]]],
  ["Vehicle", [["body_type", "select"], ["first_registration", "month"], ["mileage_km", "number"], ["fuel", "select"],
    ["transmission", "select"], ["drivetrain", "select"], ["power_kw", "number"], ["power_hp", "number"],
    ["engine_cc", "number"], ["gears", "number"], ["doors", "number"], ["seats", "number"]]],
  ["Appearance", [["color", "select"], ["metallic", "bool"], ["interior", "select"]]],
  ["Energy", [["co2_g_km", "number"], ["consumption_l_100km", "number"], ["battery_kwh", "number"], ["range_km", "number"], ["emission_class", "select"]]],
  ["History", [["previous_owners", "number"], ["accident_free", "bool"], ["full_service_history", "bool"], ["non_smoker", "bool"], ["warranty_months", "number"]]],
  ["Seller", [["seller_type", "select"], ["seller_name", "text"], ["country", "select"], ["city", "list"], ["vat_deductible", "bool"]]],
  ["Equipment", [["features", "multi"]]],
];

const LABELS = {
  price_eur: "Price (€)", mileage_km: "Mileage (km)", power_kw: "Power (kW)", power_hp: "Power (hp)", engine_cc: "Engine (cc)",
  co2_g_km: "CO₂ (g/km)", consumption_l_100km: "Consumption (l/100 km)", battery_kwh: "Battery (kWh)", range_km: "Electric range (km)",
  first_registration: "First registration", listed_at: "Listed on", warranty_months: "Warranty (months)", previous_owners: "Previous owners",
  vat_deductible: "VAT deductible", full_service_history: "Full service history", accident_free: "Accident-free", non_smoker: "Non-smoker",
};
const pretty = (f) => LABELS[f] ?? f.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

export function formSpec(manifest) {
  const facet = new Map(manifest.facets.map((f) => [f.field, f]));
  return GROUPS.map(([group, fields]) => ({
    group,
    fields: fields.map(([field, type]) => {
      const spec = { field, type, label: pretty(field) };
      const f = facet.get(field);
      if (type === "status") spec.options = [{ value: "", label: "Available" }, { value: "sold", label: "Sold" }];
      else if (f && ["select", "list", "multi"].includes(type)) {
        spec.options = f.values.map((v) => ({ value: v.key, label: v.label }));
        if (type === "select" && field === "emission_class") spec.options.unshift({ value: "", label: "—" });
      }
      return spec;
    }),
  }));
}

/** Coerces form input to the record's types; returns { car, errors }. */
export function coerce(spec, input, base = {}) {
  const car = { ...base };
  const errors = [];
  for (const { fields } of spec) {
    for (const { field, type } of fields) {
      if (!(field in input)) continue;
      const v = input[field];
      if (type === "number") {
        if (v === "" || v === null || v === undefined) car[field] = null;
        else if (Number.isFinite(Number(v))) car[field] = Number(v);
        else errors.push(`${field} must be a number`);
      } else if (type === "bool") car[field] = v === true || v === "true" || v === "on";
      else if (type === "multi") car[field] = Array.isArray(v) ? v.map(String) : [];
      else if (type === "status") {
        if (v) car.status = String(v);
        else delete car.status;
      } else if (field === "emission_class" && v === "") car[field] = null;
      else car[field] = String(v ?? "").trim();
    }
  }
  if (!car.title) errors.push("title is required");
  if (!Number.isFinite(car.price_eur) || car.price_eur <= 0) errors.push("price must be a positive number");
  if (car.first_registration && !/^\d{4}-\d{2}$/.test(car.first_registration)) errors.push("first registration must be YYYY-MM");
  return { car, errors };
}
