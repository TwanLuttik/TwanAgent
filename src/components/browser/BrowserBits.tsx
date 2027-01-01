import type { ButtonHTMLAttributes, Ref } from "react";
import { siteName } from "../../lib/browser";
import { cn } from "../../lib/cn";
import { tip } from "../../lib/tooltip";
import { Symbol } from "../Symbol";
import { IconButton } from "../ui/button";

/** The first letter of a site. Remote icons are not fetched. */
export function SiteMark({ url, size = "sm" }: { url: string; size?: "sm" | "lg" }) {
  const name = siteName(url);
  const local = /^(localhost|127\.|\[::1\])/.test(name);
  let hue = 0;
  for (let i = 0; i < name.length; i++) hue = (hue * 31 + name.charCodeAt(i)) % 360;
  const large = size === "lg";
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center font-semibold uppercase select-none",
        large ? "size-9 rounded-[10px] text-[15px]" : "size-4 rounded-[4px] text-[10px]",
        local && "bg-ink/[0.07] text-muted",
      )}
      style={local ? undefined : { background: `hsl(${hue} 55% 55% / 0.18)`, color: `hsl(${hue} 60% 58%)` }}
    >
      {local ? <Symbol name="terminal" className={large ? "size-4" : "size-3"} /> : name.charAt(0)}
    </span>
  );
}

/** Toolbar control. The native tooltip is used because the page would cover a drawn one. */
export function ToolButton({
  icon,
  label,
  keys,
  on,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string; keys?: string; on?: boolean; ref?: Ref<HTMLButtonElement> }) {
  return (
    <IconButton tone="flat" label={label} title={keys ? `${label} (${keys})` : label} className={cn(on && "bg-wash text-ink!", className)} {...props}>
      <Symbol name={icon} className="size-3.5" />
    </IconButton>
  );
}

/** Small pill beside MCP and Skills that opens the browser. */
export function BrowserLauncher({ tabs, onOpen }: { tabs: number; onOpen: () => void }) {
  return (
    <button
      type="button"
      aria-label="Open browser"
      {...tip("Open browser", { keys: "mod+shift+B", side: "bottom" })}
      onClick={onOpen}
      className="chat-dock pointer-events-auto flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[14px] px-2.5 text-[11px] whitespace-nowrap"
    >
      <Symbol name="globe" className="size-3.5 shrink-0 opacity-80" />
      <span>
        Browser
        {tabs ? <span className="ml-1.5 tabular-nums opacity-60">{tabs}</span> : null}
      </span>
    </button>
  );
}
