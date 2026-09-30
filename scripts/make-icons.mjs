// Generates the PWA icon set. Run with `npm run icons`; the PNGs are committed so Vercel builds don't need sharp.
import sharp from "sharp";
import { writeFileSync } from "fs";

const WRENCH =
  "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z";

/** glyph = share of the canvas the wrench occupies; maskable icons need to stay inside the ~80% safe zone. */
function svg({ radius, glyph }) {
  const scale = (512 * glyph) / 24;
  const offset = (512 - 24 * scale) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="${radius}" fill="#2563eb"/>
  <g transform="translate(${offset} ${offset}) scale(${scale})" fill="none" stroke="#ffffff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
    <path d="${WRENCH}"/>
  </g>
</svg>`;
}

const any = svg({ radius: 112, glyph: 0.6 });
const maskable = svg({ radius: 0, glyph: 0.48 });
const apple = svg({ radius: 0, glyph: 0.56 });

writeFileSync("public/icon.svg", any);

const jobs = [
  ["public/icon-192.png", any, 192],
  ["public/icon-512.png", any, 512],
  ["public/icon-maskable-512.png", maskable, 512],
  ["public/apple-touch-icon.png", apple, 180],
];
for (const [file, source, size] of jobs) {
  await sharp(Buffer.from(source)).resize(size, size).png().toFile(file);
  console.log("wrote", file);
}
