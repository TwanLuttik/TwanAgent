import { splitAutolink } from "./bare-link.ts";
import { githubLink, resolveGithubHref, withGithubScheme } from "./github-link.ts";

export type MdNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

type MdFile = { value?: unknown };

/**
 * A remark plugin for links as chat replies and GitHub comments write them.
 * `base` is the GitHub page the text was written on. Relative links resolve against it.
 */
export function remarkLinks(base?: string) {
  return () => (tree: MdNode, file: MdFile) => {
    const source = String(file.value ?? "");
    const walk = (node: MdNode) => {
      if (!node.children || node.type === "link" || node.type === "linkReference") return;
      const next: MdNode[] = [];
      for (const child of node.children) {
        if (child.type === "inlineCode" && child.value) {
          const code = githubCodeLink(child.value);
          if (code) {
            next.push({ type: "link", url: code, title: null, children: [child] });
            continue;
          }
        } else if (child.type === "link" && child.url != null) {
          const [fixed, rest] = trimAutolink(child, source);
          fixHref(fixed, base);
          next.push(fixed);
          if (rest) next.push({ type: "text", value: rest });
          continue;
        } else if (child.type === "definition" && child.url != null) {
          fixHref(child, base);
        }
        walk(child);
        next.push(child);
      }
      node.children = next;
    };
    walk(tree);
  };
}

function fixHref(node: MdNode, base: string | undefined) {
  const raw = withGithubScheme(node.url ?? "");
  const href = /^https?:\/\//i.test(raw) ? raw.replace(/^[a-z]+/i, (scheme) => scheme.toLowerCase()) : raw;
  node.url = (base ? resolveGithubHref(href, base) : null) ?? href;
}

/** An address in backticks is still an address. Only a GitHub one with a repository becomes a link. */
export function githubCodeLink(code: string): string | null {
  const value = code.trim();
  if (/[\s<>{}*$]/.test(value)) return null;
  if (!/^(?:https?:\/\/)?(?:(?:www|redirect)\.)?github\.com\/[^/]+\/[^/]+/i.test(value)) return null;
  return githubLink(value)?.url ?? null;
}

/** GFM runs a bare address into whatever follows it, as in `…/pull/12—merged`. */
function trimAutolink(node: MdNode, source: string): [MdNode, string] {
  const only = node.children?.length === 1 ? node.children[0] : undefined;
  const text = only?.type === "text" ? (only.value ?? "") : "";
  const href = node.url ?? "";
  if (!text || !/^https?:\/\//i.test(href) || !href.endsWith(text)) return [node, ""];
  const first = source[node.position?.start.offset ?? -1];
  if (first === "[" || first === "<") return [node, ""];
  const { core, rest } = splitAutolink(text);
  if (!rest || !/[^/:]\.[^/.:]+|^https?:\/\/[^/:.]+:\d/i.test(core)) return [node, ""];
  return [{ ...node, url: href.slice(0, href.length - text.length) + core, children: [{ type: "text", value: core }] }, rest];
}
