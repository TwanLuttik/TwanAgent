import { useState, type ReactNode } from "react";

/**
 * Replaces one piece of text with the next: the new one rises in while the old
 * one leaves upward. Status labels change many times a minute across parallel
 * chats, so this is two CSS animations instead of script-driven motion.
 * The parent decides how the two cells overlap.
 */
export function RiseSwap({
  value,
  className,
  title,
  render,
}: {
  value: string;
  className: string;
  title?: string;
  render?: (value: string) => ReactNode;
}) {
  const [swap, setSwap] = useState({ shown: value, leaving: "", step: 0 });
  if (swap.shown !== value) setSwap({ shown: value, leaving: swap.shown, step: swap.step + 1 });
  const cell = (text: string) => (render ? render(text) : text);
  return (
    <>
      {swap.leaving ? (
        <span
          key={swap.step - 1}
          aria-hidden
          className={`rise-out ${className}`}
          onAnimationEnd={(event) => {
            if (event.target !== event.currentTarget) return;
            setSwap((now) => (now.step === swap.step ? { ...now, leaving: "" } : now));
          }}
        >
          {cell(swap.leaving)}
        </span>
      ) : null}
      <span key={swap.step} className={swap.step ? `rise-in ${className}` : className} title={title}>
        {cell(value)}
      </span>
    </>
  );
}
