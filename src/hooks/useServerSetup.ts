import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createMachineScan } from "../lib/machine-scan";
import { afterInstall, hasProgram, parseAddress, suggestedName, validPort } from "../lib/server-add";
import * as api from "../lib/tauri";
import type { AgentServer, HostPrompt, ServerInspection, ServerLogin, SshDefaults } from "../lib/tauri";

export type SetupPhase =
  | { kind: "choose"; checking: boolean }
  | { kind: "trust"; prompt: HostPrompt; known: string | null; login: ServerLogin; checking: boolean }
  | { kind: "review"; found: ServerInspection; login: ServerLogin; work: SetupWork }
  | { kind: "keys"; found: ServerInspection; login: ServerLogin; server: AgentServer; saving: boolean };

export type SetupWork = { kind: "idle" } | { kind: "adding"; serverId: string | null; install: boolean } | { kind: "moving" };

export type SetupDone = { server: AgentServer; how: "added" | "moved" | "opened" };

const CHOOSE: SetupPhase = { kind: "choose", checking: false };

function storage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

const scan = createMachineScan({
  discover: () => api.discoverSsh(),
  onFound: (fn) => api.onSshFound(fn),
  recognize: (rows) => api.recognizeAgentHosts(rows),
  storage: storage(),
});

/** The add-server and change-address flow. Nothing is saved before the review step is confirmed. */
export function useServerSetup({
  moving,
  defaults,
  saved,
  onDone,
}: {
  moving: AgentServer | null;
  defaults: SshDefaults;
  saved: AgentServer[];
  onDone: (done: SetupDone) => void;
}) {
  const [phase, setPhase] = useState<SetupPhase>(CHOOSE);
  const [host, setHost] = useState("");
  const [user, setUser] = useState(moving?.user ?? defaults.user);
  const [port, setPort] = useState(String(moving?.port ?? 22));
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { found, recognized, scanning, at: scannedAt } = useSyncExternalStore(scan.subscribe, scan.get);
  const savedKey = saved.map((row) => `${row.id} ${row.host}:${row.port}`).sort().join("\n");
  // A reply for an attempt the user walked away from is dropped.
  const attempt = useRef(0);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    if (!moving && defaults.user) setUser((current) => current || defaults.user);
  }, [defaults.user, moving]);

  useEffect(
    () => () => {
      attempt.current += 1;
    },
    [],
  );

  const [started, setStarted] = useState(false);
  useEffect(() => {
    scan.ensure();
    setStarted(true);
  }, []);

  useEffect(() => {
    scan.match(savedKey);
  }, [found, savedKey, scanning]);

  function loginFor(nextHost = host, nextUser = user, nextPort = port): ServerLogin | null {
    const parsed = parseAddress(nextHost);
    const login = (parsed.user ?? nextUser).trim();
    const number = parsed.port ?? validPort(nextPort);
    if (!parsed.host || !login || !number) return null;
    return {
      user: login,
      host: parsed.host,
      port: number,
      secret: password.trim() || null,
      key_path: defaults.key_path ?? null,
    };
  }

  /** Move a typed `user@` or `:port` out of the address and into its own field. */
  function tidyAddress() {
    const parsed = parseAddress(host);
    if (!parsed.user && !parsed.port) return;
    setHost(parsed.host);
    if (parsed.user) setUser(parsed.user);
    if (parsed.port) setPort(String(parsed.port));
  }

  async function inspect(login: ServerLogin) {
    const mine = ++attempt.current;
    setError(null);
    setPhase((now) => (now.kind === "trust" ? { ...now, checking: true } : { kind: "choose", checking: true }));
    try {
      const result = await api.inspectAgentServer(login, moving?.id);
      if (mine !== attempt.current) return;
      if (result.host_prompt) {
        setPhase({ kind: "trust", prompt: result.host_prompt, known: result.prompt_known, login, checking: false });
        return;
      }
      if (!result.inspection) throw new Error("The machine did not say what is installed.");
      const label = found.find((row) => row.host === login.host)?.label ?? "";
      setName(suggestedName(result.inspection, login.host, label));
      setPhase({ kind: "review", found: result.inspection, login, work: { kind: "idle" } });
    } catch (err) {
      if (mine !== attempt.current) return;
      setError(message(err));
      setPhase(CHOOSE);
    }
  }

  function connect(pick?: { host: string; port: number; user?: string }) {
    const nextHost = pick?.host ?? host;
    const nextPort = pick ? String(pick.port) : port;
    const nextUser = pick?.user ?? user;
    const login = loginFor(nextHost, nextUser, nextPort);
    if (!login) {
      setError(validPort(nextPort) ? "Enter an address and an SSH user." : "Enter a port between 1 and 65535.");
      return;
    }
    setHost(login.host);
    setUser(login.user);
    setPort(String(login.port));
    void inspect(login);
  }

  async function trust() {
    if (phase.kind !== "trust" || phase.checking) return;
    const mine = ++attempt.current;
    setError(null);
    setPhase({ ...phase, checking: true });
    try {
      await api.trustAgentHost({ ...phase.login, secret: null }, phase.prompt.fingerprint, phase.prompt.key_type);
      if (mine !== attempt.current) return;
      await inspect(phase.login);
    } catch (err) {
      if (mine !== attempt.current) return;
      setError(message(err));
      setPhase({ ...phase, checking: false });
    }
  }

  function back() {
    attempt.current += 1;
    setError(null);
    setPhase(CHOOSE);
  }

  async function add(install: boolean) {
    if (phase.kind !== "review" || phase.work.kind !== "idle") return;
    const { found: seen, login } = phase;
    setError(null);
    setPhase({ ...phase, work: { kind: "adding", serverId: null, install } });
    let server: AgentServer | null = null;
    try {
      // Unix hosts pair here. Windows hosts pair at the end of the install below.
      server = await api.addAgentServer(name.trim(), login);
      if (install) {
        setPhase({ ...phase, work: { kind: "adding", serverId: server.id, install } });
        const status = await api.installAgentBinary(server.id);
        if (!status.installed) throw new Error("TwanAgent was copied but did not start on this machine.");
        server = afterInstall(server, seen.os, status);
      }
      setPassword("");
      setPhase({ kind: "keys", found: seen, login: { ...login, secret: null }, server, saving: false });
    } catch (err) {
      // A first install that failed should not leave an empty server in the list.
      if (server && !hasProgram(seen)) await api.removeAgentServer(server.id, "keep").catch(() => undefined);
      else if (server) {
        done.current({ server, how: "added" });
        return;
      }
      setError(message(err));
      setPhase({ ...phase, work: { kind: "idle" } });
    }
  }

  async function move(target: AgentServer, allowMismatch: boolean) {
    if (phase.kind !== "review" || phase.work.kind !== "idle") return;
    setError(null);
    setPhase({ ...phase, work: { kind: "moving" } });
    try {
      const server = await api.repointAgentServer(target.id, phase.login, allowMismatch);
      done.current({ server, how: "moved" });
    } catch (err) {
      setError(message(err));
      setPhase({ ...phase, work: { kind: "idle" } });
    }
  }

  async function finish(work?: (server: AgentServer) => Promise<void>) {
    if (phase.kind !== "keys" || phase.saving) return;
    setError(null);
    setPhase({ ...phase, saving: true });
    try {
      await work?.(phase.server);
      done.current({ server: phase.server, how: "added" });
    } catch (err) {
      setError(message(err));
      setPhase({ ...phase, saving: false });
    }
  }

  const working =
    phase.kind === "review" ? phase.work.kind !== "idle" : phase.kind === "keys" ? phase.saving : false;

  return {
    phase,
    working,
    host,
    user,
    port,
    password,
    name,
    error,
    found,
    recognized,
    // Before the first scan starts, the list is still about to fill.
    scanning: scanning || (!started && !found.length),
    scannedAt,
    canConnect: loginFor() != null,
    setHost: (value: string) => {
      setHost(value);
      setError(null);
    },
    setUser,
    setPort: (value: string) => setPort(value.replace(/\D/g, "").slice(0, 5)),
    setPassword,
    setName,
    tidyAddress,
    rescan: scan.rescan,
    connect,
    trust,
    back,
    add,
    move,
    finish,
    open: (server: AgentServer) => done.current({ server, how: "opened" }),
  };
}

export type ServerSetup = ReturnType<typeof useServerSetup>;

function message(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.charAt(0).toUpperCase() + text.slice(1);
}
