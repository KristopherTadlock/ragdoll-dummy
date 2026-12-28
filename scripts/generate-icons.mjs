/**
 * Generates the PWA icons (public/icons/*.png) with no dependencies:
 * a wooden mannequin silhouette on the game's sky/ground colors, encoded
 * as PNG via node:zlib. Run with `npm run icons`.
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
mkdirSync(outDir, { recursive: true });

// --- PNG encoder -----------------------------------------------------------
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function encodePng(size, rgba) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Drawing ---------------------------------------------------------------
// Mannequin in normalized [0,1] coordinates: head circle + tapered limbs
// as capsules (distance to segment < radius), one arm raised as if held.
const segments = [
  // torso, pelvis
  [0.5, 0.34, 0.5, 0.56, 0.085],
  // raised left arm (being lifted)
  [0.5, 0.38, 0.34, 0.24, 0.042],
  [0.34, 0.24, 0.3, 0.1, 0.036],
  // right arm hanging
  [0.5, 0.38, 0.66, 0.5, 0.042],
  [0.66, 0.5, 0.7, 0.66, 0.036],
  // legs, one bent
  [0.47, 0.56, 0.42, 0.74, 0.055],
  [0.42, 0.74, 0.46, 0.9, 0.045],
  [0.53, 0.56, 0.62, 0.72, 0.055],
  [0.62, 0.72, 0.58, 0.88, 0.045],
];
function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
function pixel(u, v) {
  // Sky gradient above the horizon, ground below.
  let r, g, b;
  if (v < 0.86) {
    const t = v / 0.86;
    r = 168 + t * 40; g = 196 + t * 30; b = 212 + t * 18;
  } else {
    r = 168; g = 173; b = 156;
  }
  // Wooden figure.
  const headDist = Math.hypot(u - 0.5, (v - 0.25) * 1.08);
  let wood = headDist < 0.085;
  for (const [x1, y1, x2, y2, radius] of segments) {
    if (distToSegment(u, v, x1, y1, x2, y2) < radius) wood = true;
  }
  if (wood) {
    const grain = 0.92 + 0.08 * Math.sin((u + v) * 90);
    r = 200 * grain; g = 155 * grain; b = 98 * grain;
  }
  return [Math.round(r), Math.round(g), Math.round(b), 255];
}

for (const [name, size] of [
  ['icon-192.png', 192],
  ['icon-512.png', 512],
  ['apple-touch-icon.png', 180],
]) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel((x + 0.5) / size, (y + 0.5) / size);
      const i = (y * size + x) * 4;
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
    }
  }
  writeFileSync(join(outDir, name), encodePng(size, rgba));
  console.log('wrote', name, size);
}
