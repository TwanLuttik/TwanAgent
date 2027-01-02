import { ROLE_MODEL_KEYS, readSettings, settingsPatch, type CaptainRules, type CaptainSettings, type CaptainSettingsPatch, type RoleModels, type StoredCaptain } from "./captain-settings.ts";

/** What paired phones did to a captain. Mirrors `PhoneMark` in `captain_db.rs`. */
export type PhoneMark = { rev: number; look: number; made: boolean };

/** The model a captain created on a phone starts with, best first. */
export type PhoneStart = { models: string[]; effort: string; context_window: number | null };

export function phoneStart(models: readonly (string | null | undefined)[], effort: string | null | undefined, contextWindow: number | null | undefined): PhoneStart {
  return {
    models: [...new Set(models.map((id) => (id ?? "").trim()).filter(Boolean))],
    effort: (effort ?? "").trim(),
    context_window: contextWindow && contextWindow > 0 ? contextWindow : null,
  };
}

/**
 * Captains whose name, color, or seed a phone changed since `seen` was filled.
 * The first look at a captain counts too, because its row may be older than the overview.
 */
export function movedLooks(seen: Map<string, number>, captains: readonly StoredCaptain[]): StoredCaptain[] {
  return captains.filter((row) => {
    const look = row.phone?.look ?? 0;
    return look > 0 && seen.get(row.id) !== look;
  });
}

/** Server captains a phone edited since the last poll. */
export function phoneEdited(before: readonly StoredCaptain[], after: readonly StoredCaptain[]): string[] {
  const was = new Map(before.map((row) => [row.id, row.phone?.rev ?? 0]));
  return after.filter((row) => row.remote && (row.phone?.rev ?? 0) > (was.get(row.id) ?? 0) && was.has(row.id)).map((row) => row.id);
}

/** A captain made outside this window, whose row has to be brought in. */
export function madeElsewhere(row: Pick<StoredCaptain, "child" | "phone"> | undefined): boolean {
  return Boolean(row?.child || row?.phone?.made);
}

export type Look = { name: string; avatar: string; color: string; seed: number };
const LOOK = ["name", "avatar", "color", "seed"] as const;

/** The parts of a look the user changed. */
export function lookPatch(before: Look, after: Look): Partial<Look> {
  const out: Record<string, unknown> = {};
  for (const key of LOOK) {
    const a = key === "name" ? before.name.trim() : before[key];
    const b = key === "name" ? after.name.trim() : after[key];
    if (a !== b) out[key] = b;
  }
  return out as Partial<Look>;
}

/** A newer stored look, keeping what the user is editing. */
export function rebaseLook<T extends Look>(before: Look, edited: T, next: Look): T {
  return { ...edited, ...next, ...lookPatch(before, edited) };
}

/** Newer stored settings, keeping what the user is editing. Rules and role models merge per key. */
export function rebaseSettings(before: CaptainSettings, edited: CaptainSettings, next: CaptainSettings): CaptainSettings {
  const base = { ...before, job: before.job.trim() };
  const patch: CaptainSettingsPatch = settingsPatch(base, { ...edited, job: edited.job.trim() });
  const out: CaptainSettings = { ...next, ...patch };
  if (patch.rules) {
    const rules: Record<string, unknown> = { ...next.rules };
    for (const key of Object.keys(patch.rules) as (keyof CaptainRules)[]) {
      if (JSON.stringify(base.rules[key]) !== JSON.stringify(patch.rules[key])) rules[key] = patch.rules[key];
    }
    out.rules = rules as CaptainRules;
  }
  if (patch.role_models) {
    const roles: RoleModels = { ...next.role_models };
    for (const key of ROLE_MODEL_KEYS) {
      const mine = patch.role_models[key];
      if (JSON.stringify(base.role_models?.[key]) === JSON.stringify(mine)) continue;
      if (mine) roles[key] = mine;
      else delete roles[key];
    }
    out.role_models = roles;
  }
  return readSettings(out);
}
