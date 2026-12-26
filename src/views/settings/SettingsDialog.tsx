import { useEffect, useRef, useState } from "react";
import { Symbol } from "../../components/Symbol";
import { NavItem } from "../../components/ui";
import { visibleSettingsTabs } from "../../lib/settings-nav";
import { versionCore } from "../../lib/update";
import { useMain } from "../main/context";
import { UpdateCheckButton, UpdateNotice } from "../main/UpdateRow";
import { SettingsView, SETTINGS_TABS, type SettingsTab } from "../SettingsView";

/**
 * Settings fills the main canvas and stays mounted after the first open.
 * Hiding it does not tear the page down or restart its checks.
 */
export function SettingsDialog() {
  const {
    closeSettings,
    downloadSpeech,
    folderOpen,
    permission,
    pickPermission,
    pickSpeechModel,
    reloadRuntime,
    settingsTab,
    setSettingsTab,
    showSettings,
    speechDownloading,
    speechModel,
    speechModels,
    speechProgress,
  } = useMain();
  const [alive, setAlive] = useState(showSettings);
  if (showSettings && !alive) setAlive(true);
  if (!alive) return null;

  const close = folderOpen || !showSettings ? undefined : closeSettings;

  return (
    <div role="region" aria-label="Settings" className="settings-page flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <SettingsView
          embedded
          active={showSettings}
          tab={settingsTab}
          onTab={setSettingsTab}
          permission={permission}
          onPermission={pickPermission}
          speechModel={speechModel}
          speechModels={speechModels}
          speechProgress={speechProgress}
          speechDownloading={speechDownloading}
          onSpeechModel={pickSpeechModel}
          onSpeechDownload={downloadSpeech}
          onKeyChange={reloadRuntime}
          onClose={close}
        />
      </div>
    </div>
  );
}

/** Section list for the main sidebar. The page itself stays in the canvas. */
export function SettingsSidebar() {
  const { closeSettings, folderOpen, settingsTab, setSettingsTab, showSettings } = useMain();
  if (!showSettings) return null;
  const close = folderOpen ? undefined : closeSettings;
  return (
    <SettingsNav tab={settingsTab} onTab={setSettingsTab} onBack={() => close?.()} active={showSettings} />
  );
}

function SettingsNav({
  tab,
  onTab,
  onBack,
  active,
}: {
  tab: SettingsTab;
  onTab: (id: SettingsTab) => void;
  onBack: () => void;
  active: boolean;
}) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const shown = visibleSettingsTabs(SETTINGS_TABS, query);
  useEffect(() => {
    if (!active) {
      setQuery("");
      return;
    }
    search.current?.focus();
  }, [active]);
  return (
    <div className="settings-nav flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="px-3 pt-3 pb-2">
        <button
          type="button"
          onClick={onBack}
          className="mb-2 flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-[8px] px-1.5 text-left text-[13px] text-ink hover:bg-wash"
        >
          <Symbol name="chevron.left" className="size-3.5 shrink-0 text-muted" />
          Settings
        </button>
        <label className="flex h-8 items-center gap-2 rounded-[8px] border border-line/50 bg-inset px-2.5 text-muted">
          <Symbol name="magnifyingglass.fill" className="size-3.5 shrink-0" />
          <input
            ref={search}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search settings"
            aria-label="Search settings"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-muted"
          />
        </label>
      </div>
      <nav className="min-h-0 flex-1 overflow-auto px-2 pb-3" aria-label="Settings">
        {shown.length === 0 ? (
          <p className="px-2 py-2 text-[12px] text-muted">No matching pages</p>
        ) : (
          shown.map((opt, index) => {
            const on = tab === opt.id;
            const groupStart = index === 0 || shown[index - 1]?.group !== opt.group;
            return (
              <div key={opt.id}>
                {groupStart ? (
                  <div className={`px-2 pb-1 text-[12px] font-medium text-muted ${index === 0 ? "pt-1" : "pt-4"}`}>
                    {opt.group}
                  </div>
                ) : null}
                <NavItem
                  on={on}
                  hint={opt.hint}
                  label={opt.label}
                  onClick={() => onTab(opt.id)}
                  icon={<Symbol name={opt.icon} className={`size-4 shrink-0 ${on ? "text-ink" : "text-muted"}`} />}
                />
              </div>
            );
          })
        )}
      </nav>
      <div className="px-2 pt-1 pb-2">
        <p className="px-2 pb-1 text-[11px] tabular-nums text-muted/70">{versionCore(__APP_VERSION_LABEL__)}</p>
        <UpdateNotice />
        <UpdateCheckButton />
      </div>
    </div>
  );
}
