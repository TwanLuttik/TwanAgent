import { useEffect } from "react";
import { preloadWhenIdle } from "../lib/lazy-module";
import { editorScreen, settingsScreen } from "../lib/lazy-screens";
import { xtermLib } from "../lib/xterm-lazy";

/** Fetches the screens people use every day once startup has settled. The dev-only screen waits. */
export function usePreloadScreens() {
  useEffect(() => preloadWhenIdle([settingsScreen, xtermLib, editorScreen]), []);
}
