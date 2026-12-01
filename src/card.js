import { carIllustration } from "./car-art.js";

const num = new Intl.NumberFormat("en");
const eur = new Intl.NumberFormat("en", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Interactive cards can show a ThumbHash preview while the photo loads.
function carVisual(car, { image, label, dataRoot, eager }) {
  const alt = `${label("color", car.color)} ${car.title ?? label("body_type", car.body_type)}`;
  if (!image || !car.id) return carIllustration(car, esc(alt));
  const { path, width, height } = image;
  return `<img src="${esc(dataRoot + path.replace("{id}", car.id))}" width="${width}" height="${height}" alt="${esc(alt)}"
    loading="${eager ? "eager" : "lazy"}" decoding="async" onerror="this.remove()">`;
}

function placeholderStyle(car, thumbHashToDataURL) {
  if (!thumbHashToDataURL || !car.thumb) return "";
  try {
    const bytes = Uint8Array.from(atob(car.thumb), (c) => c.charCodeAt(0));
    return ` style="background-image:url(${thumbHashToDataURL(bytes)})"`;
  } catch {
    return "";
  }
}

/** root: where the channel's pages are (links); dataRoot: where the shared photos are. */
export function cardHtml(car, id, { image, label, root = "", dataRoot = root, eager = false, thumbHashToDataURL, link = true }) {
  const tag = car.condition !== "used" ? `<span class="tag">${esc(label("condition", car.condition))}</span>` : "";
  const reg = car.first_registration.split("-").reverse().join("/");
  const href = car.id ? `${root}car/${car.id}.html` : "#";
  // Without per-car pages (e.g. a size-limited host) the card is not a link.
  const [open, close] = link ? [`<a class="card-link" href="${esc(href)}">`, "</a>"] : ['<div class="card-link">', "</div>"];
  // what the analytics SDK records when the card is clicked (site-analytics: data-sa-item)
  const item = { id: String(car.id), label: car.title, attrs: { make: car.make, model: car.make && car.model ? `${car.make}|${car.model}` : undefined, body_type: car.body_type, fuel: car.fuel }, price: car.price_eur };
  return `<li class="card${link ? "" : " static"}" data-doc="${id}" data-sa-item="${esc(JSON.stringify(item))}">${open}
    <div class="stage photo"${placeholderStyle(car, thumbHashToDataURL)}>${tag}${carVisual(car, { image, label, dataRoot, eager })}</div>
    <div class="card-body">
      <h3>${esc(car.title)}</h3>
      <div class="price-row"><span class="price">${eur.format(car.price_eur)}</span>
        <span class="rating ${esc(car.price_rating)}">${esc(label("price_rating", car.price_rating))}</span></div>
      <ul class="specs">
        <li>${reg}</li><li>${num.format(car.mileage_km)} km</li><li>${esc(label("fuel", car.fuel))}</li>
        <li>${esc(label("transmission", car.transmission))}</li><li>${car.power_kw} kW (${car.power_hp} hp)</li>
      </ul>
      <div class="where"><span>${esc(car.seller_name)}</span><span>${esc(car.city)}, ${esc(car.country)}</span></div>
    </div>${close}</li>`;
}

