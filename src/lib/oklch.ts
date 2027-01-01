/** Perceptual color math for building and blending palettes. */

export type Rgb = { r: number; g: number; b: number };
export type Oklab = { l: number; a: number; b: number };
/** `h` in degrees. */
export type Oklch = { l: number; c: number; h: number };

const toLinear = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const toGamma = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

export function rgbToOklab({ r, g, b }: Rgb): Oklab {
  const R = toLinear(r);
  const G = toLinear(g);
  const B = toLinear(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

function linear({ l: L, a, b }: Oklab): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export function oklabToRgb(lab: Oklab): Rgb {
  const [r, g, b] = linear(lab).map((v) => toGamma(Math.max(0, Math.min(1, v))));
  return { r, g, b };
}

export function labToLch({ l, a, b }: Oklab): Oklch {
  return { l, c: Math.hypot(a, b), h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 };
}

export function lchToLab({ l, c, h }: Oklch): Oklab {
  const rad = (h * Math.PI) / 180;
  return { l, a: c * Math.cos(rad), b: c * Math.sin(rad) };
}

const inGamut = (lab: Oklab) => linear(lab).every((v) => v >= -0.0005 && v <= 1.0005);

/** Keeps lightness and hue, and gives up only as much chroma as the screen needs. */
export function lchToRgb(color: Oklch): Rgb {
  const l = Math.max(0, Math.min(1, color.l));
  let lab = lchToLab({ ...color, l });
  if (!inGamut(lab)) {
    let lo = 0;
    let hi = color.c;
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(lchToLab({ l, c: mid, h: color.h }))) lo = mid;
      else hi = mid;
    }
    lab = lchToLab({ l, c: lo, h: color.h });
  }
  return oklabToRgb(lab);
}

export function rgbToLch(rgb: Rgb): Oklch {
  return labToLch(rgbToOklab(rgb));
}

/** Signed shortest turn from one hue to another, in -180..180. */
export function hueTurn(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

/** A function that blends two colors. Vivid pairs travel around the wheel instead of through gray. */
export function colorBlend(from: Rgb, to: Rgb): (t: number) => Rgb {
  const a = rgbToOklab(from);
  const b = rgbToOklab(to);
  const A = labToLch(a);
  const B = labToLch(b);
  const lerp = (x: number, y: number, t: number) => x + (y - x) * t;
  if (A.c > 0.06 && B.c > 0.06) {
    const turn = hueTurn(A.h, B.h);
    return (t) => lchToRgb({ l: lerp(A.l, B.l, t), c: lerp(A.c, B.c, t), h: A.h + turn * t });
  }
  return (t) => oklabToRgb({ l: lerp(a.l, b.l, t), a: lerp(a.a, b.a, t), b: lerp(a.b, b.b, t) });
}
