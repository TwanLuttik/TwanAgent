import { useEffect, useRef, useState } from "react";
import { PROVIDER_ACCESS, type ProviderAccessMethod } from "../lib/provider-access";
import { Symbol } from "./Symbol";

/** Info control for the account list. Opens what each provider allows under its terms. */
export function ProviderAccessNote() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
    };
    const onPointer = (event: PointerEvent) => {
      const panel = root.current?.parentElement?.querySelector("[data-provider-access]");
      if (event.target instanceof Node && (root.current?.contains(event.target) || panel?.contains(event.target))) return;
      setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);
  return (
    <>
      <button
        ref={root}
        type="button"
        aria-expanded={open}
        aria-label="What each provider allows"
        title="What each provider allows"
        onClick={() => setOpen((value) => !value)}
        className={`flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-wash hover:text-ink ${
          open ? "bg-wash text-ink" : "text-muted"
        }`}
      >
        <Symbol name="info.circle" className="size-3.5" />
      </button>
      {open ? (
        <div
          data-provider-access
          data-escape-layer
          className="absolute inset-x-0 top-full z-20 mt-2 rounded-xl border border-line/70 bg-panel px-3 py-2.5 shadow-lg"
        >
          <p className="m-0 text-[12px] font-medium text-ink">What each provider allows</p>
          <p className="mt-0.5 mb-2 text-[11px] leading-snug text-muted">
            For a third-party app. A saved API token is used before a CLI login. Not legal advice.
          </p>
          <ul className="m-0 grid list-none gap-2 p-0">
            {PROVIDER_ACCESS.map((access) => (
              <li key={access.id}>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-[12px] font-medium text-ink">{access.name}</span>
                  <span className="flex shrink-0 gap-1">
                    {access.methods.map((method) => (
                      <MethodChip key={method.id} method={method} />
                    ))}
                  </span>
                </div>
                <p className="mt-0.5 mb-0 text-[11px] leading-snug text-muted">{access.summary}</p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

function MethodChip({ method }: { method: ProviderAccessMethod }) {
  const tone =
    method.state === "yes" ? "bg-ok/15 text-ok" : method.state === "no" ? "bg-wash text-muted/80" : "bg-wash text-ink/80";
  const word = method.state === "yes" ? "Yes" : method.state === "no" ? "No" : "Their app";
  return (
    <span className={`rounded-full px-1.5 py-px text-[10px] leading-4 font-medium ${tone}`} title={method.detail}>
      {method.label} {word}
    </span>
  );
}
