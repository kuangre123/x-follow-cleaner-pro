import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function generateIconPng(size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc(size * (size * 4 + 1));
  const radius = size * 0.24;
  const strokeWidth = Math.max(1.4, size * 0.11);

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (size * 4 + 1);
    raw[rowOffset] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const px = rowOffset + 1 + x * 4;
      // Rounded rect SDF
      const qx = Math.abs(x + 0.5 - size / 2) - (size / 2 - radius);
      const qy = Math.abs(y + 0.5 - size / 2) - (size / 2 - radius);
      const dist =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
        Math.min(Math.max(qx, qy), 0) -
        radius;

      if (dist > 0.5) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const alpha = dist > -0.5 ? Math.round((0.5 - dist) * 255) : 255;
      // Dark slate gradient background (#0f172a -> #1e293b) with sky accent spark
      const nx = x / size;
      const ny = y / size;
      let r = Math.round(15 + nx * 15);
      let g = Math.round(23 + ny * 22);
      let b = Math.round(42 + (nx + ny) * 18);

      // Draw crisp stylized "X" + sparkle broom accent
      const cx = (x + 0.5 - size * 0.5) / (size * 0.5);
      const cy = (y + 0.5 - size * 0.5) / (size * 0.5);
      const inBox = Math.abs(cx) < 0.52 && Math.abs(cy) < 0.52;
      const d1 = Math.abs(cx - cy) * (size * 0.35);
      const d2 = Math.abs(cx + cy) * (size * 0.35);

      // Accent dot in bottom-right (#38bdf8)
      const dotDist = Math.hypot(cx - 0.42, cy - 0.42) * (size * 0.5);
      if (dotDist <= strokeWidth * 1.15) {
        r = 56;
        g = 189;
        b = 248;
      } else if (inBox && (d1 <= strokeWidth * 0.65 || d2 <= strokeWidth * 0.65)) {
        r = 248;
        g = 250;
        b = 252;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = alpha;
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw);
  const iend = Buffer.alloc(0);

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", iend)
  ]);
}

export function writeExtensionIcons(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    fs.writeFileSync(path.join(targetDir, `icon-${size}.png`), generateIconPng(size));
  }
}
