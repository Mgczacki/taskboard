#!/usr/bin/env node
// Draws the Taskboard logo (the sidebar Logo in web/src/App.tsx, viewBox 0 0 20 20) into the PNG icons of the web
// manifest: web/public/icons/icon-192.png, icon-512.png and maskable-512.png. No package: shapes are drawn with
// distance tests and 4x4 samples for each pixel, and the PNG is written with node:zlib.
//   node scripts/make-phone-icons.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'public', 'icons');
const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const FILL = hex('#1d2433'), EDGE = hex('#3d4b6b'), BLUE = hex('#7aa2ff'), ORANGE = hex('#f5a524'), GRAY = hex('#9aa3af');

const segDist = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
};
const inRound = (x, y, x0, y0, w, h, r) => {
  const cx = Math.max(x0 + r, Math.min(x, x0 + w - r)), cy = Math.max(y0 + r, Math.min(y, y0 + h - r));
  return Math.hypot(x - cx, y - cy) <= r;
};
// the color at a point of the 20 x 20 logo; maskable: the whole square is background (the launcher cuts its own shape)
function color(x, y, maskable) {
  let c = maskable ? FILL : null;
  if (!maskable) {
    if (inRound(x, y, 0.5, 0.5, 19, 19, 5.5)) c = EDGE;
    if (inRound(x, y, 1.5, 1.5, 17, 17, 4.5)) c = FILL;
  }
  if (segDist(x, y, 5, 7.5, 8, 10) <= 0.8 || segDist(x, y, 8, 10, 5, 12.5) <= 0.8) c = BLUE;
  if (Math.hypot(x - 14, y - 6) <= 2) c = ORANGE;
  if (segDist(x, y, 10, 13, 15, 13) <= 0.8) c = GRAY;
  return c;
}
function png(size, maskable) {
  // maskable icons keep the logo inside the inner 80 % (the safe zone of the W3C manifest spec)
  const scale = maskable ? 0.62 : 1, offset = (1 - scale) / 2;
  const rows = [];
  const S = 4;
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const u = ((px + (sx + 0.5) / S) / size - offset) / scale * 20, v = ((py + (sy + 0.5) / S) / size - offset) / scale * 20;
        const c = color(u, v, maskable) || (maskable ? FILL : null);
        if (c) { r += c[0]; g += c[1]; b += c[2]; a += 255; }
      }
      const n = S * S, k = a / 255 || 1;
      row.set([Math.round(r / k), Math.round(g / k), Math.round(b / k), Math.round(a / n)], 1 + px * 4);
    }
    rows.push(row);
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'icon-192.png'), png(192, false));
writeFileSync(join(out, 'icon-512.png'), png(512, false));
writeFileSync(join(out, 'maskable-512.png'), png(512, true));
console.log(`Wrote the icons in ${out}`);
