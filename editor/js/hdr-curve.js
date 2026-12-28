const clip = (x) => Math.max(0, Math.min(1, x));
function pq(nits) {
  const v = clip(nits / 10000) ** (2610 / 16384);
  return ((3424 + 2413 * 32 * v) / (4096 + 2392 * 32 * v)) ** (2523 / 32);
}
function rec2020(r, g, b) {
  return [
    0.627404 * r + 0.329283 * g + 0.043313 * b,
    0.069097 * r + 0.91954 * g + 0.011363 * b,
    0.016391 * r + 0.088013 * g + 0.895596 * b,
  ];
}
const luma = ([r, g, b]) => 0.2627 * r + 0.678 * g + 0.0593 * b;

// Invert the observed 0.76 midtone signal ratio in display-linear light.
// Interpolate in log light so that even extreme zone settings stay monotone.
export function compensateBili(nits, o) {
  if (!o.biliEnabled || !o.biliStrength || nits <= o.black || nits >= o.peak) return nits;
  const x = nits - o.black;
  const zone = x < 38
    ? o.biliDark + (o.biliMid - o.biliDark) * clip(Math.log(x / 2) / Math.log(38 / 2))
    : o.biliMid + (o.biliBright - o.biliMid) * clip(Math.log(x / 38) / Math.log(203 / 38));
  const gain = 0.76 ** (-2.4 * zone * o.biliStrength / 10000);
  if (gain === 1) return nits;
  const limit = o.peak - o.black;
  // Smoothly taper near peak, or allow hard clipping when protection is disabled.
  const out = o.biliPeak ? x * gain / (1 + (gain ** 2 - 1) * (x / limit) ** 2) ** 0.5 : x * gain;
  return o.black + Math.min(limit, out);
}

// LUT input is full-range BT.709 RGB display signal, output is full-range BT.2020 PQ RGB.
// Expand the strongest channel together with the others to avoid shifting saturated lights.
function pixel(rgb, o, expand = true) {
  const s = Math.max(...rgb);
  if (!s) return [0, 0, 0].map(() => pq(o.black));
  const linear = rgb.map((c) => c ** 2.4);
  const base = rec2020(...linear);
  const y = luma(base),
    x = s ** 2.4;
  const guard = ((1 - s) ** 4 * o.shadowGuard) / 100;
  const grade = (1 - guard) * (o.exposure + (o.mids / 50) * 4 * s * (1 - s) + (o.shadows / 50) * (1 - s) ** 3);
  const tone = clip(0.18 * (x / 0.18) ** o.contrast * 2 ** grade);
  const t = clip((s - o.knee / 100) / (1 - o.knee / 100));
  const smooth = t + (o.softness / 100) * t * (1 - t) * (2 * t - 1);
  const u = smooth ** (1 + (o.power - 1) * (1 - o.gain / 110));
  const shoulder = u / (1 + ((1 - u) * o.protect) / 50);
  const lift = expand ? (shoulder * (1 + (o.rolloff / 100) * (1 - shoulder)) * o.strength) / 100 : 0;
  const peak = compensateBili(o.black + (o.white - o.black) * tone + (o.peak - o.white) * lift, o);
  const sat =
    (o.saturation / 100) * (1 + ((o.vibrance / 100) * Math.min(...rgb)) / s) * (1 - (o.desat / 100) * lift);
  const delta = base.map((c, i) => (c - y + ((linear[i] - c) * o.gamut) / 100) * sat);
  let scale = 1;
  for (const d of delta) if (d) scale = Math.min(scale, d > 0 ? (x - y) / d : -y / d);
  return delta.map((d) => {
    const a = clip((y + d) / x),
      b = clip((y + d * scale) / x);
    const ratio = a + ((((b - a) * o.hue) / 100) * o.compression) / 100;
    return pq(o.black + (peak - o.black) * ratio);
  });
}
export { pixel, pq, rec2020, luma, clip };
