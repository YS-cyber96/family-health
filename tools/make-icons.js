// Draws the app icon (no dependencies): green square, beige medical cross, orange dot.
//   node tools/make-icons.js   → icons/icon-192.png, icon-512.png, icon-maskable-512.png
// Shapes stay inside the middle 60%, so Android's round/squircle masks never cut them.
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

const GREEN = [31, 77, 58]; const BEIGE = [245, 239, 227]; const ORANGE = [224, 122, 31];

function colourAt(x, y) { // x, y in 0..1
  const cx = x - 0.5; const cy = y - 0.5;
  const arm = 0.11; const len = 0.27; const r = 0.035; // cross: half-width, half-length, corner radius
  const inBar = (a, b) => {
    const dx = Math.abs(a) - (arm - r); const dy = Math.abs(b) - (len - r);
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) <= r;
  };
  if (Math.hypot(cx - 0.17, cy - 0.17) <= 0.085) return ORANGE;
  if (inBar(cx, cy) || inBar(cy, cx)) return BEIGE;
  return GREEN;
}

function png(size) {
  const SS = 4; // supersampling for smooth edges
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0];
      for (let j = 0; j < SS; j++) for (let i = 0; i < SS; i++) {
        const c = colourAt((x + (i + 0.5) / SS) / size, (y + (j + 0.5) / SS) / size);
        acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
      }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = Math.round(acc[0] / SS / SS); raw[o + 1] = Math.round(acc[1] / SS / SS); raw[o + 2] = Math.round(acc[2] / SS / SS); raw[o + 3] = 255;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const out = path.join(__dirname, '..', 'icons');
fs.writeFileSync(path.join(out, 'icon-192.png'), png(192));
fs.writeFileSync(path.join(out, 'icon-512.png'), png(512));
fs.writeFileSync(path.join(out, 'icon-maskable-512.png'), png(512));
console.log('icons written');
