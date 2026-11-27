// Car artwork shared by the browser (fallback illustration) and the build
// (synthetic "photos"). Side profiles in a 240×110 box, front facing left.

export const PAINT = {
  black: "#22252a", white: "#f4f4f1", grey: "#7d838c", silver: "#c4c8cd", blue: "#2e5c9e", red: "#b3312c",
  brown: "#6e4b34", green: "#3d6b4b", beige: "#d6c6a2", yellow: "#e0b532", orange: "#d9722a", purple: "#6a4a8c", gold: "#b8963e",
};

// [body outline, windows]
export const SHAPES = {
  sedan: ["M18 80 20 65Q22 58 33 56L74 52 97 35Q103 30 113 30H153Q163 30 171 37L189 52 211 55Q222 57 222 66V80Z", "M101 38Q105 34 113 34H131V51H82ZM135 34H151Q159 34 165 40L176 51H135Z"],
  hatchback: ["M22 80V65Q24 57 36 55L72 51 95 34Q101 29 111 29H176Q186 29 192 38L205 56Q214 60 214 68V80Z", "M99 37Q104 33 112 33H138V50H80ZM142 33H174Q181 33 186 40L195 50H142Z"],
  estate: ["M18 80 19 65Q21 57 33 55L71 51 95 34Q101 29 111 29H196Q204 29 208 36L219 56Q223 60 223 68V80Z", "M99 37Q104 33 112 33H136V50H80ZM140 33H170V50H140ZM174 33H194Q200 33 203 39L208 50H174Z"],
  suv: ["M18 80V59Q20 50 33 48L69 46 89 27Q95 22 106 22H190Q200 22 204 30L214 48Q223 52 223 62V80Z", "M94 30Q99 26 107 26H134V44H75ZM138 26H168V44H138ZM172 26H188Q196 26 199 32L205 44H172Z"],
  coupe: ["M16 80 18 67Q20 60 33 58L80 54 108 38Q116 33 128 33H151Q164 33 176 43L197 56 216 60Q225 62 225 70V80Z", "M112 41Q119 37 128 37H146V52H90ZM150 37Q160 37 170 45L178 52H150Z"],
  convertible: ["M16 80 18 65Q20 58 33 56L88 52 103 39H109L100 52 196 54 216 58Q225 60 225 68V80Z", "M120 50Q126 44 134 44H146Q152 44 156 50Z"],
  van: ["M18 80V47Q18 39 26 35L53 19Q59 15 69 15H210Q221 15 221 26L223 80Z", "M57 24Q62 20 70 20H92V44H36ZM96 20H140V44H96ZM144 20H188V44H144ZM192 20H210Q216 20 216 27V44H192Z"],
  pickup: ["M18 80V59Q20 50 33 48L63 46 81 27Q87 22 97 22H136Q144 22 146 30L148 46H223V80Z", "M86 30Q90 26 98 26H114V43H68ZM118 26H136Q141 26 142 31L144 43H118Z"],
};

function mix(hex, target, amount) {
  const a = parseInt(hex.slice(1), 16);
  const b = parseInt(target.slice(1), 16);
  const ch = (shift) => Math.round(((a >> shift) & 255) * (1 - amount) + ((b >> shift) & 255) * amount);
  return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, "0")}`;
}

/** Flat illustration used by the UI when there is no photo. */
export function carIllustration(car, ariaLabel = "") {
  const [body, windows] = SHAPES[car.body_type] ?? SHAPES.hatchback;
  const paint = PAINT[car.color] ?? "#888";
  const wheel = (x) => `<circle cx="${x}" cy="82" r="21" fill="var(--stage-a)"/><circle cx="${x}" cy="82" r="16.5" fill="#1d1f22"/><circle cx="${x}" cy="82" r="7.5" fill="#a9adb3"/>`;
  return `<svg viewBox="0 0 240 110" role="img" aria-label="${ariaLabel}">
    <ellipse cx="120" cy="101" rx="104" ry="5" fill="rgb(0 0 0 / .12)"/>
    <path d="${body}" fill="${paint}" stroke="rgb(0 0 0 / .28)" stroke-width="1.2" stroke-linejoin="round"/>
    <path d="${windows}" fill="#2a3a48" opacity=".82"/>
    <path d="M24 70H216" stroke="rgb(255 255 255 / .18)" stroke-width="2"/>
    ${wheel(62)}${wheel(178)}
  </svg>`;
}

const SCENES = [
  { name: "outdoor", sky: ["#8fb8e0", "#e6eef5"], far: "#7f957f", ground: ["#6d7074", "#45474b"] },
  { name: "showroom", sky: ["#d8d5cf", "#bdb8b0"], far: "#c9c4bc", ground: ["#ece9e4", "#cbc6be"] },
  { name: "sunset", sky: ["#f0a86e", "#6b5689"], far: "#4b3f55", ground: ["#4a4342", "#2c2828"] },
  { name: "street", sky: ["#c6cad0", "#e5e7ea"], far: "#9da2a9", ground: ["#8b8b87", "#66665f"] },
];

/**
 * A 640×360 scene with the car, used to render synthetic listing photos.
 * `seed` picks the scene, the direction and small variations.
 */
export function photoSvg(car, seed) {
  const [body, windows] = SHAPES[car.body_type] ?? SHAPES.hatchback;
  const paint = PAINT[car.color] ?? "#888";
  const scene = SCENES[seed % SCENES.length];
  const flip = (seed >> 2) & 1;
  const horizon = 226 + ((seed >> 3) % 20);
  const shiftX = ((seed >> 5) % 30) - 15;
  const skyline = scene.name === "street"
    ? Array.from({ length: 9 }, (_, i) => {
      const h = 40 + ((seed >> (i % 12)) % 70);
      return `<rect x="${i * 74 - 10}" y="${horizon - h}" width="${60 + (i % 3) * 8}" height="${h}" fill="${mix(scene.far, "#ffffff", (i % 3) * 0.08)}"/>`;
    }).join("")
    : scene.name === "showroom"
      ? Array.from({ length: 8 }, (_, i) => `<rect x="${i * 86}" y="0" width="3" height="${horizon}" fill="#ffffff" opacity=".35"/>`).join("")
      : `<path d="M0 ${horizon} Q120 ${horizon - 38} 260 ${horizon - 14} T640 ${horizon - 22} V${horizon}Z" fill="${scene.far}"/>`;
  const rim = (x) => `<g transform="translate(${x} 82)">
      <circle r="21" fill="rgb(0 0 0 / .35)"/><circle r="16.5" fill="#17181b"/>
      <circle r="10" fill="#b9bdc3"/><circle r="10" fill="none" stroke="#6c7076" stroke-width="1.2"/>
      ${[0, 72, 144, 216, 288].map((a) => `<rect x="-1.2" y="-9.5" width="2.4" height="8" fill="#5f6369" transform="rotate(${a})"/>`).join("")}
      <circle r="2.6" fill="#55595f"/></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${scene.sky[0]}"/><stop offset="1" stop-color="${scene.sky[1]}"/></linearGradient>
    <linearGradient id="ground" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${scene.ground[0]}"/><stop offset="1" stop-color="${scene.ground[1]}"/></linearGradient>
    <linearGradient id="paint" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${mix(paint, "#ffffff", 0.35)}"/><stop offset=".45" stop-color="${paint}"/><stop offset="1" stop-color="${mix(paint, "#000000", 0.45)}"/>
    </linearGradient>
    <linearGradient id="glass" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#9fb3c4"/><stop offset=".5" stop-color="#34475a"/><stop offset="1" stop-color="#1b242e"/></linearGradient>
    <radialGradient id="shadow"><stop offset="0" stop-color="#000" stop-opacity=".55"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="640" height="${horizon}" fill="url(#sky)"/>
  ${skyline}
  <rect y="${horizon}" width="640" height="${360 - horizon}" fill="url(#ground)"/>
  <g transform="translate(${320 + shiftX} 0) scale(${flip ? -1 : 1} 1) translate(-270 ${horizon - 168})">
    <ellipse cx="120" cy="101" rx="118" ry="9" fill="url(#shadow)" transform="translate(-6 -2) scale(2.25)"/>
    <g transform="scale(2.25)">
      <path d="${body}" fill="url(#paint)" stroke="rgb(0 0 0 / .35)" stroke-width=".8" stroke-linejoin="round"/>
      <path d="${windows}" fill="url(#glass)"/>
      <path d="M24 66H214" stroke="rgb(255 255 255 / .35)" stroke-width="1.2"/>
      <path d="M26 74H212" stroke="rgb(0 0 0 / .18)" stroke-width="1"/>
      <ellipse cx="24" cy="64" rx="4" ry="2.4" fill="#fff6d8"/>
      <rect x="214" y="61" width="7" height="4" rx="1.5" fill="#c0262a"/>
      ${rim(62)}${rim(178)}
    </g>
  </g>
</svg>`;
}
