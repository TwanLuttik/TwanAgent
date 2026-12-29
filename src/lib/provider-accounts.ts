/** One pasted login. The token stays on disk; only the tail is shown. */
export type ProviderAccount = {
  id: string;
  label: string;
  tail: string;
  kind: string;
};

/** Named logins for one provider. Default is the saved key, then the environment or CLI. */
export type ProviderAccountList = {
  saved_key: boolean;
  accounts: ProviderAccount[];
};
