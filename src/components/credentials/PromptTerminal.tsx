import { useEffect, useRef, useState } from "react";
import { terminalOutput, watchTerminalOutput } from "../../lib/credential-store";
import { terminalLink } from "../../lib/credentials";
import { withModule } from "../../lib/lazy-module";
import { xtermLib, type XTerm } from "../../lib/xterm-lazy";
import { openUrl, ptyResize, ptyWrite, ptyWriteBytes } from "../../lib/tauri";
import { attachTerminalLinks, attachXtermInput } from "../../lib/term-io";
import { watchTerminalBox, xtermTheme } from "../Terminal";

/** The live terminal of a command the user is answering. */
export function PromptTerminal({ id, pty, onLink }: { id: string; pty: string; onLink: (url: string) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const linkRef = useRef(onLink);
  linkRef.current = onLink;
  const [empty, setEmpty] = useState(() => !terminalOutput(id));

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    return withModule(xtermLib, ({ XTerm, FitAddon }) => {
      const term = new XTerm({
        cursorBlink: true,
        fontSize: 12,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
        theme: xtermTheme(),
        scrollback: 4000,
        macOptionClickForcesSelection: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    const size = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) fit.fit();
    };
    size();
    termRef.current = term;
    const resize = () => void ptyResize(pty, term.cols, term.rows).catch(() => undefined);
    term.onResize(resize);
    resize();

    let timer = 0;
    const findLink = () => {
      timer = 0;
      linkRef.current(terminalLink(terminalOutput(id)));
    };
    const held = terminalOutput(id);
    if (held) {
      setEmpty(false);
      term.write(held);
      findLink();
    }
    const unwatch = watchTerminalOutput(id, (data) => {
      setEmpty(false);
      term.write(data);
      if (!timer) timer = window.setTimeout(findLink, 250);
    });
    attachXtermInput(
      term,
      (data) => void ptyWrite(pty, data).catch(() => undefined),
      (data) => void ptyWriteBytes(pty, data).catch(() => undefined),
    );
    const unlink = attachTerminalLinks(term, (url) => void openUrl(url));
    const unsize = watchTerminalBox(el, size);
    if (el.clientWidth > 0) term.focus();
    return () => {
      window.clearTimeout(timer);
      unwatch();
      unsize();
      unlink();
      term.dispose();
      termRef.current = null;
    };
    });
  }, [id, pty]);

  return (
    <div className="relative mx-3 mt-2 h-[min(240px,32vh)]" onMouseDown={() => termRef.current?.focus()}>
      {empty ? <p className="pointer-events-none absolute top-0 left-4 m-0 text-[12px] text-muted/70">Starting…</p> : null}
      <div ref={host} className="term size-full" />
    </div>
  );
}
