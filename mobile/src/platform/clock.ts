// Imported first, before anything captures the global timers.
import { installClock } from "../alerts/clock";
import { alertsPlatform } from "./alerts";

function install() {
  if (!alertsPlatform) return () => {};
  try {
    return installClock().pump;
  } catch {
    return () => {};
  }
}

export const pump = install();
