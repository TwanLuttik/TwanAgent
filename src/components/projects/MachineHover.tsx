import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { dialogSurfaceClass } from "../ui/styles";
import { holdHostWatch } from "../../lib/host-watch";
import { historyFromSamples, keepLiveNumbers, pushHostHistory, withHostSample } from "../../lib/machine-card";
import {
  listAgentServers,
  machineCard,
  onServerHost,
  serverHost,
  watchServerHost,
  type MachineCard as MachineCardData,
} from "../../lib/tauri";
import { MachineCard } from "./MachineCard";

/** The machine card that follows a cloud icon. The pointer can cross onto the card. */
export function MachineHover({
  host,
  port = 22,
  name = "",
  online = null,
  children,
  className = "",
}: {
  host: string;
  port?: number;
  /** Shown at once. The live sample must not be what first names the server. */
  name?: string;
  online?: boolean | null;
  children: ReactNode;
  className?: string;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const closeTimer = useRef(0);
  const [box, setBox] = useState<{ top: number; right: number; above: boolean } | null>(null);
  const [card, setCard] = useState<MachineCardData | null>(null);
  const [pending, setPending] = useState(false);
  const [history, setHistory] = useState<{ cpu: number[]; memory: number[] }>({ cpu: [], memory: [] });
  const open = box != null;
  useEffect(() => {
    setCard(null);
    setHistory({ cpu: [], memory: [] });
  }, [host, port]);
  useEffect(() => {
    if (!open || !host) return;
    let stop = false;
    let busy = false;
    let sawLive = false;
    let timer = 0;
    let unlisten: (() => void) | undefined;
    let release: (() => void) | undefined;
    const pull = () => {
      if (busy || sawLive) return;
      busy = true;
      setPending(true);
      void machineCard(host, port)
        .then((next) => {
          if (stop) return;
          setCard((current) => (sawLive ? keepLiveNumbers(current, next) : next));
          if (!sawLive) setHistory((prev) => pushUsage(prev, next));
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false;
          if (!stop) setPending(false);
        });
    };
    const applySample = (sample: Parameters<typeof withHostSample>[1]) => {
      sawLive = true;
      window.clearInterval(timer);
      setCard((current) => withHostSample(current, sample, name || host));
      setHistory((prev) => pushHostHistory(prev, sample));
      setPending(false);
    };
    pull();
    void listAgentServers()
      .then(async (rows) => {
        if (stop) return;
        const server = rows.find((row) => row.paired && sameMachine(row, host, port));
        if (!server?.machine_id) {
          timer = window.setInterval(pull, 2000);
          return;
        }
        const machineId = server.machine_id;
        release = holdHostWatch([server.id], watchServerHost);
        const stored = await serverHost(server.id).catch(() => null);
        if (stop) return;
        if (stored?.latest) {
          sawLive = true;
          setCard((current) => withHostSample(current, stored.latest!, name || host));
          setHistory(historyFromSamples([stored.latest]));
          setPending(false);
        } else {
          timer = window.setInterval(pull, 2000);
        }
        unlisten = await onServerHost((event) => {
          if (stop || event.machine_id !== machineId) return;
          applySample(event.sample);
        });
      })
      .catch(() => {
        if (!stop && !sawLive) timer = window.setInterval(pull, 2000);
      });
    return () => {
      stop = true;
      window.clearInterval(timer);
      unlisten?.();
      release?.();
    };
  }, [open, host, port, name]);
  useEffect(() => () => window.clearTimeout(closeTimer.current), []);
  function place() {
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    const margin = 8;
    const below = window.innerHeight - rect.bottom;
    const above = below < 260 && rect.top > below;
    const right = Math.min(window.innerWidth - margin, Math.max(rect.right + 8, margin + 220));
    setBox({ top: above ? rect.top - 6 : rect.bottom + 6, right, above });
  }
  function armClose() {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setBox(null), 140);
  }
  function keepOpen() {
    window.clearTimeout(closeTimer.current);
  }
  return (
    <span
      ref={anchor}
      className={className}
      onMouseEnter={() => {
        keepOpen();
        place();
      }}
      onMouseLeave={armClose}
    >
      {children}
      {typeof document !== "undefined"
        ? createPortal(
            <AnimatePresence>
              {box ? (
                <motion.div
                  key="cloud-card"
                  role="dialog"
                  aria-label="Machine"
                  initial={{ opacity: 0, y: box.above ? 6 : -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: box.above ? 4 : -4 }}
                  transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                  onMouseEnter={keepOpen}
                  onMouseLeave={armClose}
                  className={`pointer-events-auto fixed z-50 w-[220px] text-left font-normal ${dialogSurfaceClass}`}
                  style={
                    box.above
                      ? { bottom: window.innerHeight - box.top, right: window.innerWidth - box.right }
                      : { top: box.top, right: window.innerWidth - box.right }
                  }
                >
                  <div className={`absolute inset-x-0 h-2 ${box.above ? "-bottom-2" : "-top-2"}`} aria-hidden />
                  <MachineCard
                    card={card}
                    pending={pending}
                    history={history}
                    knownName={name}
                    knownOnline={online}
                  />
                </motion.div>
              ) : null}
            </AnimatePresence>,
            document.body,
          )
        : null}
    </span>
  );
}

function sameMachine(row: { host: string; port: number }, host: string, port: number): boolean {
  return row.host.trim().toLowerCase() === host.trim().toLowerCase() && row.port === port;
}

function pushUsage(
  prev: { cpu: number[]; memory: number[] },
  card: MachineCardData,
): { cpu: number[]; memory: number[] } {
  const cpu = card.cpu_percent == null ? prev.cpu : [...prev.cpu, card.cpu_percent / 100].slice(-36);
  const memory =
    card.memory_used == null || card.memory_total <= 0
      ? prev.memory
      : [...prev.memory, card.memory_used / card.memory_total].slice(-36);
  return { cpu, memory };
}
