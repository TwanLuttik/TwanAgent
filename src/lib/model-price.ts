export type ModelPrice = {
  /** USD per million input tokens. */
  input: number;
  /** USD per million output tokens. */
  output: number;
};

type PriceRule = {
  test: RegExp;
  price: ModelPrice;
};

/** Standard API rates. Longer prompts and fast tiers cost more; this is the base price. */
const RULES: PriceRule[] = [
  { test: /opus[- ]?4([.-]5)?\b|opus 4\.5/i, price: { input: 5, output: 25 } },
  { test: /opus[- ]?5([.-]5)?\b|opus 5\.5/i, price: { input: 4, output: 20 } },
  { test: /sonnet[- ]?4([.-]5)?\b|sonnet 4\.5/i, price: { input: 3, output: 15 } },
  { test: /sonnet[- ]?5([.-]5)?\b|sonnet 5\.5/i, price: { input: 2, output: 10 } },
  { test: /minimax[- ]?m3\.1[- ]?flash|m3\.1 flash/i, price: { input: 0.15, output: 0.6 } },
  { test: /minimax[- ]?m4\b|\bm4\b/i, price: { input: 0.8, output: 3.1 } },
  { test: /minimax[- ]?m3(?!\.)\b|\bm3(?!\.)\b/i, price: { input: 0.3, output: 1.2 } },
  { test: /gpt-6-astra|6 astra/i, price: { input: 10, output: 50 } },
  { test: /gpt-6\.1-sol|6\.1 sol/i, price: { input: 2, output: 10 } },
  { test: /gpt-6\.1-terra|6\.1 terra/i, price: { input: 1, output: 5 } },
  { test: /gpt-6-luna|6 luna/i, price: { input: 0.1, output: 0.5 } },
  { test: /deepseek[- ]?v4[- ]?pro/i, price: { input: 1.32, output: 3.96 } },
  { test: /deepseek/i, price: { input: 0.3, output: 1.2 } },
  // Promotional beta price, the same as `MODEL_RATES`.
  { test: /grok[- ]?5[- ]beta\b/i, price: { input: 1, output: 3 } },
  { test: /grok[- ]?4\.[567]\b/i, price: { input: 2, output: 6 } },
  { test: /grok[- ]?4\.3\b/i, price: { input: 1.25, output: 2.5 } },
];

export function modelPrice(id: string, name = ""): ModelPrice | null {
  const text = `${id} ${name}`;
  return RULES.find((rule) => rule.test.test(text))?.price ?? null;
}

/** Short input price for a row. Whole tens stay compact; smaller rates keep cents. */
export function formatTokenPrice(amount: number): string {
  if (!Number.isFinite(amount) || amount < 0) return "";
  if (amount >= 10 && Math.abs(amount - Math.round(amount)) < 0.001) return `$${Math.round(amount)}`;
  return `$${amount.toFixed(2)}`;
}

export function modelPriceTitle(price: ModelPrice): string {
  return `Input ${formatTokenPrice(price.input)}, output ${formatTokenPrice(price.output)} per million tokens`;
}

/** Both rates, as shown on a model row. */
export function modelPriceLabel(price: ModelPrice): string {
  return `${formatTokenPrice(price.input)} / ${formatTokenPrice(price.output)}`;
}
