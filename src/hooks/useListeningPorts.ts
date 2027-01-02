import { useCallback, useEffect, useSyncExternalStore } from "react";
import { samePorts } from "../lib/same-ports";
import { listListeningPorts, type ListeningPort } from "../lib/tauri";

const POLL_MS = 1000;

let ports: ListeningPort[] = [];
const listeners = new Set<() => void>();
let timer = 0;
let subscribers = 0;

function publish(next: ListeningPort[]) {
  // Most polls find the same list. Keeping it spares every reader a render each second.
  if (samePorts(ports, next)) return;
  ports = next;
  listeners.forEach((listener) => listener());
}

function tick() {
  if (document.hidden) {
    timer = window.setTimeout(tick, POLL_MS);
    return;
  }
  void listListeningPorts()
    .then((rows) => {
      if (subscribers > 0) publish(rows);
    })
    .catch(() => {
      if (subscribers > 0) publish([]);
    })
    .finally(() => {
      if (subscribers > 0) timer = window.setTimeout(tick, POLL_MS);
    });
}

function start() {
  if (timer) return;
  tick();
}

function stop() {
  window.clearTimeout(timer);
  timer = 0;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Listening ports from every chat and terminal. One poll, shared by every control. */
export function useListeningPorts() {
  useEffect(() => {
    subscribers += 1;
    start();
    return () => {
      subscribers -= 1;
      if (subscribers === 0) stop();
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      publish(await listListeningPorts());
    } catch {
      publish([]);
    }
  }, []);

  return { ports: useSyncExternalStore(subscribe, () => ports), refresh };
}
