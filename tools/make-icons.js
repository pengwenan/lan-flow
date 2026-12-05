'use strict';
/**
 * 生成 PWA 图标（纯 Node 内置模块，无第三方图像库，完全离线）。
 * 运行：node tools/make-icons.js
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT = path.join(__dirname, '..', 'public', 'icons');
fs.mkdirSync(OUT, { recursive: true });

// ---- PNG 编码 ----
const CRC_TABLE = new Int32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c;
}
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function writePNG(name, size, px) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    Buffer.from(px.buffer, y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // RGBA
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
  fs.writeFileSync(path.join(OUT, name), png);
  console.log('  ' + name + '  ' + size + 'x' + size + '  ' + png.length + ' B');
}

// ---- 像素绘制 ----
const C_TOP = [20, 163, 127];
const C_BOTTOM = [14, 124, 99];
const WHITE = [255, 255, 255];
const grad = (t) => C_TOP.map((v, i) => Math.round(v + (C_BOTTOM[i] - v) * t));

function paint(px, size, x, y, color, alpha) {
  if (x < 0 || y < 0 || x >= size || y >= size || alpha <= 0) return;
  const i = (y * size + x) * 4;
  const a = Math.min(1, alpha);
  px[i] = Math.round(px[i] * (1 - a) + color[0] * a);
  px[i + 1] = Math.round(px[i + 1] * (1 - a) + color[1] * a);
  px[i + 2] = Math.round(px[i + 2] * (1 - a) + color[2] * a);
  px[i + 3] = 255;
}

function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function background(px, size, rounded) {
  const pad = rounded ? size * 0.055 : 0;
  const r = rounded ? size * 0.225 : 0;
  for (let y = 0; y < size; y++) {
    const color = grad(y / size);
    for (let x = 0; x < size; x++) {
      if (!rounded || inRoundRect(x, y, pad, pad, size - pad, size - pad, r)) {
        paint(px, size, x, y, color, 1);
      }
    }
  }
}

// 圆头粗线段，带 1px 抗锯齿
function stroke(px, size, ax, ay, bx, by, w, color) {
  const half = w / 2;
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - half - 1));
  const x1 = Math.min(size - 1, Math.ceil(Math.max(ax, bx) + half + 1));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by) - half - 1));
  const y1 = Math.min(size - 1, Math.ceil(Math.max(ay, by) + half + 1));
  const vx = bx - ax, vy = by - ay;
  const len2 = vx * vx + vy * vy;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx0 = x + 0.5 - ax, dy0 = y + 0.5 - ay;
      const t = len2 ? Math.max(0, Math.min(1, (dx0 * vx + dy0 * vy) / len2)) : 0;
      const dx = dx0 - vx * t, dy = dy0 - vy * t;
      const a = half + 0.5 - Math.sqrt(dx * dx + dy * dy);
      if (a > 0) paint(px, size, x, y, color, a);
    }
  }
}

function mark(px, size, scale, shiftX, shiftY) {
  const P = (x, y) => [(shiftX + x * scale) * size, (shiftY + y * scale) * size];
  const w = size * 0.078 * scale;
  const line = (a, b) => stroke(px, size, ...P(...a), ...P(...b), w, WHITE);
  line([0.5, 0.26], [0.5, 0.63]);
  line([0.355, 0.485], [0.5, 0.63]);
  line([0.645, 0.485], [0.5, 0.63]);
  line([0.29, 0.735], [0.71, 0.735]);
}

function build(size, { rounded, scale, shiftX, shiftY }) {
  const px = new Uint8Array(size * size * 4);
  background(px, size, rounded);
  mark(px, size, scale, shiftX, shiftY);
  return px;
}

console.log('生成 PWA 图标：');
writePNG('icon-192.png', 192, build(192, { rounded: true, scale: 1, shiftX: 0, shiftY: 0 }));
writePNG('icon-512.png', 512, build(512, { rounded: true, scale: 1, shiftX: 0, shiftY: 0 }));
// maskable：背景铺满，图形收进中心安全区
writePNG('icon-maskable-512.png', 512, build(512, { rounded: false, scale: 0.62, shiftX: 0.19, shiftY: 0.19 }));
// iOS 自己裁圆角，背景满铺
writePNG('apple-touch-icon.png', 180, build(180, { rounded: false, scale: 0.9, shiftX: 0.05, shiftY: 0.05 }));
console.log('完成：' + OUT);
