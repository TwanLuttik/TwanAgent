import { useState } from "react";
import { forecastTitle } from "../../components/AccountForecast";
import { ServersPane } from "../../components/ServersDialog";
import { Symbol } from "../../components/Symbol";
import { ScreenDialog, ScreenDialogBody, SideTabs, useDialogPresence, type ScreenDialogMotion } from "../../components/ui";
import { useAccountForecasts } from "../../hooks/useUsage";
import { leaveGuard } from "../../lib/overlay";
import { loadSettingsSidebar, saveSettingsSidebar } from "../../lib/prefs";
import {
  isUsageTab,
  parseSidebarMemory,
  SETTINGS_TABS,
  settingsTitle,
  sidebarCollapsed,
  storeSidebarMemory,
  toggleSidebar,
} from "../../lib/settings-nav";
import { useMain } from "../main/context";
import { UpdateCheckButton, UpdateNotice } from "../main/UpdateRow";
import { SettingsView } from "../SettingsView";
import { UsagePane } from "../usage/UsageDialog";

const SECTIONS = SETTINGS_TABS.map((tab) => ({
  ...tab,
  name: tab.title,
  icon: <Symbol name={tab.icon} className="size-[17px] shrink-0" />,
}));

export function SettingsDialog() {
  const { closeSettings, folderOpen, showSettings } = useMain();
  const { mounted, motion } = useDialogPresence(showSettings);
  if (!mounted) return null;
  return <OpenSettingsDialog onClose={folderOpen ? undefined : closeSettings} motion={motion} />;
}

function OpenSettingsDialog({ onClose, motion }: { onClose?: () => void; motion: ScreenDialogMotion }) {
  const {
    applyWorkspace,
    downloadSpeech,
    permission,
    pickPermission,
    pickSpeechModel,
    reloadRuntime,
    settingsTab,
    setSettingsTab,
    speechDownloading,
    speechModel,
    speechModels,
    speechProgress,
  } = useMain();
  const forecasts = useAccountForecasts();
  const [memory, setMemory] = useState(() => parseSidebarMemory(loadSettingsSidebar()));
  const collapsed = sidebarCollapsed(memory, settingsTab);
  const warnings = forecasts.headline.count;
  const sections =
    warnings > 0
      ? SECTIONS.map((tab) =>
          tab.id === "limits"
            ? {
                ...tab,
                badge: (
                  <span className="font-semibold text-warn" title={forecastTitle(forecasts.headline)}>
                    {warnings}
                  </span>
                ),
              }
            : tab,
        )
      : SECTIONS;

  function toggle() {
    const next = toggleSidebar(memory, settingsTab);
    setMemory(next);
    saveSettingsSidebar(storeSidebarMemory(next));
  }

  return (
    <ScreenDialog
      title="Settings"
      section={settingsTitle(settingsTab)}
      motion={motion}
      onClose={
        onClose
          ? () => {
              const guard = leaveGuard();
              if (guard) guard.dismiss("close");
              else onClose();
            }
          : undefined
      }
      onBackdrop={(event) => {
        const guard = leaveGuard();
        if (!guard) return onClose?.();
        if (guard.keepsFocus()) event.preventDefault();
        guard.dismiss("backdrop");
      }}
      collapsed={collapsed}
      onCollapse={toggle}
      sidebar={
        <>
          <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 pt-3">
            <SideTabs
              label="Settings sections"
              value={settingsTab}
              onChange={setSettingsTab}
              options={sections}
              collapsed={collapsed}
            />
          </div>
          <div className={`flex shrink-0 p-3 ${collapsed ? "justify-center" : ""}`}>
            <UpdateCheckButton compact={collapsed} />
          </div>
        </>
      }
    >
      <div className="mx-[22px] mb-1 shrink-0 rounded-[10px] bg-accent/10 px-1 py-1.5 empty:hidden">
        <UpdateNotice />
      </div>
      {isUsageTab(settingsTab) ? (
        <UsagePane tab={settingsTab} forecasts={forecasts} onLimits={() => setSettingsTab("limits")} />
      ) : settingsTab === "servers" ? (
        <ServersPane
          open={motion.open}
          onClose={onClose}
          onOpenProject={(path, name) => applyWorkspace(path, "", name, true)}
        />
      ) : (
        <ScreenDialogBody key={settingsTab}>
          <SettingsView
            tab={settingsTab}
            permission={permission}
            onPermission={pickPermission}
            speechModel={speechModel}
            speechModels={speechModels}
            speechProgress={speechProgress}
            speechDownloading={speechDownloading}
            onSpeechModel={pickSpeechModel}
            onSpeechDownload={downloadSpeech}
            onKeyChange={reloadRuntime}
          />
        </ScreenDialogBody>
      )}
    </ScreenDialog>
  );
}
