'use strict';
/**
 * 画一个程序图标（不依赖任何图形库）：宣纸底 + 绿色方格（贡献图）+ 朱红笔触。
 * 输出 build/icon.ico（多尺寸）与 build/icon-preview.png
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ------------------------------- PNG 编码 ------------------------------- */

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePNG(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/* --------------------------------- 画图 --------------------------------- */

const PAPER = [246, 242, 232];
const PAPER_EDGE = [214, 203, 180];
const GREENS = [
  [0xcf, 0xe6, 0xd4],
  [0x9d, 0xcf, 0xb0],
  [0x62, 0xac, 0x7d],
  [0x3a, 0x86, 0x55]
];
const RED = [176, 62, 44];
const RED_DARK = [140, 44, 30];

const SS = 4; // 超采样倍数，模拟抗锯齿

function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy || 1;
  let t = (wx * vx + wy * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.sqrt(dx * dx + dy * dy);
}

function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

// 3x3 方格（贡献图），每格一个绿色层级
const GRID = [
  [1, 2, 3],
  [0, 2, 3],
  [1, 3, 3]
];
const GRID_X = 0.105;
const GRID_Y = 0.255;
const CELL = 0.165;
const GAP = 0.042;
const RADIUS_CELL = 0.032;

function shade(x, y) {
  // 背景：圆角宣纸
  if (!inRoundRect(x, y, 0.02, 0.02, 0.98, 0.98, 0.2)) return null;
  let col = PAPER.slice();
  // 边缘略深
  const edge = Math.min(x - 0.02, y - 0.02, 0.98 - x, 0.98 - y);
  if (edge < 0.028) col = mix(col, PAPER_EDGE, (0.028 - edge) / 0.028 * 0.85);

  // 底色淡墨横纹（纸纹）
  if (Math.sin(y * 90) > 0.86) col = mix(col, [233, 226, 210], 0.5);

  // 方格
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const x0 = GRID_X + c * (CELL + GAP);
      const y0 = GRID_Y + r * (CELL + GAP);
      if (inRoundRect(x, y, x0, y0, x0 + CELL, y0 + CELL, RADIUS_CELL)) {
        col = GREENS[GRID[r][c]];
      }
    }
  }

  // 朱红笔触：一条斜向的粗笔画 + 顶部一点
  const d = distToSegment(x, y, 0.795, 0.80, 0.875, 0.235);
  if (d < 0.040) {
    const t = Math.max(0, Math.min(1, (0.040 - d) / 0.040));
    col = mix(RED_DARK, RED, t * 0.9 + 0.1);
  }
  if (distToSegment(x, y, 0.83, 0.20, 0.90, 0.145) < 0.021) col = RED;
  return col;
}

function render(size) {
  const big = size * SS;
  const acc = new Float64Array(size * size * 3);
  const alpha = new Float64Array(size * size);
  for (let by = 0; by < big; by++) {
    for (let bx = 0; bx < big; bx++) {
      const x = (bx + 0.5) / big;
      const y = (by + 0.5) / big;
      const c = shade(x, y);
      const ox = Math.floor(bx / SS);
      const oy = Math.floor(by / SS);
      const idx = oy * size + ox;
      if (c) {
        acc[idx * 3] += c[0];
        acc[idx * 3 + 1] += c[1];
        acc[idx * 3 + 2] += c[2];
        alpha[idx] += 1;
      }
    }
  }
  const n = SS * SS;
  const out = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const a = alpha[i] / n;
    out[i * 4] = a > 0 ? Math.round(acc[i * 3] / Math.max(1, alpha[i])) : 0;
    out[i * 4 + 1] = a > 0 ? Math.round(acc[i * 3 + 1] / Math.max(1, alpha[i])) : 0;
    out[i * 4 + 2] = a > 0 ? Math.round(acc[i * 3 + 2] / Math.max(1, alpha[i])) : 0;
    out[i * 4 + 3] = Math.round(a * 255);
  }
  return encodePNG(size, size, out);
}

/* -------------------------------- ICO 封装 -------------------------------- */

function buildIco(images) {
  const count = images.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  const entries = [];
  let offset = 6 + count * 16;
  images.forEach((img) => {
    const e = Buffer.alloc(16);
    e[0] = img.size >= 256 ? 0 : img.size;
    e[1] = img.size >= 256 ? 0 : img.size;
    e[2] = 0;
    e[3] = 0;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(img.png.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += img.png.length;
    entries.push(e);
  });
  return Buffer.concat([header, ...entries, ...images.map((i) => i.png)]);
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const outDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(outDir, { recursive: true });
const images = sizes.map((s) => ({ size: s, png: render(s) }));
fs.writeFileSync(path.join(outDir, 'icon.ico'), buildIco(images));
fs.writeFileSync(path.join(outDir, 'icon-256.png'), images[images.length - 1].png);
fs.writeFileSync(path.join(outDir, 'icon-48.png'), images[3].png);
console.log('图标已生成：build/icon.ico（' + sizes.join('/') + '）、build/icon-256.png');
