import { useState, type ComponentProps } from "react";
import type { Editor as LoadedEditor } from "../../components/Editor";
import { CodeSkeleton, DocumentSkeleton } from "../../components/Skeleton";
import { useLazyModule } from "../../hooks/useLazyModule";
import { editorScreen, settingsScreen, uiKitScreen } from "../../lib/lazy-screens";
import { useMain } from "./context";

export function Editor(props: ComponentProps<typeof LoadedEditor>) {
  const loaded = useLazyModule(editorScreen);
  if (loaded) return <loaded.Editor {...props} />;
  // The same frame the editor shows while it reads the file.
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {props.markdownView === "viewer" ? <DocumentSkeleton label="Loading file" centered /> : <CodeSkeleton />}
      <div className="h-7 shrink-0 border-t border-line/70 bg-sidebar/40" />
    </div>
  );
}

export function SettingsDialog() {
  const { showSettings } = useMain();
  // Once opened it stays mounted, so the dialog runs its own opening and closing.
  const [opened, setOpened] = useState(false);
  if (showSettings && !opened) setOpened(true);
  const loaded = useLazyModule(settingsScreen, opened);
  return opened && loaded ? <loaded.SettingsDialog /> : null;
}

export function UiKitScreen({ onClose }: { onClose: () => void }) {
  const loaded = useLazyModule(uiKitScreen);
  return loaded ? <loaded.UiKitScreen onClose={onClose} /> : null;
}
