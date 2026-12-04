// Draws the app icons: two documents, the front one with a send arrow, on the
// brand green. Run from apps/web after changing the drawing:
//   node scripts/make-icons.mjs
// It uses sharp, which Next.js installs for image optimization.
import sharp from "sharp";

const GREEN = "#176f50";
const WHITE = "#ffffff";

/** A document with a folded top-right corner, as an SVG path. */
function documentPath(x0, y0, x1, y1, radius = 26, fold = 62) {
  return [
    `M ${x0 + radius} ${y0}`,
    `H ${x1 - fold}`,
    `L ${x1} ${y0 + fold}`,
    `V ${y1 - radius}`,
    `A ${radius} ${radius} 0 0 1 ${x1 - radius} ${y1}`,
    `H ${x0 + radius}`,
    `A ${radius} ${radius} 0 0 1 ${x0} ${y1 - radius}`,
    `V ${y0 + radius}`,
    `A ${radius} ${radius} 0 0 1 ${x0 + radius} ${y0}`,
    "Z",
  ].join(" ");
}

/** The glyph on a 512 × 512 canvas, centred. */
function glyph() {
  const back = documentPath(212, 106, 386, 340);
  const front = documentPath(126, 172, 300, 406);
  // The fold of the front document, as a crease cut out of it.
  const crease = "M 238 172 V 210 A 24 24 0 0 0 262 234 H 300";
  // A right-pointing send arrow, cut out of the front document.
  const arrow = "M 166 318 H 258 M 222 282 L 258 318 L 222 354";
  return `
    <path d="${back}" fill="none" stroke="${WHITE}" stroke-width="24" stroke-linejoin="round"/>
    <path d="${front}" fill="${GREEN}" stroke="${GREEN}" stroke-width="44" stroke-linejoin="round"/>
    <path d="${front}" fill="${WHITE}"/>
    <path d="${crease}" fill="none" stroke="${GREEN}" stroke-width="16" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${arrow}" fill="none" stroke="${GREEN}" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/>`;
}

/** Rounded tile for browsers; full bleed where the OS applies its own mask. */
function svg({ rounded }) {
  const background = rounded
    ? `<rect width="512" height="512" rx="${512 * 0.22}" fill="${GREEN}"/>`
    : `<rect width="512" height="512" fill="${GREEN}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${background}${glyph()}</svg>`;
}

const outputs = [
  { file: "public/icon-192.png", size: 192, rounded: true },
  { file: "public/icon-512.png", size: 512, rounded: true },
  // Maskable: the glyph stays inside the central safe circle (80% of the width).
  { file: "public/icon-maskable-512.png", size: 512, rounded: false },
  { file: "app/icon.png", size: 64, rounded: true },
  { file: "app/apple-icon.png", size: 180, rounded: false },
];

for (const { file, size, rounded } of outputs) {
  await sharp(Buffer.from(svg({ rounded })), { density: (72 * size) / 512 })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toFile(new URL(`../${file}`, import.meta.url).pathname);
  console.log(`wrote ${file}`);
}
