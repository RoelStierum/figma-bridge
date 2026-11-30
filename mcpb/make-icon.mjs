// Draws mcpb/icon.png (512x512): a white arch bridge on a dark blue rounded square.
// Dependency-free: per-pixel shape tests, 4x4 supersampling, PNG written with node:zlib.
import { writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";

const SIZE = 512;
const SS = 4;
const BG = [0x1e, 0x3a, 0x8a];
const FG = [0xff, 0xff, 0xff];

const inRect = (x, y, x0, y0, x1, y1) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

function inRoundedSquare(x, y) {
  const r = 104;
  const cx = Math.min(Math.max(x, r), SIZE - r);
  const cy = Math.min(Math.max(y, r), SIZE - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inBridge(x, y) {
  const deckTop = 300;
  if (inRect(x, y, 84, deckTop, 428, deckTop + 26)) return true;
  // arch: ring segment above the deck
  const d = Math.hypot(x - 256, y - 330);
  if (y <= deckTop && d <= 176 && d >= 150) return true;
  // hangers between arch and deck
  for (const hx of [176, 216, 256, 296, 336]) {
    if (Math.abs(x - hx) <= 5 && y <= deckTop && Math.hypot(x - 256, y - 330) <= 160) return true;
  }
  // piers
  return inRect(x, y, 120, deckTop, 146, 404) || inRect(x, y, 366, deckTop, 392, 404);
}

const rows = [];
for (let py = 0; py < SIZE; py++) {
  const row = Buffer.alloc(1 + SIZE * 4);
  for (let px = 0; px < SIZE; px++) {
    let bg = 0;
    let fg = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const x = px + (sx + 0.5) / SS;
        const y = py + (sy + 0.5) / SS;
        if (!inRoundedSquare(x, y)) continue;
        if (inBridge(x, y)) fg++;
        else bg++;
      }
    }
    const cover = (bg + fg) / (SS * SS);
    const t = bg + fg ? fg / (bg + fg) : 0;
    const o = 1 + px * 4;
    for (let c = 0; c < 3; c++) row[o + c] = Math.round(BG[c] + (FG[c] - BG[c]) * t);
    row[o + 3] = Math.round(cover * 255);
  }
  rows.push(row);
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
writeFileSync(new URL("./icon.png", import.meta.url), png);
console.log(`mcpb/icon.png (${png.length} bytes)`);
