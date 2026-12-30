import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "../../lib/cn";
import { controlTransition, focusRing } from "./styles";

type Variant = "default" | "primary" | "danger" | "danger-fill" | "ghost" | "link" | "toolbar" | "toolbar-danger";
type Size = "md" | "sm";

/** Hairline around the face, plus a faint top light so the edge is not a flat stroke. */
const edged = "border shadow-[inset_0_1px_0_rgb(255_255_255/0.08)]";

const variants: Record<Variant, string> = {
  /* The rim is a top-to-bottom gradient. Hover only lifts those same stops. */
  default: "btn-edge text-ink",
  primary:
    "btn-primary border border-black/15 bg-[#f4f4f5] font-medium text-[#1a1a1a] shadow-[inset_0_1px_0_rgb(255_255_255/0.9)] hover:bg-white disabled:hover:bg-[#f4f4f5]",
  danger: `${edged} border-err/50 bg-err/10 text-err hover:bg-err/15 disabled:hover:bg-err/10`,
  "danger-fill": `${edged} border-white/20 bg-err font-medium text-white hover:bg-[#ff5249] disabled:hover:bg-err`,
  ghost: "btn-edge btn-edge-ghost text-ink",
  link: "border-0 bg-transparent p-0 text-ink hover:underline",
  toolbar: "border-0 bg-transparent text-ink hover:bg-wash-strong disabled:hover:bg-transparent",
  "toolbar-danger": "border-0 bg-transparent text-err hover:bg-err/10 disabled:hover:bg-transparent",
};

export function Button({
  variant = "default",
  size = "md",
  className = "",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size }) {
  const shape =
    variant === "link"
      ? "text-[13px]"
      : variant === "toolbar" || variant === "toolbar-danger"
        ? "inline-flex h-8 min-w-7 items-center justify-center gap-1.5 rounded-[8px] px-2 text-[12px]"
        : size === "sm"
          ? "inline-flex h-7 items-center justify-center gap-1.5 rounded-[8px] px-2 text-[12px]"
          : "inline-flex h-8 items-center justify-center gap-1.5 rounded-[8px] px-2.5 text-[13px]";
  /* The edge class owns its transition so the gradient stops can ease. */
  const motion = variant === "default" || variant === "ghost" ? "" : controlTransition;
  return (
    <button
      type={type}
      className={cn(
        shape,
        "cursor-pointer disabled:cursor-default disabled:opacity-40",
        motion,
        focusRing,
        variants[variant],
        className,
      )}
      {...props}
    />
  );
}

const iconSize = {
  md: "size-7 rounded-[6px]",
  sm: "size-5 rounded-[5px]",
} as const;

const iconTone = {
  flat: "text-muted hover:bg-wash hover:text-ink",
  quiet: "border border-line/80 text-muted hover:bg-wash hover:text-ink",
  ink: "border border-line/80 text-ink hover:bg-wash",
  accent: "border border-white/20 bg-accent text-on-accent shadow-[inset_0_1px_0_rgb(255_255_255/0.08)] hover:bg-accent-hover hover:text-on-accent",
  danger: "border border-white/25 bg-err text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.08)] hover:bg-err/90 hover:text-white",
  selected: "border border-line bg-select text-ink",
} as const;

/** Square control for close, back, send, and toolbar icons. */
export function IconButton({
  label,
  className = "",
  type = "button",
  size = "md",
  tone = "quiet",
  children,
  ref,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  children: ReactNode;
  size?: keyof typeof iconSize;
  tone?: keyof typeof iconTone;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref}
      type={type}
      {...props}
      aria-label={props["aria-label"] ?? label}
      title={props.title ?? label}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center disabled:cursor-default disabled:opacity-40",
        iconSize[size],
        iconTone[tone],
        controlTransition,
        focusRing,
        className,
      )}
    >
      {children}
    </button>
  );
}
