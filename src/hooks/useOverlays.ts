import { useCallback, useMemo, useRef, useState } from "react";
import {
  closeEveryOverlay,
  closeOverlay,
  dismissProjectOverlay,
  openProjectOverlay,
  overlayFlags,
  overlayHeld,
  overlayNone,
  refuseLeavingOverlay,
  showOverlay,
  type AppOverlay,
} from "../lib/overlay";
import {
  goToSection,
  isUsageTab,
  reopenSettings,
  SETTINGS_START,
  settingsFlags,
  type SettingsNav,
  type SettingsTab,
} from "../lib/settings-nav";

/** Opening one screen closes the others. Every screen floats over the chat. */
export function useOverlays() {
  const [overlay, setState] = useState<AppOverlay>(overlayNone);
  const [nav, setNavState] = useState(SETTINGS_START);
  // Callers pick a section and open Settings in the same tick.
  const latest = useRef({ overlay, nav });
  const settingsTab = nav.tab;
  const flags = useMemo(() => {
    const shown = overlayFlags(overlay);
    return { ...shown, ...settingsFlags(shown.showSettings, settingsTab) };
  }, [overlay, settingsTab]);
  const setOverlay = useCallback((change: (current: AppOverlay) => AppOverlay) => {
    if (overlayHeld()) return;
    latest.current.overlay = change(latest.current.overlay);
    setState(latest.current.overlay);
  }, []);
  const setNav = useCallback((change: (current: SettingsNav) => SettingsNav) => {
    latest.current.nav = change(latest.current.nav);
    setNavState(latest.current.nav);
  }, []);

  const closeOverlays = useCallback(() => {
    setOverlay((current) => closeEveryOverlay(current));
  }, [setOverlay]);
  const closeSettings = useCallback(() => {
    setOverlay((current) => closeOverlay(current, "settings"));
  }, [setOverlay]);
  const closeServers = useCallback(() => {
    if (latest.current.nav.tab === "servers") closeSettings();
  }, [closeSettings]);
  const closeUsage = useCallback(() => {
    if (isUsageTab(latest.current.nav.tab)) closeSettings();
  }, [closeSettings]);
  const closeDocs = useCallback(() => {
    setOverlay((current) => closeOverlay(current, "docs"));
  }, [setOverlay]);
  const closeProjectSettings = useCallback(() => {
    setOverlay((current) => closeOverlay(current, "project"));
  }, [setOverlay]);

  const setSettingsTab = useCallback((tab: SettingsTab) => {
    if (tab === latest.current.nav.tab) return;
    const go = () => setNav((current) => goToSection(current, tab));
    if (!refuseLeavingOverlay(go)) go();
  }, [setNav]);
  const openSection = useCallback((tab: SettingsTab) => {
    const go = () => {
      setNav((current) => goToSection(current, tab));
      setOverlay((current) => showOverlay(current, "settings"));
    };
    if (tab === latest.current.nav.tab || !refuseLeavingOverlay(go)) go();
  }, [setNav, setOverlay]);

  const openSettings = useCallback(() => {
    if (overlayHeld()) return;
    if (latest.current.overlay.kind !== "settings") setNav(reopenSettings);
    setOverlay((current) => showOverlay(current, "settings"));
  }, [setNav, setOverlay]);
  const openServers = useCallback(() => openSection("servers"), [openSection]);
  const openUsage = useCallback(() => {
    const { overlay: now, nav: at } = latest.current;
    if (now.kind === "settings" && isUsageTab(at.tab)) return;
    openSection("usage");
  }, [openSection]);
  const openDocs = useCallback(() => {
    setOverlay((current) => showOverlay(current, "docs"));
  }, [setOverlay]);
  const openProjectSettings = useCallback((path: string, name: string) => {
    setOverlay((current) => openProjectOverlay(current, path, name));
  }, [setOverlay]);
  const dismissProjectSettings = useCallback((path: string, same: (left: string, right: string) => boolean) => {
    setOverlay((current) => dismissProjectOverlay(current, path, same));
  }, [setOverlay]);

  return {
    overlay,
    ...flags,
    settingsTab,
    setSettingsTab,
    closeOverlays,
    closeSettings,
    closeServers,
    closeUsage,
    closeDocs,
    closeProjectSettings,
    openSettings,
    openServers,
    openUsage,
    openDocs,
    openProjectSettings,
    dismissProjectSettings,
  };
}
