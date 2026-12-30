import { Symbol } from "../../components/Symbol";
import { ScreenDialog, ScreenDialogBody, SideTabs, useDialogPresence, type ScreenDialogMotion } from "../../components/ui";
import { useMain } from "../main/context";
import { UpdateCheckButton, UpdateNotice } from "../main/UpdateRow";
import { SettingsView, SETTINGS_TABS } from "../SettingsView";

const SECTIONS = SETTINGS_TABS.map((tab) => ({ ...tab, icon: <Symbol name={tab.icon} className="size-[17px]" /> }));

export function SettingsDialog() {
  const { closeSettings, folderOpen, showSettings } = useMain();
  const { mounted, motion } = useDialogPresence(showSettings);
  if (!mounted) return null;
  return <OpenSettingsDialog onClose={folderOpen ? undefined : closeSettings} motion={motion} />;
}

function OpenSettingsDialog({ onClose, motion }: { onClose?: () => void; motion: ScreenDialogMotion }) {
  const {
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

  return (
    <ScreenDialog
      title="Settings"
      section={SETTINGS_TABS.find((tab) => tab.id === settingsTab)?.label}
      motion={motion}
      onClose={onClose}
      sidebar={
        <>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-3">
            <SideTabs label="Settings sections" value={settingsTab} onChange={setSettingsTab} options={SECTIONS} />
          </div>
          <div className="flex shrink-0 p-3">
            <UpdateCheckButton />
          </div>
        </>
      }
    >
      <div className="mx-[22px] mb-1 shrink-0 rounded-[10px] bg-accent/10 px-1 py-1.5 empty:hidden">
        <UpdateNotice />
      </div>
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
    </ScreenDialog>
  );
}
