import { useRef, useState, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { restrictToHorizontalAxis, restrictToParentElement } from "@dnd-kit/modifiers";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS, type Transform } from "@dnd-kit/utilities";
import {
  PANE_KINDS,
  closePane,
  movePane,
  paneMeta,
  selectPane,
  type PaneKind,
  type PaneState,
  type PaneTab,
} from "../../lib/pane";
import { useTabStrip } from "../../hooks/useTabStrip";
import { ChromeTab, tabEdgeClass } from "../ChromeTabs";
import { TabIcon } from "../TabIcon";
import { MenuItem } from "../ContextMenu";
import { Symbol } from "../Symbol";
import { PopMenu } from "../composer/PopMenu";

export function PaneTabs({
  pane,
  onChange,
  onAdd,
  onCollapse,
  onShowTeam,
  caption,
}: {
  pane: PaneState;
  onChange: (next: PaneState) => void;
  onAdd: (kind: PaneKind) => void;
  onCollapse?: () => void;
  /** Captain chats can leave the file pane and come back to the team. */
  onShowTeam?: () => void;
  /** Window caption buttons. They sit at the end of this header when the pane owns the top-right corner. */
  caption?: ReactNode;
}) {
  const [menu, setMenu] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const canClose = pane.tabs.length > 1;
  const activeKind = pane.tabs.find((tab) => tab.id === pane.activeId)?.kind ?? null;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  function add(kind: PaneKind) {
    onAdd(kind);
    setMenu(false);
  }

  function onDragStart(ev: DragStartEvent) {
    setDraggingId(String(ev.active.id));
  }

  function onDragEnd(ev: DragEndEvent) {
    const { active, over } = ev;
    setDraggingId(null);
    if (!over || active.id === over.id) return;
    onChange(movePane(pane, String(active.id), String(over.id)));
  }

  const dragging = pane.tabs.find((tab) => tab.id === draggingId) ?? null;
  const [strip, edges] = useTabStrip(pane.activeId, pane.tabs.map((tab) => tab.id).join("\n"), draggingId !== null);

  return (
    <div className="flex h-11 shrink-0 items-center gap-1.5 pr-4" data-tauri-drag-region>
      {onShowTeam ? (
        <button
          type="button"
          onClick={onShowTeam}
          className="ml-2 shrink-0 cursor-pointer rounded-[7px] px-2 py-1 text-[13px] font-medium text-muted hover:bg-wash hover:text-ink"
          data-tauri-drag-region="false"
        >
          Team
        </button>
      ) : null}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToHorizontalAxis, restrictToParentElement]}
        onDragStart={onDragStart}
        onDragCancel={() => setDraggingId(null)}
        onDragEnd={onDragEnd}
      >
        <SortableContext items={pane.tabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
          <div
            ref={strip}
            className={`chrome-tab-scroll no-scrollbar flex min-w-0 flex-1 items-center gap-1 self-stretch overflow-x-auto overflow-y-hidden px-0.5${tabEdgeClass(edges)}`}
            role="tablist"
            aria-label="Pane"
          >
            {pane.tabs.map((tab) => (
              <PaneTabButton
                key={tab.id}
                tab={tab}
                active={tab.id === pane.activeId}
                canClose={canClose}
                onSelect={() => onChange(selectPane(pane, tab.id))}
                onClose={() => onChange(closePane(pane, tab.id))}
              />
            ))}
          </div>
        </SortableContext>
        <DragOverlay dropAnimation={null}>
          {dragging ? <PaneTabFace tab={dragging} active={dragging.id === pane.activeId} canClose={canClose} overlay /> : null}
        </DragOverlay>
      </DndContext>
      <div className="flex shrink-0 items-center gap-0.5 pl-1" data-tauri-drag-region="false">
        <button
          ref={menuButton}
          type="button"
          aria-label="Open pane"
          aria-haspopup="menu"
          aria-expanded={menu}
          title="Open pane"
          onClick={() => setMenu((open) => !open)}
          className={`flex size-7 items-center justify-center rounded-[7px] ${
            menu ? "bg-wash-strong text-ink" : "text-muted hover:bg-wash hover:text-ink"
          }`}
        >
          <Symbol name="plus" className="size-3.5" weight="regular" />
        </button>
        <PopMenu open={menu} anchor={menuButton} label="Open pane" align="end" width={196} onClose={() => setMenu(false)}>
          {PANE_KINDS.map((meta) => {
            const kind = meta.id;
            const open = kind !== "terminal" && pane.tabs.some((tab) => tab.kind === kind);
            return (
              <MenuItem key={kind} onClick={() => add(kind)}>
                <TabIcon name={meta.icon} className="size-[15px] text-muted" />
                <span className="flex-1">{kind === "terminal" ? "New terminal" : meta.label}</span>
                <span className="text-[11px] text-muted">{PANE_HINT[kind]}</span>
                {open ? (
                  <span
                    aria-label={activeKind === kind ? "Showing" : "Open"}
                    className={`size-1.5 rounded-full ${activeKind === kind ? "bg-accent" : "bg-muted/60"}`}
                  />
                ) : null}
              </MenuItem>
            );
          })}
        </PopMenu>
        {onCollapse ? (
          <button
            type="button"
            aria-label="Hide sidebar"
            aria-pressed
            title="Hide sidebar"
            onClick={onCollapse}
            className="flex size-7 items-center justify-center rounded-[7px] text-muted hover:bg-wash hover:text-ink"
          >
            <Symbol name="sidebar.right" className="size-3.5" weight="regular" />
          </button>
        ) : null}
        {caption}
      </div>
    </div>
  );
}

const PANE_HINT: Record<PaneKind, string> = {
  terminal: "Shell",
  files: "Tree",
  git: "Changes",
  context: "Tokens",
};

/** Move the held tab without stretching it to the tab it passes over. */
function paneDragTransform(transform: Transform | null): string | undefined {
  if (!transform) return undefined;
  return CSS.Translate.toString({ ...transform, scaleX: 1, scaleY: 1 });
}

function PaneTabButton({
  tab,
  active,
  canClose,
  onSelect,
  onClose,
}: {
  tab: PaneTab;
  active: boolean;
  canClose: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: tab.id });
  return (
    <PaneTabFace
      tab={tab}
      active={active}
      canClose={canClose}
      rootRef={setNodeRef}
      style={{ transform: paneDragTransform(transform), transition }}
      className={isDragging ? "opacity-40" : undefined}
      drag={{
        ...listeners,
        tabIndex: attributes.tabIndex,
        "aria-disabled": attributes["aria-disabled"],
        "aria-roledescription": attributes["aria-roledescription"],
        "aria-describedby": attributes["aria-describedby"],
      }}
      onSelect={onSelect}
      onClose={onClose}
    />
  );
}

function PaneTabFace({
  tab,
  active,
  canClose,
  overlay,
  className,
  style,
  drag,
  rootRef,
  onSelect,
  onClose,
}: {
  tab: PaneTab;
  active: boolean;
  canClose: boolean;
  overlay?: boolean;
  className?: string;
  style?: CSSProperties;
  drag?: HTMLAttributes<HTMLDivElement>;
  rootRef?: (node: HTMLDivElement | null) => void;
  onSelect?: () => void;
  onClose?: () => void;
}) {
  const meta = paneMeta(tab.kind);
  return (
    <ChromeTab
      rootRef={rootRef}
      tabKey={overlay ? undefined : tab.id}
      style={style}
      drag={drag}
      selected={active}
      label={tab.title}
      tip={tab.title}
      className={`pane-tab${overlay ? " cursor-grabbing!" : ""}${className ? ` ${className}` : ""}`}
      icon={<TabIcon name={meta.icon} />}
      onClick={() => onSelect?.()}
      onClose={canClose ? (onClose ?? (() => undefined)) : undefined}
    />
  );
}
