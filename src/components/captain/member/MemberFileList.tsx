import { memo, useState } from "react";
import { useFold } from "../../../hooks/useStoryPane";
import type { MemberFile } from "../../../lib/captain-member";
import { diffTotals } from "../../../lib/captain-member-view";
import { cn } from "../../../lib/cn";
import { FileIcon } from "../../FileIcon";
import { Symbol } from "../../Symbol";
import { InlineEditDiff, LineChangeCounts } from "../../ToolBody";
import { FoldBox } from "../story/StoryBits";
import { Section, SmallIcon } from "./MemberParts";

function FileName({ file }: { file: MemberFile }) {
  return (
    <>
      <FileIcon name={file.name} className="size-3.5 shrink-0" />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="max-w-full shrink-0 truncate text-[12.5px] leading-[18px] font-medium text-ink">{file.name}</span>
        {file.folder ? <span className="min-w-0 truncate text-[11px] text-muted">{file.folder}</span> : null}
      </span>
    </>
  );
}

const Changed = memo(function Changed({ file, onOpen }: { file: MemberFile; onOpen?: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const fold = useFold(open);
  const change = file.change;
  const canOpen = Boolean(onOpen && file.open);
  return (
    <li className={cn("transition-colors duration-200", open && "bg-(--story-fill)")}>
      <div className="story-reveal-host relative flex items-center">
        <button type="button" title={file.path} aria-expanded={open} onClick={() => setOpen(!open)} className="member-file">
          <FileName file={file} />
          {change ? (
            <span className={cn("flex", canOpen && "story-swap justify-end")}>
              <LineChangeCounts additions={change.additions} deletions={change.deletions} />
            </span>
          ) : canOpen ? (
            <span className="w-5 shrink-0" />
          ) : null}
        </button>
        {canOpen ? (
          <span className="story-jump story-reveal top-[5px]! right-1.5! flex">
            <SmallIcon icon="arrow.up.forward" label="Open file" onClick={() => onOpen?.(file.open)} />
          </span>
        ) : null}
      </div>
      {change ? (
        <FoldBox fold={fold}>
          <div className="member-diff">
            <InlineEditDiff change={change} />
          </div>
        </FoldBox>
      ) : null}
    </li>
  );
});

export const MemberFileList = memo(function MemberFileList({ changed, read, onOpen }: { changed: MemberFile[]; read: MemberFile[]; onOpen?: (path: string) => void }) {
  const { additions, deletions } = diffTotals(changed);
  return (
    <div className="member-rise flex flex-col gap-4">
      {changed.length ? (
        <section>
          <Section title="Changed" count={changed.length}>
            {additions || deletions ? <LineChangeCounts additions={additions} deletions={deletions} /> : null}
          </Section>
          <ul className="channel-panel story-cluster" data-compact="">
            {changed.map((file) => <Changed key={file.path} file={file} onOpen={onOpen} />)}
          </ul>
        </section>
      ) : null}
      {read.length ? (
        <section>
          <Section title="Read" count={read.length} />
          <ul className="channel-panel story-cluster" data-compact="">
            {read.map((file) => {
              const canOpen = Boolean(onOpen && file.open);
              return (
                <li key={file.path}>
                  <button type="button" title={file.path} disabled={!canOpen} onClick={() => onOpen?.(file.open)} className="member-file story-reveal-host">
                    <FileName file={file} />
                    {file.calls > 1 ? <span className="shrink-0 text-[11px] text-muted tabular-nums">×{file.calls}</span> : null}
                    {canOpen ? <Symbol name="arrow.up.forward" className="story-reveal size-3 shrink-0 text-muted" /> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
});
