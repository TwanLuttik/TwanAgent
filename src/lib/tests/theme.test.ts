import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import {
  exportThemeText,
  flipCustomTheme,
  relativeLuminance,
  themeBlend,
  themeShare,
  generateTheme,
  importThemeText,
  loadTheme,
  loadStoredCustom,
  markAgentsShell,
  parseAccent,
  parseHex,
  PRESETS,
  randomCustomTheme,
  saveTheme,
  themeForShell,
  toCustom,
} from "../theme.ts";
import { hueTurn, rgbToLch } from "../oklch.ts";

function seeded(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}

const lch = (hex: string) => rgbToLch(parseHex(hex)!);
const contrast = (a: string, b: string) => {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

function luma(hex: string): number {
  const c = parseHex(hex);
  if (!c) return 0;
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

function mockStorage() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { value: localStorage, configurable: true });
}

describe("theme share text", () => {
  const theme = { mode: "dark" as const, accent: "#836ed8", canvas: "#1a191f", sidebar: "#23222b" };

  it("writes one line another person can paste", () => {
    assert.equal(exportThemeText(theme), "twanagent-theme dark #836ed8 #1a191f #23222b");
  });

  it("reads that line back into a custom theme", () => {
    assert.deepEqual(importThemeText(exportThemeText(theme)), { id: "custom", ...theme });
  });

  it("reads labeled lines and json", () => {
    const labeled = "mode: dark\naccent: #836ed8\nbackground: #1a191f\nsidebar: #23222b";
    const json = JSON.stringify({ mode: "dark", accent: "#836ed8", canvas: "#1a191f", sidebar: "#23222b" });
    assert.deepEqual(importThemeText(labeled), { id: "custom", ...theme });
    assert.deepEqual(importThemeText(json), { id: "custom", ...theme });
  });

  it("rejects a line that is missing a color", () => {
    assert.equal(importThemeText("twanagent-theme dark #836ed8"), null);
    assert.equal(importThemeText("not a theme"), null);
  });
});

describe("generateTheme extras", () => {
  it("keeps the agents daylight surfaces when only an accent is set", () => {
    const tokens = generateTheme("light", { accent: "#a8c6fe" });
    assert.equal(tokens.canvas, PRESETS.day.canvas);
    assert.equal(tokens.sidebar, PRESETS.day.sidebar);
    assert.equal(tokens.accent, "#a8c6fe");
  });

  it("uses a custom background and sidebar", () => {
    const tokens = generateTheme("dark", {
      accent: "#a8c6fe",
      canvas: "#111118",
      sidebar: "#2a2038",
    });
    assert.equal(tokens.canvas, "#111118");
    assert.equal(tokens.sidebar, "#2a2038");
    assert.equal(tokens.accent, "#a8c6fe");
  });

  it("uses a dark selection wash on a dark theme", () => {
    const tokens = generateTheme("dark", { accent: "#a8c6fe" });
    assert.ok(luma(tokens.select) < 0.32, `select ${tokens.select} is too light`);
    assert.notEqual(tokens.select, "#c8daf5");
    assert.ok(
      luma(tokens.select) < luma(tokens.accent) - 0.15,
      `select ${tokens.select} is too close to accent ${tokens.accent}`,
    );
  });

  it("keeps a light selection wash on a light theme", () => {
    const tokens = generateTheme("light", { accent: "#007aff" });
    assert.ok(luma(tokens.select) > 0.55, `select ${tokens.select} is too dark`);
  });

  it("picks light text on a dark custom background", () => {
    const tokens = generateTheme("light", { accent: "#007aff", canvas: "#1a1224" });
    assert.ok(parseAccent(tokens.ink));
    const ink = parseAccent(tokens.ink)!;
    const canvas = parseAccent(tokens.canvas)!;
    assert.notEqual(ink, canvas);
    assert.match(tokens.ink, /^#[0-9a-f]{6}$/);
    assert.ok(tokens.ink !== "#3f3f42");
  });
});

describe("randomCustomTheme", () => {
  it("builds a valid palette and keeps the requested mode", () => {
    let n = 0;
    const rand = () => {
      n += 0.17;
      return n % 1;
    };
    const theme = randomCustomTheme("dark", rand);
    assert.equal(theme.id, "custom");
    assert.equal(theme.mode, "dark");
    assert.ok(parseAccent(theme.accent));
    assert.ok(parseAccent(theme.canvas ?? ""));
    assert.ok(parseAccent(theme.sidebar ?? ""));
    const again = randomCustomTheme("dark", rand);
    assert.notEqual(again.accent, theme.accent);
  });

  it("covers the whole color wheel with readable palettes", () => {
    const rand = seeded(7);
    for (const mode of ["dark", "light"] as const) {
      const sectors = new Set<number>();
      for (let i = 0; i < 200; i++) {
        const theme = themeShare(randomCustomTheme(mode, rand));
        const tokens = generateTheme(mode, theme);
        sectors.add(Math.floor(lch(theme.accent).h / 60));
        assert.equal(tokens.accent, theme.accent, "the shown accent is the generated one");
        assert.ok(lch(theme.canvas).c < 0.04, `canvas ${theme.canvas} is too chromatic`);
        assert.ok(lch(theme.sidebar).c < 0.05, `sidebar ${theme.sidebar} is too chromatic`);
        assert.ok(lch(theme.sidebar).l < lch(theme.canvas).l);
        assert.ok(contrast(tokens.ink, tokens.canvas) > 12);
        assert.ok(contrast(tokens.muted, tokens.canvas) > 4, `muted ${tokens.muted} on ${tokens.canvas}`);
        assert.ok(contrast(tokens.accent, tokens.canvas) > 3, `accent ${tokens.accent} on ${tokens.canvas}`);
        if (mode === "dark") assert.ok(luma(theme.canvas) < 0.2);
        else assert.ok(luma(theme.canvas) > 0.9);
      }
      assert.equal(sectors.size, 6);
    }
  });

  it("moves away from the accent shown now", () => {
    const rand = seeded(3);
    let accent = PRESETS.agents.accent;
    for (let i = 0; i < 50; i++) {
      const next = randomCustomTheme("dark", rand, accent).accent;
      assert.ok(Math.abs(hueTurn(lch(accent).h, lch(next).h)) > 50);
      accent = next;
    }
  });
});

describe("changing themes", () => {
  it("keeps hues when flipping between light and dark", () => {
    const dark = { mode: "dark" as const, accent: "#c08cf5", canvas: "#1c1724", sidebar: "#130f1a" };
    const light = themeShare(flipCustomTheme(dark, "light"));
    assert.equal(light.mode, "light");
    assert.ok(Math.abs(hueTurn(lch(dark.accent).h, lch(light.accent).h)) < 8);
    assert.ok(luma(light.canvas) > 0.9 && luma(light.sidebar) < luma(light.canvas));
    const plain = flipCustomTheme(themeShare({ id: "carbon" }), "light");
    assert.equal(plain.canvas, PRESETS.day.canvas);
    assert.equal(plain.sidebar, PRESETS.day.sidebar);
  });

  it("leaves neutral custom surfaces neutral", () => {
    const tokens = generateTheme("dark", themeShare({ id: "agents" }));
    assert.equal(tokens.ink, PRESETS.agents.ink);
    assert.equal(tokens.muted, PRESETS.agents.muted);
    assert.equal(tokens.panel, PRESETS.agents.panel);
  });

  it("blends from one palette to the next", () => {
    const from = generateTheme("dark", { accent: "#ff5a5a", canvas: "#101010" });
    const to = generateTheme("dark", { accent: "#4a8cff", canvas: "#202020" });
    const blend = themeBlend(from, to);
    assert.equal(blend(0).accent, from.accent);
    assert.equal(blend(0).canvas, from.canvas);
    assert.equal(blend(1), to);
    const mid = blend(0.5);
    assert.ok(luma(mid.canvas) > luma(from.canvas) && luma(mid.canvas) < luma(to.canvas));
    assert.ok(lch(mid.accent).c > 0.1, `mid accent ${mid.accent} went gray`);
  });
});

describe("custom theme persistence", () => {
  beforeEach(() => mockStorage());

  it("saves and reloads background and sidebar", () => {
    saveTheme({
      id: "custom",
      mode: "dark",
      accent: "#a8c6fe",
      canvas: "#111118",
      sidebar: "#2a2038",
    });
    assert.deepEqual(loadTheme(), {
      id: "custom",
      mode: "dark",
      accent: "#a8c6fe",
      canvas: "#111118",
      sidebar: "#2a2038",
    });
  });

  it("still loads an older custom that only stored an accent", () => {
    localStorage.setItem("twanagent.theme", JSON.stringify({ id: "custom", mode: "dark", accent: "#bf5af2" }));
    assert.deepEqual(loadTheme(), { id: "custom", mode: "dark", accent: "#bf5af2" });
    assert.deepEqual(loadStoredCustom(), { mode: "dark", accent: "#bf5af2" });
  });

  it("copies a preset's surfaces when turning it into Custom", () => {
    const custom = toCustom({ id: "carbon" });
    assert.equal(custom.mode, "dark");
    assert.equal(custom.accent, PRESETS.carbon.accent);
    assert.equal(custom.canvas, PRESETS.carbon.canvas);
    assert.equal(custom.sidebar, PRESETS.carbon.sidebar);
  });
});

describe("agents shell", () => {
  beforeEach(() => mockStorage());

  it("moves an empty shell onto Agents once", () => {
    const first = themeForShell(null);
    assert.equal(first.migrated, true);
    assert.equal(first.selection.id, "agents");
    markAgentsShell();
    const again = themeForShell(null);
    assert.equal(again.migrated, false);
    assert.equal(again.selection.id, "agents");
  });

  it("sends a removed preset to Agents and keeps a chosen one", () => {
    const removed = themeForShell(JSON.stringify({ id: "midnight" }));
    assert.equal(removed.migrated, false);
    assert.equal(removed.selection.id, "agents");
    const day = themeForShell(JSON.stringify({ id: "day" }));
    assert.equal(day.migrated, false);
    assert.equal(day.selection.id, "day");
    assert.equal(PRESETS.agents.canvas, "#0a0a0a");
    assert.equal(PRESETS.agents.sidebar, "#000000");
    assert.equal(PRESETS.agents.panel, "#111111");
    assert.equal(PRESETS.agents.accent, "#346bf1");
    assert.equal(PRESETS.carbon.accent, PRESETS.agents.accent);
    assert.equal(PRESETS.day.accent, PRESETS.agents.accent);
    assert.equal(PRESETS.mist.accent, PRESETS.agents.accent);
  });
});
