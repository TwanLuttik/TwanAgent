import { readFile } from "node:fs/promises";

/** Node 22 rejects `import { version } from "./package.json"` without an import attribute. React Scan does that. */
export async function load(url, context, nextLoad) {
  if (!url.endsWith(".json")) return nextLoad(url, context);
  const text = await readFile(new URL(url), "utf8");
  const data = JSON.parse(text);
  const named = Object.keys(data)
    .filter((key) => /^[A-Za-z_$][\w$]*$/.test(key))
    .map((key) => `export const ${key} = ${JSON.stringify(data[key])};`)
    .join("\n");
  return {
    format: "module",
    source: `${named}\nexport default ${JSON.stringify(data)};\n`,
    shortCircuit: true,
  };
}
