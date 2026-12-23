import { useRef, useState, type HTMLAttributes } from "react";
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
import { MenuItem } from "../ContextMenu";
import { Symbol } from "../Symbol";
import { PopMenu } from "../composer/PopMenu";

export function PaneTabs({
  pane,
  onChange,
  onAdd,
  onCollapse,
}: {
  pane: PaneState;
  onChange: (next: PaneState) => void;
  onAdd: (kind: PaneKind) => void;
  onCollapse?: () => void;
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

  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-line/35 px-2">
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToHorizontalAxis, restrictToParentElement]}
        onDragStart={onDragStart}
        onDragCancel={() => setDraggingId(null)}
        onDragEnd={onDragEnd}
      >
        <SortableContext items={pane.tabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
          <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden" role="tablist" aria-label="Pane">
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
      <div className="flex shrink-0 items-center gap-0.5 pl-1">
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
                <Symbol name={meta.icon} className="size-[15px] text-muted" weight="regular" />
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
    <div
      ref={setNodeRef}
      style={{ transform: paneDragTransform(transform), transition }}
      className={`min-w-0 ${isDragging ? "opacity-40" : ""}`}
    >
      <PaneTabFace
        tab={tab}
        active={active}
        canClose={canClose}
        drag={{ ...attributes, ...listeners }}
        onSelect={onSelect}
        onClose={onClose}
      />
    </div>
  );
}

function PaneTabFace({
  tab,
  active,
  canClose,
  overlay,
  drag,
  onSelect,
  onClose,
}: {
  tab: PaneTab;
  active: boolean;
  canClose: boolean;
  overlay?: boolean;
  drag?: HTMLAttributes<HTMLButtonElement>;
  onSelect?: () => void;
  onClose?: () => void;
}) {
  const meta = paneMeta(tab.kind);
  return (
    <div
      className={`group flex h-7 max-w-[11rem] min-w-0 items-center rounded-[7px] transition-colors duration-100 ${
        overlay ? "cursor-grabbing bg-panel shadow-card" : ""
      } ${active ? "bg-wash-strong text-ink shadow-[inset_0_0_0_1px_rgb(255_255_255/0.04)]" : "text-muted hover:bg-wash hover:text-ink"}`}
      onMouseDown={(ev) => {
        if (ev.button === 1) ev.preventDefault();
      }}
      onAuxClick={(ev) => {
        if (ev.button !== 1 || !canClose || !onClose) return;
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active}
        onClick={onSelect}
        {...drag}
        className={`flex h-7 min-w-0 touch-none items-center gap-1.5 py-0 pr-1.5 pl-2 text-left ${
          overlay ? "cursor-grabbing" : "cursor-grab active:cursor-grabbing"
        } ${canClose ? "" : "pr-2"}`}
      >
        <Symbol
          name={meta.icon}
          weight="regular"
          className={`size-[15px] shrink-0 ${active ? "text-ink" : "text-muted group-hover:text-ink"}`}
        />
        <span className="min-w-0 truncate text-[12px] leading-none">{tab.title}</span>
      </button>
      {canClose && onClose ? (
        <button
          type="button"
          aria-label={`Close ${tab.title}`}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={onClose}
          className={`mr-1 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-muted hover:bg-wash-strong hover:text-ink ${
            active ? "opacity-80" : "opacity-0 group-hover:opacity-100"
          }`}
        >
          <Symbol name="xmark" className="size-2.5" weight="regular" />
        </button>
      ) : null}
    </div>
  );
}
