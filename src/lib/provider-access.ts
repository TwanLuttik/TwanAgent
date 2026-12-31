import type { ProviderId } from "./provider.ts";

/**
 * How a third-party app may sign in, as a plain reading of each provider's terms.
 * `yes` is allowed here. `own` is their app or plan, not the developer login.
 * `no` is not a sign-in for this app.
 */
export type ProviderAccessState = "yes" | "own" | "no";

export type ProviderAccessMethod = {
  id: "cli" | "token";
  label: "CLI" | "Token";
  state: ProviderAccessState;
  detail: string;
};

export type ProviderAccess = {
  id: ProviderId;
  name: string;
  /** One line under the chips. */
  summary: string;
  methods: readonly ProviderAccessMethod[];
};

export const PROVIDER_ACCESS: readonly ProviderAccess[] = [
  {
    id: "xai",
    name: "Grok",
    summary: "The API token is the developer login. SuperGrok is for xAI's own apps, and it is used here only when no key is saved.",
    methods: [
      {
        id: "cli",
        label: "CLI",
        state: "own",
        detail: "SuperGrok login, for xAI's own apps.",
      },
      {
        id: "token",
        label: "Token",
        state: "yes",
        detail: "xAI API key, billed per token, separate from the plan.",
      },
    ],
  },
  {
    id: "anthropic",
    name: "Claude",
    summary: "An API token is the developer login. A Claude subscription works through your own signed-in Claude Code, and is used when no key is saved.",
    methods: [
      {
        id: "cli",
        label: "CLI",
        state: "yes",
        detail: "Chats run through the Claude Code you signed in to and share the plan's 5-hour and weekly limits. Claude Code handles the sign-in.",
      },
      {
        id: "token",
        label: "Token",
        state: "yes",
        detail: "Anthropic API key, billed per token, separate from the plan.",
      },
    ],
  },
  {
    id: "minimax",
    name: "MiniMax",
    summary: "Both are allowed for your own tools. The plan login and a pay-as-you-go key are billed apart.",
    methods: [
      {
        id: "cli",
        label: "CLI",
        state: "yes",
        detail: "mmx login. Shares the plan's 5-hour and weekly windows.",
      },
      {
        id: "token",
        label: "Token",
        state: "yes",
        detail: "Pay-as-you-go API key, separate from the plan.",
      },
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    summary: "An API token is the only sign-in. A ChatGPT subscription is not an API login.",
    methods: [
      {
        id: "cli",
        label: "CLI",
        state: "no",
        detail: "No CLI. ChatGPT Plus or Pro does not sign this app in.",
      },
      {
        id: "token",
        label: "Token",
        state: "yes",
        detail: "OpenAI API key.",
      },
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    summary: "An API token is the only sign-in. DeepSeek's own chat app is not an API login.",
    methods: [
      {
        id: "cli",
        label: "CLI",
        state: "no",
        detail: "No CLI for this app.",
      },
      {
        id: "token",
        label: "Token",
        state: "yes",
        detail: "DeepSeek API key.",
      },
    ],
  },
];

const STATE_LABEL: Record<ProviderAccessState, string> = {
  yes: "Yes",
  own: "Their app",
  no: "No",
};

/** "CLI No · Token Yes" for a provider row. */
export function providerAccessLine(access: ProviderAccess): string {
  return access.methods.map((method) => `${method.label} ${STATE_LABEL[method.state]}`).join(" · ");
}
