// Hermes has no Intl.DisplayNames, so the common languages are named here.

const NAMES: Record<string, [name: string, own: string, home: string]> = {
  ar: ["Arabic", "العربية", "SA"], ca: ["Catalan", "Català", "ES"], cs: ["Czech", "Čeština", "CZ"], da: ["Danish", "Dansk", "DK"],
  de: ["German", "Deutsch", "DE"], el: ["Greek", "Ελληνικά", "GR"], en: ["English", "English", "US"], es: ["Spanish", "Español", "ES"],
  fi: ["Finnish", "Suomi", "FI"], fr: ["French", "Français", "FR"], he: ["Hebrew", "עברית", "IL"], hi: ["Hindi", "हिन्दी", "IN"],
  hr: ["Croatian", "Hrvatski", "HR"], hu: ["Hungarian", "Magyar", "HU"], id: ["Indonesian", "Bahasa Indonesia", "ID"], it: ["Italian", "Italiano", "IT"],
  ja: ["Japanese", "日本語", "JP"], ko: ["Korean", "한국어", "KR"], ms: ["Malay", "Bahasa Melayu", "MY"], nb: ["Norwegian", "Norsk", "NO"],
  nl: ["Dutch", "Nederlands", "NL"], pl: ["Polish", "Polski", "PL"], pt: ["Portuguese", "Português", "BR"], ro: ["Romanian", "Română", "RO"],
  ru: ["Russian", "Русский", "RU"], sk: ["Slovak", "Slovenčina", "SK"], sv: ["Swedish", "Svenska", "SE"], th: ["Thai", "ไทย", "TH"],
  tr: ["Turkish", "Türkçe", "TR"], uk: ["Ukrainian", "Українська", "UA"], vi: ["Vietnamese", "Tiếng Việt", "VN"], yue: ["Cantonese", "粵語", "CN"],
  zh: ["Chinese", "中文", "CN"],
};

const REGIONS: Record<string, string> = {
  AE: "UAE", AT: "Austria", AU: "Australia", BE: "Belgium", BR: "Brazil", CA: "Canada", CH: "Switzerland", CL: "Chile", CN: "China",
  CO: "Colombia", DE: "Germany", ES: "Spain", FR: "France", GB: "UK", HK: "Hong Kong", ID: "Indonesia", IE: "Ireland", IN: "India",
  MX: "Mexico", NL: "Netherlands", NZ: "New Zealand", PH: "Philippines", PT: "Portugal", SA: "Saudi Arabia", SG: "Singapore",
  TW: "Taiwan", US: "US", ZA: "South Africa",
};

/** Offered when the recognizer won't list its languages. */
export const COMMON_LOCALES = Object.keys(NAMES).filter((k) => k !== "yue").map((k) => `${k}-${NAMES[k][2]}`).concat(["en-GB", "pt-PT", "es-MX", "zh-TW"]);

function parts(tag: string) {
  const bits = tag.trim().replace(/_/g, "-").split(/[-]/).filter(Boolean);
  let lang = (bits[0] ?? "").toLowerCase();
  if (lang === "no") lang = "nb";
  if (lang === "iw") lang = "he";
  if (lang === "in") lang = "id";
  const region = (bits.slice(1).find((b) => /^[A-Za-z]{2}$/.test(b)) ?? "").toUpperCase();
  const script = bits.slice(1).find((b) => /^[A-Za-z]{4}$/.test(b))?.toLowerCase() ?? "";
  return { lang, region, script };
}

export const languageCode = (tag: string) => parts(tag).lang;

/** The supported locale closest to `tag`, or "". */
export function matchLocale(tag: string, supported: readonly string[]): string {
  const want = parts(tag);
  if (!want.lang) return "";
  const same = supported.filter((s) => parts(s).lang === want.lang);
  if (!same.length) return "";
  const at = (region: string) => same.find((s) => parts(s).region === region);
  const home = want.lang === "zh" && want.script === "hant" ? "TW" : NAMES[want.lang]?.[2] ?? "";
  return (want.region && at(want.region)) || at(home) || same[0];
}

/** What to listen for: the saved choice, else the phone's languages, else English. */
export function pickLocale(saved: string, device: readonly string[], supported: readonly string[]): string {
  const list = supported.length ? supported : COMMON_LOCALES;
  if (saved) {
    const hit = supported.length ? matchLocale(saved, supported) : saved;
    if (hit) return hit;
  }
  for (const tag of device) {
    const hit = matchLocale(tag, list);
    if (hit) return hit;
  }
  return matchLocale("en-US", list) || list[0];
}

export type Language = { locale: string; name: string; own: string };

export function languageName(tag: string, withRegion = true): string {
  const { lang, region } = parts(tag);
  const name = NAMES[lang]?.[0];
  if (!name) return tag;
  return withRegion && region ? `${name} (${REGIONS[region] ?? region})` : name;
}

/** "EN", or "EN-GB" when two choices share a language. */
export function shortName(tag: string, others: readonly string[] = []): string {
  const { lang, region } = parts(tag);
  const clash = others.some((o) => o !== tag && parts(o).lang === lang);
  return (clash && region ? `${lang}-${region}` : lang).toUpperCase();
}

/** The handful worth one tap: current, recent, the phone's own, and English. */
export function quickLocales(current: string, recent: readonly string[], device: readonly string[], supported: readonly string[]): string[] {
  const list = supported.length ? supported : COMMON_LOCALES;
  const out: string[] = [];
  const add = (tag: string) => {
    const hit = tag && matchLocale(tag, list);
    if (hit && !out.includes(hit) && out.length < 4) out.push(hit);
  };
  add(current);
  recent.forEach(add);
  device.forEach(add);
  if (!out.some((l) => languageCode(l) === "en")) add("en-US");
  // Stable order, so chips don't jump when tapped.
  return out.sort();
}

/** Every language, the suggested ones first. */
export function languageList(supported: readonly string[], first: readonly string[]): { top: Language[]; rest: Language[] } {
  const list = [...new Set(supported.length ? supported : COMMON_LOCALES)];
  const count = new Map<string, number>();
  for (const l of list) count.set(languageCode(l), (count.get(languageCode(l)) ?? 0) + 1);
  const row = (locale: string): Language => {
    const code = languageCode(locale);
    const name = languageName(locale, (count.get(code) ?? 0) > 1);
    const own = NAMES[code]?.[1] ?? "";
    return { locale, name, own: name.startsWith(own) ? "" : own };
  };
  const top = first.filter((l) => list.includes(l));
  return { top: top.map(row), rest: list.filter((l) => !top.includes(l)).map(row).sort((a, b) => a.name.localeCompare(b.name)) };
}

export type DictationPrefs = { locale: string; recent: string[]; removeFillers: boolean };

export function parsePrefs(raw: string | null | undefined): DictationPrefs {
  let o: Record<string, unknown> = {};
  try {
    const v: unknown = raw ? JSON.parse(raw) : {};
    if (v && typeof v === "object") o = v as Record<string, unknown>;
  } catch {
    // Unreadable prefs fall back to the defaults.
  }
  const tag = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8}){0,3}$/.test(v);
  return {
    locale: tag(o.locale) ? o.locale : "",
    recent: Array.isArray(o.recent) ? o.recent.filter(tag).slice(0, 3) : [],
    removeFillers: typeof o.removeFillers === "boolean" ? o.removeFillers : true,
  };
}

export function chooseLocale(p: DictationPrefs, locale: string, previous: string): DictationPrefs {
  return { ...p, locale, recent: [...new Set([locale, previous, ...p.recent].filter(Boolean))].slice(0, 3) };
}
