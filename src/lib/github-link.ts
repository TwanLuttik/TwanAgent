/** A GitHub address in a reply. A pull request opens in the app. Anything else is a page. */
export type GithubLink =
  | { kind: "pull"; owner: string; repo: string; number: number; url: string }
  | { kind: "page"; url: string };

const PULL_NUMBER = /^[1-9]\d{0,9}$/;

function slugPart(part: string): boolean {
  if (part.length === 0 || part.length > 100) return false;
  if (part.startsWith(".") || part.endsWith(".")) return false;
  for (const char of part) {
    const ok =
      (char >= "a" && char <= "z") ||
      (char >= "A" && char <= "Z") ||
      (char >= "0" && char <= "9") ||
      char === "-" ||
      char === "_" ||
      char === ".";
    if (!ok) return false;
  }
  return true;
}

/** `github.com` links only. A pull request is `owner/repo/pull/n`, including its files or commits tab. */
export function githubLink(raw: string): GithubLink | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return null;
  const parts = url.pathname.split("/").filter((part) => part.length > 0);
  if (parts.length >= 4 && parts[2] === "pull" && PULL_NUMBER.test(parts[3] ?? "")) {
    const owner = parts[0] ?? "";
    const repo = parts[1] ?? "";
    const number = Number(parts[3]);
    if (!slugPart(owner) || !slugPart(repo) || !Number.isSafeInteger(number) || number > 4_294_967_295) {
      return { kind: "page", url: url.toString() };
    }
    return {
      kind: "pull",
      owner,
      repo,
      number,
      url: `https://github.com/${owner}/${repo}/pull/${number}`,
    };
  }
  return { kind: "page", url: url.toString() };
}

export function githubPull(raw: string): Extract<GithubLink, { kind: "pull" }> | null {
  const link = githubLink(raw);
  return link?.kind === "pull" ? link : null;
}
