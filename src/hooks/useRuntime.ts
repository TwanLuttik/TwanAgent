import { useCallback, useEffect, useRef, useState } from "react";
import { contextWindowChoices, resolveContextWindow } from "../lib/context";
import { loadContextWindow, loadEffort, loadModel } from "../lib/prefs";
import { defaultEffortFor, providerReadinessChanged } from "../lib/provider";
import { effortForModel } from "../lib/turn";
import * as api from "../lib/tauri";
import type { Runtime } from "../lib/tauri";

/** Shown only when no runtime has loaded and the probe itself fails. */
function grokFallbackRuntime(): Runtime {
  return {
    installed: false,
    logged_in: false,
    version: null,
    email: null,
    default_model: "grok-4.7",
    default_effort: "high",
    models: [
      {
        id: "grok-4.7",
        name: "Grok 4.7",
        efforts: [
          { id: "xhigh", label: "Extra high" },
          { id: "high", label: "High" },
          { id: "medium", label: "Medium" },
          { id: "low", label: "Low" },
        ],
        context_window: 256000,
        context_windows: [256000, 500000],
        provider: "xai",
      },
      {
        id: "grok-4.6",
        name: "Grok 4.6",
        efforts: [
          { id: "xhigh", label: "Extra high" },
          { id: "high", label: "High" },
          { id: "medium", label: "Medium" },
          { id: "low", label: "Low" },
        ],
        context_window: 256000,
        context_windows: [256000, 500000],
        provider: "xai",
      },
      {
        id: "grok-4.5",
        name: "Grok 4.5",
        efforts: [
          { id: "high", label: "High" },
          { id: "medium", label: "Medium" },
          { id: "low", label: "Low" },
        ],
        context_window: 256000,
        context_windows: [256000, 500000],
        provider: "xai",
      },
    ],
    has_key: false,
    ready: false,
    hint: "Install the Grok CLI, or add an xAI API key in Settings.",
  };
}

/** Grok install, login, and the model list. Checked once when the app opens. */
export function useRuntime() {
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [contextWindow, setContextWindow] = useState(0);

  const applyRuntime = useCallback((next: Runtime) => {
    setRuntime(next);
    const savedModel = loadModel();
    const nextModel = next.models.some((m) => m.id === savedModel) ? savedModel : next.default_model;
    const chosen = next.models.find((m) => m.id === nextModel) ?? next.models[0];
    const savedEffort = loadEffort();
    // A model with its own default level ignores the app-wide one.
    const ownEffort = defaultEffortFor(chosen?.id ?? "");
    setModel(nextModel);
    setEffort(effortForModel(savedEffort, chosen?.efforts, ownEffort || next.default_effort, chosen?.id));
    const choices = contextWindowChoices(chosen?.context_windows, chosen?.context_window);
    setContextWindow(resolveContextWindow(choices, loadContextWindow(), chosen?.context_window, nextModel));
  }, []);

  const reloadRuntime = useCallback((force = false) => {
    void api
      .runtime(force)
      .then(applyRuntime)
      .catch(() => {
        // A failed probe must not wipe a MiniMax or Claude login with a Grok-only snapshot.
        setRuntime((current) => current ?? grokFallbackRuntime());
      });
  }, [applyRuntime]);

  const latest = useRef(runtime);
  latest.current = runtime;
  const rechecking = useRef(false);
  /** Look for a login made outside the app. The chosen model and effort stay as they are. */
  const recheckRuntime = useCallback(() => {
    if (rechecking.current) return;
    rechecking.current = true;
    void api
      .runtime(false)
      .then((next) => {
        if (providerReadinessChanged(latest.current?.providers, next.providers)) setRuntime(next);
      })
      .catch(() => undefined)
      .finally(() => {
        rechecking.current = false;
      });
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Paint the last snapshot before the CLI and model probes, so the composer
    // does not jump from empty to filled. The live probe replaces it.
    void api.runtimeCached().then((cached) => {
      if (!cancelled && cached) applyRuntime(cached);
    }).catch(() => undefined);
    reloadRuntime();
    return () => {
      cancelled = true;
    };
  }, [reloadRuntime, applyRuntime]);

  return { runtime, model, setModel, effort, setEffort, contextWindow, setContextWindow, reloadRuntime, recheckRuntime };
}
