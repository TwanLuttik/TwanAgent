import "./src/platform/clock";
import { registerRootComponent } from "expo";
import App from "./src/App";
import { runtime } from "./src/platform/runtime";

// Before any screen mounts: a background launch has none.
void runtime.boot();

registerRootComponent(App);
