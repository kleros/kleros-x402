/**
 * The image shop's two pictures, drawn in code and encoded as PNG with node:zlib alone: a lit light bulb, what the
 * merchant sells, and a cracked one, what it sends when it cheats. `npm run images` writes them next to this file.
 */
import { crc32, deflateSync } from "node:zlib";

/** Width and height in pixels. */
export const SIZE = 128;
/** Samples per pixel side: an edge pixel is the average of SAMPLES² points. */
const SAMPLES = 4;

type Color = readonly [number, number, number];
/** Premultiplied red, green, blue (0-255) and alpha (0-1). */
type Paint = [number, number, number, number];

const hex = (code: string): Color => [1, 3, 5].map((i) => parseInt(code.slice(i, i + 2), 16)) as unknown as Color;
const mix = (a: Color, b: Color, t: number): Color => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t) as unknown as Color;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Distance from (x, y) to the segment a-b. */
function toSegment(x: number, y: number, [ax, ay]: readonly number[], [bx, by]: readonly number[]): number {
  const dx = bx - ax;
  const dy = by - ay;
  const t = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy), 0, 1);
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}
/** Distance from (x, y) to a line through `points`. */
const toLine = (x: number, y: number, points: readonly (readonly number[])[]) =>
  Math.min(...points.slice(1).map((point, i) => toSegment(x, y, points[i], point)));

// The glass: a globe and a neck narrowing into the screw base.
const CX = 64;
const CY = 54;
const R = 28;
const NECK_TOP = 66;
const NECK_BOTTOM = 88;
/** How far (x, y) is inside the glass; negative outside. */
function insideGlass(x: number, y: number): number {
  const globe = R - Math.hypot(x - CX, y - CY);
  const halfWidth = 21 - (8 * (y - NECK_TOP)) / (NECK_BOTTOM - NECK_TOP);
  const neck = y >= NECK_TOP - 6 && y <= NECK_BOTTOM + 2 ? (halfWidth - Math.abs(x - CX)) * 0.94 : -Infinity;
  return Math.max(globe, neck);
}

// Seven rays around the top of the lit bulb, in degrees counter-clockwise from the right.
const RAYS = [90, 54, 126, 18, 162, -18, 198].map((degrees) => {
  const [cos, sin] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
  return [
    [CX + 36 * cos, CY - 36 * sin],
    [CX + 46 * cos, CY - 46 * sin],
  ];
});
const SUPPORTS = [
  [[59, 88], [58, 62]],
  [[69, 88], [70, 62]],
];
const COIL = [[58, 62], [60, 55], [62, 62], [64, 55], [66, 62], [68, 55], [70, 62]];
// The cracked bulb's broken coil, and its cracks.
const COIL_LEFT = [[58, 62], [60, 55], [62, 62]];
const COIL_HANGING = [[70, 62], [68, 69], [66, 66]];
const CRACKS = [
  [[40, 40], [48, 47], [45, 53], [54, 58], [51, 66], [58, 72]],
  [[48, 47], [56, 41], [62, 44], [68, 38]],
  [[54, 58], [63, 57], [70, 63]],
];

/** The bulb's color at one point, painted back to front. */
function paint(lit: boolean, x: number, y: number): Paint {
  let p: Paint = [0, 0, 0, 0];
  const over = (color: Color, alpha: number) => {
    if (alpha <= 0) return;
    p = [color[0] * alpha + p[0] * (1 - alpha), color[1] * alpha + p[1] * (1 - alpha), color[2] * alpha + p[2] * (1 - alpha), alpha + p[3] * (1 - alpha)];
  };

  const glass = insideGlass(x, y);
  if (lit) {
    const r = Math.hypot(x - CX, y - CY);
    if (r > R - 1 && r < R + 14) over(hex("#FFE066"), 0.45 * (1 - (r - R) / 14) ** 2); // The glow.
    if (RAYS.some(([a, b]) => toSegment(x, y, a, b) < 2.2)) over(hex("#FFB800"), 1);
  }
  if (glass > 0) {
    const t = clamp(Math.hypot(x - 60, y - 48) / 30, 0, 1);
    over(lit ? mix(hex("#FFF7CC"), hex("#FFC933"), t) : mix(hex("#EEF0F3"), hex("#B7BDC5"), t), 1);
    // A highlight on the upper left of the globe.
    const [hx, hy] = [x - 53, y - 44];
    const [u, v] = [hx * Math.cos(0.44) + hy * Math.sin(0.44), -hx * Math.sin(0.44) + hy * Math.cos(0.44)];
    if ((u / 4.5) ** 2 + (v / 8) ** 2 < 1) over(hex("#FFFFFF"), lit ? 0.75 : 0.6);
    if (lit) {
      if (SUPPORTS.some(([a, b]) => toSegment(x, y, a, b) < 0.9)) over(hex("#9C7A2B"), 1);
      if (toLine(x, y, COIL) < 3.2) over(hex("#FFF3B0"), 0.8);
      if (toLine(x, y, COIL) < 1.3) over(hex("#FF7A00"), 1);
    } else {
      if (SUPPORTS.some(([a, b]) => toSegment(x, y, a, b) < 0.9)) over(hex("#7D7468"), 1);
      if (toLine(x, y, COIL_LEFT) < 1.2 || toLine(x, y, COIL_HANGING) < 1.2) over(hex("#6B6258"), 1);
      if (glass > 1 && CRACKS.some((crack) => toLine(x, y, crack) < 1.1)) over(hex("#2F343B"), 1);
    }
    if (glass < 2.2) over(lit ? hex("#D99A00") : hex("#6E7681"), 1); // The outline.
  }
  // The screw base, ridged, darker at its sides, and its contact.
  if (y >= 88 && y < 106 && Math.abs(x - CX) <= 13) {
    const ridge = Math.floor((y - 88) / 4.5) % 2 === 0 ? hex("#B0B8C1") : hex("#858E99");
    over(mix(ridge, hex("#4A5059"), 0.35 * ((x - CX) / 13) ** 2), 1);
  }
  if (y >= 106 && y < 114 && Math.abs(x - CX) <= 7 - Math.max(0, y - 110) * 1.2) over(hex("#454B53"), 1);
  return p;
}

/** The bulb as straight-alpha RGBA bytes, row by row, each pixel the average of its samples. */
export function drawBulb(lit: boolean): Uint8Array {
  const rgba = new Uint8Array(SIZE * SIZE * 4);
  for (let py = 0; py < SIZE; py++) {
    for (let px = 0; px < SIZE; px++) {
      const sum: Paint = [0, 0, 0, 0];
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const point = paint(lit, px + (sx + 0.5) / SAMPLES, py + (sy + 0.5) / SAMPLES);
          for (let i = 0; i < 4; i++) sum[i] += point[i] / SAMPLES ** 2;
        }
      }
      const alpha = sum[3];
      const at = (py * SIZE + px) * 4;
      if (alpha > 0) for (let i = 0; i < 3; i++) rgba[at + i] = Math.round(clamp(sum[i] / alpha, 0, 255));
      rgba[at + 3] = Math.round(alpha * 255);
    }
  }
  return rgba;
}

/** A PNG file of SIZE x SIZE RGBA pixels: no filter, one deflated IDAT. */
export function encodePng(rgba: Uint8Array): Uint8Array {
  const row = SIZE * 4;
  const raw = Buffer.alloc((row + 1) * SIZE); // Each row starts with its filter type, 0.
  for (let y = 0; y < SIZE; y++) Buffer.from(rgba.buffer, rgba.byteOffset + y * row, row).copy(raw, y * (row + 1) + 1);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits per channel, RGBA, deflate, no filter method, not interlaced.
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw, { level: 9 })),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}
