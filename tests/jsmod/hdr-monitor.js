// The scope samples are planar G,B,R PQ codes, before VP9 encoding.
export function luminance(code) {
  const v = (code / 1023) ** (32 / 2523);
  return 10000 * (Math.max(0, v - 3424 / 4096) / (2413 / 128 - (2392 / 128) * v)) ** (16384 / 2610);
}
const table = Float32Array.from({ length: 1024 }, (_, i) => luminance(i));
export const bands = [
  [10, '#7543b8'],
  [100, '#3175e1'],
  [203, '#38bc82'],
  [400, '#f2dc44'],
  [600, '#f79030'],
  [1000, '#f44342'],
  [Infinity, '#ffffff'],
];
const palette = bands.map(([, hex]) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
const srgb = Float32Array.from(
  { length: 4097 },
  (_, i) => 255 * (i < 13 ? (12.92 * i) / 4096 : 1.055 * (i / 4096) ** (1 / 2.4) - 0.055)
);
const channel = (x) => srgb[Math.min(4096, Math.max(0, Math.round(x * 4096)))];

// Reference white maps to 75% linear display white. Roll highlights into the remaining headroom.
export function monitorFrame(rgb, bytes, white, peak, falseColor, density, width) {
  const n = rgb.length / 3;
  let max = 0;
  if (density) density.fill(0);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const g = table[rgb[i]],
      b = table[rgb[n + i]],
      r = table[rgb[2 * n + i]];
    const y = 0.2627 * r + 0.678 * g + 0.0593 * b;
    if (y > max) max = y;
    if (density) {
      const row = 127 - Math.min(127, Math.round((y * 127) / peak));
      density[row * width + (i % width)]++;
    }
    if (falseColor) {
      const p = palette[y < 10 ? 0 : y < 100 ? 1 : y < 203 ? 2 : y < 400 ? 3 : y < 600 ? 4 : y <= 1000 ? 5 : 6];
      bytes[j] = p[0];
      bytes[j + 1] = p[1];
      bytes[j + 2] = p[2];
    } else {
      const k = y <= white ? 0.75 / white : (1 - 0.25 / (1 + 3 * (y / white - 1))) / y;
      bytes[j] = channel((1.66049 * r - 0.58764 * g - 0.07285 * b) * k);
      bytes[j + 1] = channel((-0.12455 * r + 1.1329 * g - 0.00835 * b) * k);
      bytes[j + 2] = channel((-0.01815 * r - 0.10058 * g + 1.11873 * b) * k);
    }
    bytes[j + 3] = 255;
  }
  return max;
}

export function plotWave(canvas, density, width, peak, white) {
  const ctx = canvas.getContext('2d');
  canvas.width = width + 50;
  canvas.height = 144;
  const image = ctx.createImageData(width, 128);
  for (let i = 0; i < density.length; i++) {
    if (!density[i]) continue;
    const p = i * 4;
    image.data[p] = 118;
    image.data[p + 1] = 250;
    image.data[p + 2] = 205;
    image.data[p + 3] = Math.min(255, 75 + Math.sqrt(density[i]) * 40);
  }
  ctx.putImageData(image, 46, 8);
  ctx.font = '12px Consolas';
  for (const v of [...new Set([peak, white, 0])]) {
    const y = 8 + 127 * (1 - v / peak);
    ctx.fillStyle = v === white ? '#f5ba78' : '#afb8c1';
    ctx.fillText(String(v), 3, y + 4);
    ctx.fillStyle = v === white ? '#efb77880' : '#aabbbb50';
    ctx.fillRect(46, y, width, 1);
  }
}

export function clipData(buffer, info) {
  const { sw, sh, count, video, rgb } = info;
  const size = sw * sh;
  if (
    !Number.isInteger(size) ||
    size < 4 ||
    size > 576 * 576 ||
    count < 1 ||
    count > 46 ||
    rgb !== 6 * size * count ||
    buffer.byteLength !== video + rgb + 3 * size * count
  )
    throw Error('预览数据不完整');
  // The header is variable-length, so realign before reading 16-bit samples.
  const data = new Uint16Array(buffer.slice(video, video + rgb));
  const raw = new Uint8Array(buffer, video + rgb);
  return {
    info,
    blob: new Blob([new Uint8Array(buffer, 0, video)], { type: 'video/webm' }),
    frame(index) {
      const i = Math.min(count - 1, Math.max(0, index)) * size * 3;
      return { pq: data.subarray(i, i + size * 3), ref: raw.subarray(i, i + size * 3) };
    },
  };
}
