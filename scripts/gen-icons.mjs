#!/usr/bin/env node
/**
 * Writes afk's app icons — the nav rail's accent dot on the app's own dark
 * ground — as PNGs under `public/`, and the browser tab's `src/app/favicon.ico`.
 *
 * Run it when the mark or the palette changes:
 *
 *   node scripts/gen-icons.mjs
 *
 * The output is committed, so this is not a build step. It encodes the PNGs
 * by hand (zlib is the only thing it needs) rather than pulling in a raster
 * library or `next/og` for four static squares that change once a year.
 *
 * The dot sits at 24% radius — comfortably inside the 40% safe radius a
 * maskable icon is cropped to, so one image serves `purpose: "any maskable"`
 * and the background bleeds to the edge as maskable requires.
 *
 * The favicon is never cropped, and at 16px a 24% dot is a smudge, so it draws
 * the dot at 34%. Its `.ico` holds RGBA PNG images, which every browser since
 * IE 9 reads, so the encoder is a directory in front of PNGs.
 */
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const BACKGROUND = [0x11, 0x11, 0x1b]; // --background (Catppuccin Mocha crust)
const ACCENT = [0xcb, 0xa6, 0xf7]; // --primary (Catppuccin Mocha mauve)
const DOT_RADIUS = 0.24; // fraction of the edge
const FAVICON_DOT_RADIUS = 0.34; // a tab icon is never cropped, and is tiny
const SUBSAMPLES = 4; // per axis, for the dot's antialiased edge

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = join(ROOT, "public");
const FAVICON = join(ROOT, "src", "app", "favicon.ico");

/**
 * Truecolour (no alpha — iOS composites an opaque touch icon anyway), or with
 * `alpha` an opaque RGBA: an `.ico`'s PNG images must be RGBA, or Turbopack's
 * ICO decoder refuses them and fails the build.
 */
function renderIcon(size, dotRadius = DOT_RADIUS, alpha = false) {
  const channels = alpha ? 4 : 3;
  const cx = size / 2;
  const cy = size / 2;
  const r = size * dotRadius;
  const rSquared = r * r;
  // Filter byte (0 = none) then RGB triples, one scanline at a time.
  const raw = Buffer.alloc(size * (1 + size * channels));

  for (let y = 0; y < size; y++) {
    let at = y * (1 + size * channels);
    raw[at++] = 0;
    for (let x = 0; x < size; x++) {
      let inside = 0;
      for (let sy = 0; sy < SUBSAMPLES; sy++) {
        for (let sx = 0; sx < SUBSAMPLES; sx++) {
          const dx = x + (sx + 0.5) / SUBSAMPLES - cx;
          const dy = y + (sy + 0.5) / SUBSAMPLES - cy;
          if (dx * dx + dy * dy <= rSquared) inside++;
        }
      }
      const coverage = inside / (SUBSAMPLES * SUBSAMPLES);
      for (let c = 0; c < 3; c++) {
        raw[at++] = Math.round(BACKGROUND[c] + (ACCENT[c] - BACKGROUND[c]) * coverage);
      }
      if (alpha) raw[at++] = 0xff;
    }
  }
  return raw;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, raw, alpha = false) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = alpha ? 6 : 2; // colour type: truecolour, with alpha or without
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const ICONS = [
  ["icon-192.png", 192], // manifest, any + maskable
  ["icon-512.png", 512], // manifest, any + maskable
  ["apple-touch-icon.png", 180], // iOS home screen — must be a PNG
];

for (const [name, size] of ICONS) {
  const png = encodePng(size, renderIcon(size));
  writeFileSync(join(PUBLIC_DIR, name), png);
  console.log(`✓ public/${name} (${size}×${size}, ${png.length} bytes)`);
}

/** An ICONDIR, one ICONDIRENTRY per image, then the PNGs themselves. */
function encodeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ size, png }) => {
    const entry = Buffer.alloc(16);
    entry[0] = size; // width (0 would mean 256)
    entry[1] = size; // height
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images.map(({ png }) => png)]);
}

const faviconImages = [16, 32, 48].map((size) => ({
  size,
  png: encodePng(size, renderIcon(size, FAVICON_DOT_RADIUS, true), true),
}));
const ico = encodeIco(faviconImages);
writeFileSync(FAVICON, ico);
console.log(`✓ src/app/favicon.ico (16, 32 and 48px, ${ico.length} bytes)`);
