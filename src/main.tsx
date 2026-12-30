import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AppBoundary } from "./components/AppBoundary";
import { TooltipLayer } from "./components/Tooltip";
import "./index.css";
import "./window-drag";
import { startAccountUsage } from "./lib/account-usage-store";
import { startCommandFeed } from "./lib/command-feed";
import { installDocumentScrollLock } from "./lib/document-scroll";
import { installOverlayScroll } from "./lib/overlay-scroll";
import { applyFileHoverCard, loadFileHoverCard } from "./lib/prefs";
import { applyStoredTheme, applyTheme, loadTheme, markAgentsShell, serializeTheme, setTheme, themeForShell, THEME_SETTING_KEY } from "./lib/theme";
import { customModels, getAppSetting, microphoneInfo, setAppSetting } from "./lib/tauri";
import { AppProvider } from "./state/app-state";

const bootTheme = themeForShell(
  typeof localStorage === "undefined" ? null : localStorage.getItem("twanagent.theme"),
);
applyTheme(bootTheme.selection);
// Allowance checks start before the first paint and keep running while settings
// covers the sidebar. The row only reads the latest snapshot.
startAccountUsage();
startCommandFeed();
void microphoneInfo().catch(() => undefined);
void getAppSetting(THEME_SETTING_KEY)
  .then((stored) => {
    const next = themeForShell(stored || localStorage.getItem("twanagent.theme"));
    if (next.migrated) {
      markAgentsShell();
      setTheme(next.selection);
      return;
    }
    if (stored) {
      applyStoredTheme(stored);
      return;
    }
    const local = localStorage.getItem("twanagent.theme");
    if (local) void setAppSetting(THEME_SETTING_KEY, local);
    else void setAppSetting(THEME_SETTING_KEY, serializeTheme(loadTheme()));
  })
  .catch(() => undefined);
applyFileHoverCard(loadFileHoverCard());
installOverlayScroll();
installDocumentScrollLock();

const root = document.querySelector("#app");
if (!root) throw new Error("#app missing");

// Provider lookups are synchronous, so custom model routes load before the first render.
void customModels()
  .catch(() => undefined)
  .finally(() => {
    createRoot(root).render(
      <StrictMode>
        <AppProvider>
          <AppBoundary>
            <App />
            <TooltipLayer />
          </AppBoundary>
        </AppProvider>
      </StrictMode>,
    );
  });
