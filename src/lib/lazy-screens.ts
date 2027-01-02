import { lazyModule } from "./lazy-module";

// Screens most launches do not open right away. Their code stays out of the startup bundle.
export const editorScreen = lazyModule(() => import("../components/Editor"));
export const settingsScreen = lazyModule(() => import("../views/settings/SettingsDialog"));
export const uiKitScreen = lazyModule(() => import("../views/UiKitScreen"));
