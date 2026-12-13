/** Stable mark for a bot. The same seed always draws the same face. */

const PALETTE: readonly [string, string, string][] = [
  ["#243056", "#8ea6e0", "#f4f7ff"],
  ["#3a2a22", "#e2a878", "#fff6ee"],
  ["#2c243c", "#b894dc", "#f8f2ff"],
  ["#1c3330", "#74c8b4", "#f2fffb"],
  ["#3a2430", "#e494ae", "#fff2f6"],
  ["#2e2a1e", "#d8c484", "#fffbeb"],
  ["#1c2c3c", "#84b4dc", "#f4f9ff"],
  ["#332416", "#dc986e", "#fff6ef"],
];

/** Heads, drawn as 7 rows of 7. `#` is the body. */
const HEADS = [
  ["       ", "  ###  ", " ##### ", " ##### ", " ##### ", "  ###  ", "       "],
  ["   #   ", " ##### ", " ##### ", " ##### ", " ##### ", " ##### ", " #   # "],
  [" #   # ", " ##### ", " ##### ", " ##### ", " ##### ", "  ###  ", "       "],
  ["  ###  ", " ##### ", " ##### ", " ##### ", " ##### ", " # # # ", " # # # "],
  ["  ###  ", "  ###  ", " ##### ", " ##### ", " ##### ", "  ###  ", " #   # "],
  [" #   # ", "  ###  ", " ##### ", " ##### ", " ##### ", " ##### ", "  # #  "],
] as const;

const EYES: readonly (readonly [number, number])[][] = [
  [[2, 2], [4, 2]],
  [[2, 3], [4, 3]],
  [[1, 2], [2, 2], [4, 2], [5, 2]],
];

const MOUTHS: readonly (readonly [number, number])[][] = [
  [[2, 4], [3, 4], [4, 4]],
  [[2, 4], [3, 5], [4, 4]],
  [[3, 4]],
  [[2, 5], [3, 4], [4, 5]],
];

export type BotAvatarMark = {
  background: string;
  body: string;
  feature: string;
  /** 7×7. 0 is empty, 1 is the body, 2 is an eye or a mouth. */
  cells: number[][];
};

function hashSeed(seed: string): number {
  let hash = 2166136261;
  const text = seed.trim() || "bot";
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function nextRandom(state: { value: number }): number {
  state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0;
  return state.value / 4294967296;
}

function pick<T>(state: { value: number }, rows: readonly T[]): T {
  return rows[Math.floor(nextRandom(state) * rows.length)] ?? rows[0];
}

function paint(cells: number[][], points: readonly (readonly [number, number])[], value: number) {
  for (const [x, y] of points) {
    if (y < 0 || y >= cells.length || x < 0 || x >= cells[y].length) continue;
    cells[y][x] = value;
  }
}

export function botAvatar(seed: string): BotAvatarMark {
  const state = { value: hashSeed(seed) };
  const [background, body, feature] = pick(state, PALETTE);
  const head = pick(state, HEADS);
  const cells = head.map((row) => [...row].map((cell) => (cell === "#" ? 1 : 0)));
  paint(cells, pick(state, EYES), 2);
  paint(cells, pick(state, MOUTHS), 2);
  const extra = Math.floor(nextRandom(state) * 4);
  if (extra === 1) paint(cells, [[3, 0]], 2);
  if (extra === 2) paint(cells, [[1, 4], [5, 4]], 2);
  if (extra === 3) paint(cells, [[3, 1]], 2);
  return { background, body, feature, cells };
}
