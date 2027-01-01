/**
 * Small generated pictures for the history seed: property photos (a house in a colour scheme), payment proofs and
 * repair bills (receipt-like cards), ticket and inspection photos. Plain PNG, no image library. Every picture carries a
 * few random pixels so no two files have the same hash (the API refuses a receipt that was already attached).
 */
import crypto from "node:crypto";
import zlib from "node:zlib";

type RGB = [number, number, number];

function png(width: number, height: number, pixel: (x: number, y: number) => RGB): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw[o++] = r;
      raw[o++] = g;
      raw[o++] = b;
    }
  }
  // A unique tail row of noise keeps every file's hash different.
  const noise = crypto.randomBytes(width * 3);
  noise.copy(raw, raw.length - width * 3);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const mix = (a: RGB, b: RGB, t: number): RGB => [0, 1, 2].map((i) => Math.round(a[i]! + (b[i]! - a[i]!) * t)) as RGB;

const PALETTES: { sky: [RGB, RGB]; wall: RGB; roof: RGB; ground: RGB }[] = [
  { sky: [[120, 180, 235], [220, 238, 250]], wall: [240, 226, 200], roof: [176, 74, 56], ground: [110, 160, 90] },
  { sky: [[255, 170, 120], [255, 225, 190]], wall: [250, 250, 245], roof: [60, 72, 96], ground: [130, 150, 95] },
  { sky: [[90, 110, 170], [190, 200, 235]], wall: [210, 225, 235], roof: [90, 60, 50], ground: [95, 140, 100] },
  { sky: [[150, 200, 220], [235, 245, 240]], wall: [236, 200, 160], roof: [120, 50, 70], ground: [120, 165, 85] },
  { sky: [[110, 160, 200], [210, 230, 245]], wall: [200, 210, 190], roof: [50, 90, 80], ground: [105, 150, 80] },
  { sky: [[230, 150, 160], [250, 220, 215]], wall: [245, 235, 220], roof: [70, 70, 80], ground: [115, 155, 95] },
];

/** A house picture; `variant` picks the colours, `view` the framing (front, closer, evening). */
export function housePhoto(variant: number, view: number): Buffer {
  const p = PALETTES[variant % PALETTES.length]!;
  const W = 800;
  const H = 520;
  const scale = view === 1 ? 1.35 : 1;
  const evening = view === 2;
  const cx = W / 2;
  const baseY = H * 0.78;
  const hw = 190 * scale;
  const hh = 150 * scale;
  const roofH = 110 * scale;
  return png(W, H, (x, y) => {
    let sky = mix(p.sky[0], p.sky[1], y / baseY);
    if (evening) sky = mix(sky, [40, 40, 90], 0.45);
    if (y >= baseY) return mix(p.ground, [70, 100, 60], (y - baseY) / (H - baseY));
    const inWall = Math.abs(x - cx) < hw && y > baseY - hh;
    const roofTop = baseY - hh - roofH;
    const inRoof = y >= roofTop && y <= baseY - hh && Math.abs(x - cx) < (hw + 20) * ((y - roofTop) / roofH);
    if (inRoof) return p.roof;
    if (inWall) {
      const door = Math.abs(x - cx) < 28 * scale && y > baseY - 80 * scale;
      if (door) return [110, 70, 45];
      const wy = y > baseY - hh + 30 * scale && y < baseY - hh + 85 * scale;
      const wl = Math.abs(x - (cx - hw / 1.8)) < 38 * scale;
      const wr = Math.abs(x - (cx + hw / 1.8)) < 38 * scale;
      if (wy && (wl || wr)) return evening ? [250, 220, 120] : [170, 210, 235];
      return p.wall;
    }
    // A tree on the left.
    const tx = cx - hw - 90;
    if (Math.abs(x - tx) < 9 && y > baseY - 90) return [100, 70, 40];
    if ((x - tx) ** 2 + (y - (baseY - 120)) ** 2 < 55 ** 2) return [70, 130, 70];
    return sky;
  });
}

/** A receipt-like card (payment proof, repair bill). `tint` picks the header colour. */
export function receiptImage(tint: number): Buffer {
  const heads: RGB[] = [[88, 64, 180], [20, 130, 110], [200, 90, 40], [40, 100, 190]];
  const head = heads[tint % heads.length]!;
  const W = 420;
  const H = 640;
  return png(W, H, (x, y) => {
    if (x < 20 || x > W - 20 || y < 20 || y > H - 20) return [232, 234, 238];
    if (y < 110) return head;
    // Lines of "text".
    const row = Math.floor((y - 140) / 34);
    const inLine = y > 140 && (y - 140) % 34 < 12 && row < 12;
    const lineLen = 120 + ((row * 53) % 200);
    if (inLine && x > 50 && x < 50 + lineLen) return [150, 154, 165];
    if (y > H - 120 && y < H - 80 && x > 50 && x < W - 50) return [60, 180, 110];
    return [255, 255, 255];
  });
}

/** A close-up "photo" for tickets and inspections: a wall with a mark on it. */
export function problemPhoto(variant: number): Buffer {
  const walls: RGB[] = [[235, 228, 215], [220, 230, 235], [240, 235, 225], [225, 225, 215]];
  const wall = walls[variant % walls.length]!;
  const W = 640;
  const H = 480;
  const mx = 200 + ((variant * 97) % 240);
  const my = 150 + ((variant * 61) % 180);
  return png(W, H, (x, y) => {
    const d = Math.hypot(x - mx, y - my);
    if (d < 60) return mix([120, 100, 80], wall, d / 60);
    if (y > H * 0.82) return [150, 120, 90];
    return mix(wall, [200, 195, 185], y / H);
  });
}
