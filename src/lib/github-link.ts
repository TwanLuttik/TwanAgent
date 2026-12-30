/** A GitHub address in a reply. A pull request opens in the app. Anything else is a page. */
export type GithubPull = { kind: "pull"; owner: string; repo: string; number: number; url: string };
export type GithubLink = GithubPull | { kind: "page"; url: string };

const PULL_NUMBER = /^[1-9]\d{0,9}$/;

/** `redirect.github.com` is the same site under the name bots such as Renovate and Dependabot link to. */
const HOSTS = new Set(["github.com", "www.github.com", "redirect.github.com", "github.com."]);

const SCHEMELESS = /^(?:\/\/)?(?:(?:www|redirect)\.)?github\.com\//i;

function slugPart(part: string): boolean {
  if (part.length === 0 || part.length > 100) return false;
  if (part.startsWith(".") || part.endsWith(".")) return false;
  return /^[A-Za-z0-9._-]+$/.test(part);
}

/** Repositories may start with a dot, such as an organization's `.github`. */
function repoPart(part: string): boolean {
  return slugPart(part.startsWith(".") ? part.slice(1) : part);
}

/** The address with a scheme. `[PR](github.com/owner/repo)` leaves `https://` out. */
export function withGithubScheme(raw: string): string {
  const value = raw.trim();
  return SCHEMELESS.test(value) ? `https://${value.replace(/^\/\//, "")}` : raw;
}

/** `github.com` links only. A pull request is `owner/repo/pull/n`, including its files or commits tab. */
export function githubLink(raw: string): GithubLink | null {
  let url: URL;
  try {
    url = new URL(withGithubScheme(raw).trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.port || url.username || url.password) return null;
  let parts = url.pathname.split("/").filter((part) => part.length > 0);
  let page = url.toString();
  if (url.hostname === "api.github.com") {
    // Only the pull request itself. Other API addresses are data, not pages.
    if (parts[0] !== "repos" || parts[3] !== "pulls" || parts.length !== 5) return null;
    return pullFrom([parts[1] ?? "", parts[2] ?? "", "pull", parts[4] ?? ""]);
  }
  if (!HOSTS.has(url.hostname)) return null;
  if (url.hostname !== "github.com") {
    const canonical = new URL(page);
    canonical.hostname = "github.com";
    page = canonical.toString();
  }
  return pullFrom(parts) ?? { kind: "page", url: page };
}

function pullFrom(parts: string[]): GithubPull | null {
  const [owner = "", repo = "", section = "", id = ""] = parts;
  if (section !== "pull" && section !== "pulls") return null;
  // `/pull/12.diff` and `/pull/12.patch` are downloads on purpose, so they fail this test and stay pages.
  if (!PULL_NUMBER.test(id)) return null;
  const number = Number(id);
  if (!slugPart(owner) || !repoPart(repo) || number > 4_294_967_295) return null;
  return { kind: "pull", owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}` };
}

export function githubPull(raw: string): GithubPull | null {
  const link = githubLink(raw);
  return link?.kind === "pull" ? link : null;
}

/**
 * Where a link written on the GitHub page `base` leads. `../tree/HEAD/src` and `/owner/repo`
 * are relative to that page. Null when the link is not something a browser opens.
 */
export function resolveGithubHref(href: string, base: string): string | null {
  const value = withGithubScheme(href.trim());
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // Keep an absolute address as written.
  if (/^https?:\/\//.test(value)) return value;
  return url.toString();
}
