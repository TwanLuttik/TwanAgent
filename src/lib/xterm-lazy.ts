// The stylesheet stays in the main bundle, ahead of index.css, so the app's overrides keep winning.
import "@xterm/xterm/css/xterm.css";
import { lazyModule } from "./lazy-module";

export type { XTerm } from "./xterm-lib";
export type XtermLib = typeof import("./xterm-lib");

export const xtermLib = lazyModule<XtermLib>(() => import("./xterm-lib"));
