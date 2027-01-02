// The glistening captain mark, trimmed from src/lib/captain-avatar.ts to one solid color.

const SIZE = 32;
const FRAMES = 120;
const FRAME_MS = 70;
const BAYER = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
const TAU = Math.PI * 2;
const RADIUS = SIZE / 2 - 0.6;
const CENTER = SIZE / 2;

const mix = (from, to, t) => from.map((v, i) => Math.round(v + (to[i] - v) * t));
const pack = ([r, g, b]) => ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;

function random(seed) {
  let a = (Math.imul(seed | 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sphereLight(x, y) {
  const nx = (x + 0.5 - CENTER) / RADIUS, ny = (y + 0.5 - CENTER) / RADIUS;
  const d = nx * nx + ny * ny;
  if (d > 1) return null;
  const nz = Math.sqrt(1 - d);
  const lit = nx * -0.52 + ny * -0.6 + nz * 0.6;
  const bounce = Math.max(0, nx * 0.55 + ny * 0.6 - 0.2) * (1 - nz) * 0.7;
  return Math.max(0, Math.min(1, (lit + 0.05) / 1.05)) ** 1.25 + bounce;
}

function makeGlisten(seed) {
  const rand = random(seed);
  const between = (lo, hi) => lo + (hi - lo) * rand();
  const waves = [];
  for (let i = 0; i < 4; i++) {
    const a = between(0, TAU);
    waves.push({ x: Math.cos(a), y: Math.sin(a), freq: between(3, 7), speed: (rand() < 0.5 ? -1 : 1) * (1 + (i % 2)), phase: between(0, TAU) });
  }
  const sweepAngle = between(0.3, 1.3);
  const glints = [];
  const spot = (margin, apart = 0) => {
    for (let tries = 0; ; tries++) {
      const a = between(0, TAU), r = Math.sqrt(rand()) * (RADIUS - margin);
      const x = Math.floor(CENTER + Math.cos(a) * r), y = Math.floor(CENTER + Math.sin(a) * r);
      if (tries < 40 && glints.some((g) => Math.hypot(g.x - x, g.y - y) < apart)) continue;
      if (tries > 40 || (sphereLight(x, y) ?? 1) < 0.7) return [x, y];
    }
  };
  const stars = 14;
  for (let i = 0; i < stars; i++) {
    const [x, y] = spot(4, i < 2 ? 9 : 0);
    const at = i === 0 ? 0 : i === 1 ? 0.97 : (i + between(-0.3, 0.3)) / stars;
    glints.push({ x, y, at: (at + 1) % 1, life: between(0.16, 0.24), beats: 1, reach: i % 3 === 0 ? 3 : 2 });
  }
  for (let i = 0; i < 40; i++) {
    const [x, y] = spot(1.5);
    glints.push({ x, y, at: rand(), life: between(0.15, 0.35), beats: 2 + Math.floor(rand() * 3), reach: i % 6 === 0 ? 1 : 0 });
  }
  return { waves, glints, sweep: { x: Math.cos(sweepAngle), y: Math.sin(sweepAngle), phase: rand() } };
}

function drawFrame({ waves, glints, sweep }, t) {
  const pixels = new Uint8Array(SIZE * SIZE);
  const sweepAt = ((t * 2 + sweep.phase) % 1) * 4 - 2;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const light = sphereLight(x, y);
      if (light === null) continue;
      const nx = (x + 0.5 - CENTER) / RADIUS, ny = (y + 0.5 - CENTER) / RADIUS;
      const bend = 1 + 0.6 * (nx * nx + ny * ny);
      const u = nx * bend, v = ny * bend;
      let shimmer = 0;
      for (const w of waves) shimmer += Math.sin((u * w.x + v * w.y) * w.freq + w.phase + t * TAU * w.speed);
      shimmer /= waves.length;
      const ridge = Math.max(0, 1 - Math.abs(shimmer) * 5);
      const off = u * sweep.x + v * sweep.y - sweepAt + shimmer * 0.3;
      const sheen = Math.exp(-(off * off) / 0.05);
      const spot = Math.exp(-((nx + 0.36) ** 2 + (ny + 0.42) ** 2) / 0.03);
      const shade = light * 1.05 + 0.04 + shimmer * 0.14 + ridge * 0.14 * (0.5 + light) + sheen * 0.28 + spot * 0.3;
      const threshold = (BAYER[y % 4][x % 4] + 0.5) / 16;
      let level = shade <= threshold * 0.6 ? 3 : shade <= threshold ? 4 : shade > threshold + 0.6 ? 2 : 1;
      if (spot > 0.55 || (sheen > 0.7 && ridge > 0.4 && shade > threshold + 0.6)) level = 5;
      pixels[y * SIZE + x] = level;
    }
  }
  const put = (x, y, level) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
    const i = y * SIZE + x;
    if (pixels[i] && pixels[i] !== 5) pixels[i] = level;
  };
  for (const g of glints) {
    const cycle = (t - g.at) * g.beats;
    const gap = Math.abs(cycle - Math.round(cycle)) / (g.life / 2);
    if (gap >= 1) continue;
    const glow = 1 - gap;
    put(g.x, g.y, glow > 0.3 ? 5 : 2);
    const rays = Math.round(g.reach * Math.min(1, glow * 1.4));
    for (let r = 1; r <= rays; r++) {
      const level = r === 1 && rays > 1 ? 5 : 2;
      put(g.x + r, g.y, level); put(g.x - r, g.y, level); put(g.x, g.y + r, level); put(g.x, g.y - r, level);
    }
  }
  return pixels;
}

/** Draws the mark on a canvas. Returns a function that starts or stops the shimmer. */
export function mountAvatar(canvas, color, seed) {
  canvas.width = canvas.height = SIZE;
  const g = canvas.getContext("2d");
  if (!g) return () => {};
  const image = g.createImageData(SIZE, SIZE);
  const buf = new Uint32Array(image.data.buffer);
  const dark = [14, 16, 22];
  const ink = [0, pack(color), pack(mix(color, [236, 240, 255], 0.5)), pack(mix(color, dark, 0.72)), pack(mix(color, dark, 0.42)), pack(mix(color, [255, 255, 255], 0.88))];
  const glisten = makeGlisten(seed);
  const frames = [];
  let frame = 0, timer = 0, visible = false, live = false;

  const draw = () => {
    const at = (frame + seed) % FRAMES;
    const px = (frames[at] ??= drawFrame(glisten, at / FRAMES));
    for (let i = 0; i < px.length; i++) buf[i] = ink[px[i]];
    g.putImageData(image, 0, 0);
  };
  const sync = () => {
    const run = live && visible && !document.hidden;
    if (run && !timer) timer = setInterval(() => { frame++; draw(); }, FRAME_MS);
    if (!run && timer) { clearInterval(timer); timer = 0; }
  };
  draw();
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; sync(); }).observe(canvas);
  document.addEventListener("visibilitychange", sync);
  return (on) => { live = on; sync(); };
}
