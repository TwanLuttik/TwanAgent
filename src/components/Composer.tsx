import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { ProjectGroupRow } from "../lib/all-projects";
import { isGlobalCaptainHome } from "../lib/captain-profile";
import { folderName, projectKey, type ChatImage, type ProjectRow } from "../lib/core";
import { applyMention, filterMentionFiles, mentionAtCursor, type MentionFile } from "../lib/mention";
import {
  applyProjectMention,
  filterMentionProjects,
  mentionProjectsFor,
  projectMentionAtCursor,
  type MentionProject,
} from "../lib/project-mention";
import { expandPasteTokens, pasteBeforeCursor, removePasteSpan, type PasteBlock } from "../lib/paste";
import {
  canSendPrompt,
  imageBeforeCursor,
  attachmentFilesFromDrop,
  removeImageSpan,
  removeImageTokens,
} from "../lib/image";
import { contextWindowChoices, contextWindowLabel, type ChatUsage } from "../lib/context";
import { isOpenAiModel } from "../lib/model-providers/openai";
import { openaiSpeedChoice, openaiSpeedLabel, openaiSpeedsFor } from "../lib/openai-speed";
import { loadOpenAiSpeed, saveOpenAiSpeed } from "../lib/prefs";
import { shouldRemeasureComposer, textareaFitHeight } from "../lib/composer-size";
import { PERMISSION_MODES, permissionLabel, parsePermissionMode } from "../lib/permission";
import { useAnnotation } from "../hooks/useAnnotation";
import { useDictation } from "../hooks/useDictation";
import type { DictationContext } from "../hooks/useSpeech";
import { isMacOS } from "./WindowButtons";
import { todosAreOpen, type AgentTodo } from "../lib/todo";
import type { Model } from "../lib/tauri";
import { CommandDock } from "./CommandRunPill";
import { CredentialDock } from "./credentials/CredentialDock";
import { ContextUsageChip, ContextUsageReadout } from "./ContextUsageChip";
import { PromptImages } from "./PromptImages";
import { Symbol } from "./Symbol";
import { composerIconClass, composerShellClass } from "./ui/styles";
import { TodoSteps } from "./TodoSteps";
import { ChipSelect, PlanToggle } from "./composer/ComposerChips";
import { AnnotateOverlay } from "./composer/AnnotateOverlay";
import { ComposerDictation, DictationPreview, FileTranscripts, MicButton, type MicAction } from "./composer/DictationBar";
import { MentionField, MentionMenu, type MentionMenuRow } from "./composer/MentionField";
import { ModelSelect, orderModels } from "./composer/ModelSelect";
import { ProjectSelect, type CreatedProject } from "./composer/ProjectSelect";
import { ServerSelect } from "./composer/ServerSelect";
import { WorktreeBar } from "./composer/WorktreeBar";

const TODO_EASE = [0.22, 1, 0.36, 1] as const;
const TODO_DURATION = 0.32;

const COMPACT_MAX = 160;
const LANDING_MAX = 220;

export function Composer({
  draft,
  onDraft,
  onSend,
  onStop,
  busy,
  ready,
  notice,
  placeholder,
  workspace,
  projects = [],
  projectGroups = [],
  showProject = true,
  showServer = false,
  runServer = "",
  onRunServer,
  onOpenProject,
  onOpenWorktree,
  worktreeLocked = false,
  showWorkspaceName = true,
  onCreateWorktree,
  suggestedWorktree = "",
  onOpenPullRequest,
  checkingOutPullRequest = 0,
  onOpenFolder,
  models,
  model,
  onModel,
  /** A cloud project only runs a model when that provider key was copied to the server. */
  lockedProviders,
  onAccountsChange,
  accountId,
  onAccount,
  effort,
  onEffort,
  contextWindow,
  onContextWindow,
  permission,
  onPermission,
  planMode,
  onPlanMode,
  autoFocus,
  compact,
  inline = false,
  tall = false,
  usage,
  usageWindow,
  images = [],
  onImages,
  onAddImages,
  onPickImages,
  mentionFiles = [],
  pastes = [],
  onPastes,
  todos = [],
  onDictate,
  dictationContext,
  onTranscribeFile,
  onDictateError,
  onDictateCheck,
  onVoiceSettings,
  dictationOwner = "",
  commandChatId = "",
}: {
  draft: string;
  onDraft: (value: string) => void;
  onSend: () => void;
  onStop?: () => void;
  busy: boolean;
  ready: boolean;
  /** Sits above the input, such as why this model cannot send. */
  notice?: ReactNode;
  placeholder: string;
  workspace: string;
  /** Known projects. When present, the folder chip opens this list instead of the new-project dialog. */
  projects?: ProjectRow[];
  /** Groups whose members should appear under the group in the project menu. */
  projectGroups?: ProjectGroupRow[];
  /** Hidden once the open chat already has messages. A saved chat cannot move projects. */
  showProject?: boolean;
  /** Empty local chats can start on a paired server. Hidden once the chat has messages. */
  showServer?: boolean;
  runServer?: string;
  onRunServer?: (id: string) => void;
  /** `created` is set when the project was just made in this menu. */
  onOpenProject?: (path: string, created?: CreatedProject) => void;
  /** Switch the open folder to another checkout of the same repo. */
  onOpenWorktree?: (path: string) => void;
  /** A saved chat keeps its checkout. The worktree name stays, without a menu. */
  worktreeLocked?: boolean;
  /** False when the worktree bar already shows this folder, so the name is not repeated. */
  showWorkspaceName?: boolean;
  /** Create a checkout. An empty name means the model should name it from the first message. */
  onCreateWorktree?: (branch: string) => void;
  /** Fetch an open pull request into a worktree, then open that folder. */
  onOpenPullRequest?: (number: number) => void;
  /** The pull request being fetched. Zero when nothing is loading. */
  checkingOutPullRequest?: number;
  /** Branch the model suggested for this chat, used when the name field is left empty. */
  suggestedWorktree?: string;
  onOpenFolder: () => void;
  models: Model[];
  model: string;
  onModel: (id: string) => void;
  /** Set on a cloud project. Models outside this list cannot run there. */
  lockedProviders?: string[] | null;
  /** The signed-in account for a provider changed. The model list should reload. */
  onAccountsChange?: () => void;
  /** Claude login for the open chat. Empty is the saved key. */
  accountId?: string;
  /** Writes the login onto this chat. Omitted when this chat cannot choose one. */
  onAccount?: (id: string) => void;
  effort: string;
  onEffort: (id: string) => void;
  contextWindow?: number;
  onContextWindow?: (tokens: number) => void;
  permission: string;
  onPermission: (id: string) => void;
  /** Grok chats only. Omitted for Claude, which has no plan mode here. */
  planMode?: "off" | "pending" | "on";
  onPlanMode?: (mode: "off" | "pending" | "on") => void;
  autoFocus?: boolean;
  compact?: boolean;
  /** A single messaging row. Model and permission chips open from a button. */
  inline?: boolean;
  /** Taller empty field. Only the new-chat composer uses this. */
  tall?: boolean;
  usage?: ChatUsage | null;
  usageWindow?: number;
  images?: ChatImage[];
  onImages?: (images: ChatImage[]) => void;
  onAddImages?: (files: File[]) => void;
  /** Opens the system image picker. */
  onPickImages?: () => void;
  mentionFiles?: MentionFile[];
  pastes?: PasteBlock[];
  onPastes?: (pastes: PasteBlock[]) => void;
  todos?: AgentTodo[];
  onDictate?: (blob: Blob, mime: string) => Promise<((draft: string, start: number, end: number) => { text: string; cursor: number }) | null>;
  /** Live dictation with cleanup. Replaces `onDictate`. */
  dictationContext?: DictationContext;
  /** Pick a recording and attach its transcript. */
  onTranscribeFile?: () => void;
  onDictateError?: (message: string) => void;
  /** Asked before the microphone opens. False stops there. */
  onDictateCheck?: () => Promise<boolean>;
  onVoiceSettings?: () => void;
  /** Chat the draft belongs to, so dictated words stay with it. */
  dictationOwner?: string;
  /** Chat whose running command is pinned above this input. Empty hides it. */
  commandChatId?: string;
}) {
  const ordered = orderModels(models);
  const selected = ordered.find((m) => m.id === model) ?? ordered[0];
  const efforts = selected?.efforts ?? [];
  const effortLabel = efforts.find((e) => e.id === effort)?.label ?? "Thinking";
  const windows = contextWindowChoices(selected?.context_windows, selected?.context_window);
  const windowLabel = contextWindow && windows.includes(contextWindow) ? contextWindowLabel(contextWindow) : "";
  const permissionMode = parsePermissionMode(permission);
  const box = useRef<HTMLFormElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const [usageHover, setUsageHover] = useState(false);
  const [speed, setSpeed] = useState(() => openaiSpeedChoice(model, loadOpenAiSpeed()));
  useEffect(() => {
    const next = openaiSpeedChoice(model, speed);
    if (next === speed) return;
    setSpeed(next);
    saveOpenAiSpeed(next);
  }, [model, speed]);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const [cursor, setCursor] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionClosed, setMentionClosed] = useState(false);
  const mentionProjects = useMemo(
    () => mentionProjectsFor(workspace, projects, projectGroups),
    [workspace, projects, projectGroups],
  );
  const mention = mentionClosed ? null : mentionAtCursor(draft, cursor);
  const projectMention = mentionClosed ? null : projectMentionAtCursor(draft, cursor);
  const fileRows = mention ? filterMentionFiles(mentionFiles, mention.query) : [];
  const projectRows = projectMention ? filterMentionProjects(mentionProjects, projectMention.query) : [];
  const menuRows: MentionMenuRow[] = projectMention
    ? projectRows.map((project) => ({
        key: project.path,
        name: project.token,
        detail: project.path,
        icon: "folder" as const,
      }))
    : fileRows.map((file) => ({
        key: file.path,
        name: file.name,
        detail: file.path,
        icon: "file" as const,
      }));
  const canSend = canSendPrompt(expandPasteTokens(draft, pastes), images) && ready;
  const showUsage = Boolean(usage && usageWindow);

  const annotating = useRef(false);
  const dictation = useDictation({
    box,
    area,
    draft,
    owner: dictationOwner,
    mac: isMacOS(),
    onDictate,
    context: dictationContext,
    onCheck: onDictateCheck,
    onDraft,
    onSend: () => submit(),
    onError: onDictateError,
    hosted: annotating,
  });
  const annotation = useAnnotation({
    dictation,
    hosted: annotating,
    owner: dictationOwner,
    mac: isMacOS(),
    onCheck: onDictateCheck,
    onAttach: (file) => onAddImages?.([file]),
    onError: onDictateError,
  });
  const shot = "src" in annotation.state ? annotation.state : null;
  const canDictate = Boolean(onDictate || dictationContext);
  const micActions: MicAction[] = [];
  if (dictationContext && onAddImages) {
    micActions.push({ key: "annotate", label: isMacOS() ? "Annotate a screenshot" : "Annotate an image", icon: "pencil", run: () => void annotation.open() });
  }
  if (onTranscribeFile) {
    micActions.push({
      key: "file",
      label: "Transcribe a recording",
      icon: "speaker",
      run: () =>
        void (onDictateCheck?.() ?? Promise.resolve(true)).then((ok) => {
          if (ok) onTranscribeFile();
        }),
    });
  }

  function takeImageFiles(list: File[]) {
    if (!list.length) return;
    onAddImages?.(list);
  }

  function pickImages() {
    onPickImages?.();
  }

  function acceptsFileDrag(ev: DragEvent<HTMLDivElement>): boolean {
    return [...ev.dataTransfer.types].includes("Files");
  }

  // Enter and leave also fire for children. Clearing on the first leave made the
  // highlight sway while the pointer moved across the images already in the field.
  function onDragEnter(ev: DragEvent<HTMLDivElement>) {
    if (!acceptsFileDrag(ev)) return;
    ev.preventDefault();
    dragDepth.current += 1;
    setDragOver(true);
  }

  function onDragOver(ev: DragEvent<HTMLDivElement>) {
    if (!acceptsFileDrag(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
    if (dragDepth.current === 0) dragDepth.current = 1;
    setDragOver(true);
  }

  function onDragLeave() {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    const depth = dragDepth.current;
    requestAnimationFrame(() => {
      if (dragDepth.current === depth) setDragOver(depth > 0);
    });
  }

  function onDrop(ev: DragEvent<HTMLDivElement>) {
    ev.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    takeImageFiles(attachmentFilesFromDrop(ev.dataTransfer.files) as File[]);
  }

  const draftLenRef = useRef(draft.length);
  const laidInline = useRef(inline);
  const [chipsOpen, setChipsOpen] = useState(false);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const max = compact ? COMPACT_MAX : LANDING_MAX;
    const prevLen = draftLenRef.current;
    draftLenRef.current = draft.length;

    function fit(remeasure: boolean) {
      const node = area.current;
      if (!node) return;
      const cs = getComputedStyle(node);
      const fontSize = parseFloat(cs.fontSize);
      const lh = parseFloat(cs.lineHeight);
      const lineHeight = Number.isFinite(lh) && cs.lineHeight !== "normal" ? lh : fontSize * 1.625;
      const paddingY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const line = Number.isFinite(lineHeight) ? lineHeight : 0;
      if (remeasure) node.style.height = "0px";
      const next = textareaFitHeight({
        value: node.value,
        scrollHeight: node.scrollHeight,
        lineHeight: line,
        paddingY,
        max: tall ? Math.max(max, Math.round(line * 3 + paddingY)) : max,
        min: tall ? Math.round(line * 3 + paddingY) : 0,
      });
      const height = `${next}px`;
      if (node.style.height !== height) node.style.height = height;
    }

    const relaid = laidInline.current !== inline;
    laidInline.current = inline;
    fit(shouldRemeasureComposer(prevLen, draft.length, false) || relaid);
    const host = box.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    let width = host.getBoundingClientRect().width;
    const ro = new ResizeObserver(() => {
      const next = host.getBoundingClientRect().width;
      if (next === width) return;
      width = next;
      fit(true);
    });
    ro.observe(host);
    return () => ro.disconnect();
  }, [draft, compact, inline, tall]);

  function placeMentionCursor(cursor: number) {
    setCursor(cursor);
    requestAnimationFrame(() => {
      const el = area.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  }

  function pickMention(file: MentionFile) {
    if (!mention) return;
    const next = applyMention(draft, mention, file);
    onDraft(next.text);
    placeMentionCursor(next.cursor);
  }

  function pickProject(project: MentionProject) {
    if (!projectMention) return;
    const next = applyProjectMention(draft, projectMention, project);
    onDraft(next.text);
    placeMentionCursor(next.cursor);
  }

  function pickMenuRow(row: MentionMenuRow) {
    if (projectMention) {
      const project = projectRows.find((item) => item.path === row.key);
      if (project) pickProject(project);
      return;
    }
    const file = fileRows.find((item) => item.path === row.key);
    if (file) pickMention(file);
  }

  function submit(ev?: FormEvent) {
    ev?.preventDefault();
    if (!canSendPrompt(expandPasteTokens(draft, pastes), images) || !ready) return;
    onSend();
  }

  function changePastes(next: PasteBlock[]) {
    onPastes?.(next);
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Backspace" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const start = e.currentTarget.selectionStart ?? 0;
      const end = e.currentTarget.selectionEnd ?? 0;
      const imageSpan = imageBeforeCursor(draft, start, end, images);
      if (imageSpan) {
        e.preventDefault();
        const next = removeImageSpan(draft, imageSpan);
        onImages?.(images.filter((img) => img.id !== imageSpan.id));
        onDraft(next.text);
        setCursor(next.cursor);
        requestAnimationFrame(() => {
          const el = area.current;
          if (!el) return;
          el.setSelectionRange(next.cursor, next.cursor);
        });
        return;
      }
      const span = pasteBeforeCursor(draft, start, end, pastes);
      if (span) {
        e.preventDefault();
        const next = removePasteSpan(draft, span);
        onPastes?.(pastes.filter((row) => row.id !== span.id));
        onDraft(next.text);
        setCursor(next.cursor);
        requestAnimationFrame(() => {
          const el = area.current;
          if (!el) return;
          el.setSelectionRange(next.cursor, next.cursor);
        });
        return;
      }
    }
    if (menuRows.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setMentionIndex((index) => (index + step + menuRows.length) % menuRows.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const row = menuRows[Math.min(mentionIndex, menuRows.length - 1)];
        if (row) pickMenuRow(row);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionClosed(true);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  const empty = inline && !canSend && !draft.trim();
  const micLeads = empty && ready && !busy && canDictate;
  const idleStop = empty && busy && Boolean(onStop);
  // Keep the chips in view while they explain something, such as a missing sign-in.
  const pinnedChips = chipsOpen || !ready || (Boolean(onPlanMode) && (planMode ?? "off") !== "off");
  const addButton = (
    <button
      type="button"
      aria-label="Add photos"
      title="Add photos"
      onClick={pickImages}
      className={`${composerIconClass} ${
        inline ? "bg-wash-strong text-ink/80 hover:bg-ink/15 hover:text-ink" : "text-muted hover:bg-wash hover:text-ink"
      }`}
    >
      <Symbol name="plus" className="size-3.5" />
    </button>
  );
  const chips = (
    <>
      <ModelSelect
        models={ordered}
        value={model}
        onChange={onModel}
        lockedProviders={lockedProviders}
        onAccountsChange={onAccountsChange}
        accountId={accountId}
        onAccount={onAccount}
      />
      {isOpenAiModel(model) ? (
        <ChipSelect
          label={openaiSpeedLabel(speed)}
          title="Speed"
          items={openaiSpeedsFor(model)}
          value={speed}
          onChange={(id) => {
            const next = openaiSpeedChoice(model, id);
            setSpeed(next);
            saveOpenAiSpeed(next);
          }}
        />
      ) : null}
      {windows.length > 1 && onContextWindow ? (
        <ChipSelect
          label={windowLabel || "Context"}
          title="Context size"
          items={windows.map((tokens) => ({
            id: String(tokens),
            label: contextWindowLabel(tokens),
          }))}
          value={String(contextWindow ?? "")}
          onChange={(id) => {
            const tokens = Number(id);
            if (tokens > 0) onContextWindow(tokens);
          }}
        />
      ) : null}
      {efforts.length > 0 && (
        <ChipSelect
          label={effortLabel}
          title="Thinking"
          items={efforts}
          value={effort}
          onChange={onEffort}
        />
      )}
      <ChipSelect
        label={permissionLabel(permissionMode)}
        title="Permissions"
        items={[...PERMISSION_MODES]}
        value={permissionMode}
        onChange={onPermission}
      />
      {onPlanMode ? (
        <PlanToggle
          mode={planMode ?? "off"}
          busy={busy}
          onToggle={() => {
            if ((planMode ?? "off") === "off") onPlanMode(busy ? "on" : "pending");
            else onPlanMode("off");
          }}
        />
      ) : null}
    </>
  );

  return (
    <form ref={box} onSubmit={submit} className="relative w-full">
      <CommandDock chatId={commandChatId ?? ""} />
      <CredentialDock chatId={commandChatId ?? ""} />
      {shot ? (
        <AnnotateOverlay
          src={shot.src}
          dictation={dictation}
          finishing={shot.phase === "finishing"}
          onDone={annotation.done}
          onCancel={annotation.cancel}
        />
      ) : null}
      <div className="relative">
      <div
        className={`relative box-border outline-none border-0 ${composerShellClass}`}
        data-drag-over={dragOver ? "" : undefined}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <AnimatePresence initial={false}>
          {todosAreOpen(todos) ? (
            <motion.div
              key="todos"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: TODO_DURATION, ease: TODO_EASE }}
              className="overflow-visible"
            >
              <TodoSteps
                todos={todos}
                compact={compact}
                meter={
                  usage && usageWindow ? (
                    <ContextUsageReadout usage={usage} windowSize={usageWindow} expanded={usageHover} inline />
                  ) : null
                }
              />
            </motion.div>
          ) : null}
        </AnimatePresence>
        {notice}
        {usage && usageWindow ? (
          <ContextUsageChip usage={usage} windowSize={usageWindow} />
        ) : null}
        {images.length ? (
          <div className={compact ? "px-4 pt-3" : "px-5 pt-4"}>
            <PromptImages
              images={images}
              onRemove={
                onImages
                  ? (id) => {
                      const image = images.find((img) => img.id === id);
                      if (image) onDraft(removeImageTokens(draft, image));
                      onImages(images.filter((img) => img.id !== id));
                    }
                  : undefined
              }
            />
          </div>
        ) : null}
        {dictationContext ? <FileTranscripts owner={dictationOwner} className={compact ? "px-4 pt-3" : "px-5 pt-4"} /> : null}
        {shot ? null : <DictationPreview preview={dictation.preview} className={compact ? "px-4 pt-3" : "px-5 pt-4"} />}
        {dragOver ? (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[inherit] bg-panel/85 text-[13px] text-ink backdrop-blur-sm">
            Drop files
          </div>
        ) : null}
        <MentionMenu
          open={menuRows.length > 0}
          anchor={area}
          cursor={cursor}
          rows={menuRows}
          index={mentionIndex}
          label={projectMention ? "Projects" : "Files"}
          onIndex={setMentionIndex}
          onPick={pickMenuRow}
        />
        <div className={inline ? "flex items-end gap-1 p-1.5" : "contents"}>
        {inline ? addButton : null}
        <MentionField
          draft={draft}
          files={mentionFiles}
          projects={mentionProjects}
          compact={compact}
          inline={inline}
          area={area}
          mirror={mirror}
          placeholder={dictation.preview ? "" : dictation.recording ? "Listening…" : placeholder}
          autoFocus={autoFocus}
          onDraft={onDraft}
          onCursor={(next) => setCursor(next)}
          onEdit={() => {
            setMentionClosed(false);
            setMentionIndex(0);
          }}
          onPasteFiles={takeImageFiles}
          chatId={commandChatId}
          images={images}
          pastes={pastes}
          onPastes={changePastes}
          onKey={onKey}
          onMouseEnter={() => {
            if (showUsage) setUsageHover(true);
          }}
          onMouseLeave={() => setUsageHover(false)}
        />
        {dictation.recording ? (
          <div className={inline ? "flex shrink-0 items-center" : "@container flex items-center px-2 pb-2"}>
            <ComposerDictation dictation={dictation} compact={Boolean(inline)} />
          </div>
        ) : (
        <div className={inline ? "flex shrink-0 items-center gap-0.5" : "flex items-center gap-0.5 px-2 pb-2"}>
          {inline ? (
            <button
              type="button"
              aria-label="Model and permissions"
              aria-expanded={pinnedChips}
              title={`${selected?.name?.trim() || model || "Model"} · ${permissionLabel(permissionMode)}`}
              onClick={() => setChipsOpen((open) => !open)}
              className={`${composerIconClass} ${pinnedChips ? "bg-wash text-ink" : "text-muted hover:bg-wash hover:text-ink"}`}
            >
              <Symbol name="slider.horizontal.3" className="size-3.5" />
            </button>
          ) : (
            <>
              {addButton}
              {chips}
            </>
          )}
          {inline ? null : <div className="min-w-0 flex-1" />}
          {!inline && !showProject && workspace && showWorkspaceName ? (
            <span
              title={workspace}
              className="pointer-events-none max-w-[9rem] select-none truncate px-1.5 text-[11px] text-muted/80"
            >
              {isGlobalCaptainHome(workspace)
                ? "No project"
                : projects?.find((row) => projectKey(row.path) === projectKey(workspace))?.name || folderName(workspace)}
            </span>
          ) : null}
          {canDictate ? (
            <MicButton dictation={dictation} leads={micLeads} compact={Boolean(inline)} actions={micActions} recent={Boolean(dictationContext)} onSettings={onVoiceSettings} />
          ) : null}
          {showProject ? (
            <ProjectSelect
              workspace={workspace}
              projects={projects}
              groups={projectGroups}
              onOpen={onOpenProject ?? (() => onOpenFolder())}
              onNew={onOpenFolder}
            />
          ) : null}
          {busy && onStop ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop"
              title="Stop"
              className={`${composerIconClass} ml-0.5 bg-err/15 text-err hover:bg-err hover:text-white`}
            >
              <Symbol name="stop.fill" className="size-2.5" />
            </button>
          ) : null}
          {micLeads || idleStop ? null : (
          <button
            type="submit"
            disabled={!canSend}
            aria-label={busy ? "Queue" : "Send"}
            title={busy ? "Queue" : "Send"}
            className={`${composerIconClass} ml-0.5 ${
              inline
                ? "bg-ink text-canvas hover:opacity-85"
                : "bg-accent text-on-accent shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_4px_12px_-4px_var(--color-accent)] hover:bg-accent-hover"
            } disabled:bg-wash disabled:text-muted/70 disabled:shadow-none disabled:hover:opacity-100`}
          >
            <Symbol name="arrow.up" className="size-3.5" />
          </button>
          )}
        </div>
        )}
        </div>
        {inline && pinnedChips ? <div className="flex flex-wrap items-center gap-0.5 px-1.5 pb-1.5">{chips}</div> : null}
      </div>
      {usage && usageWindow && !todosAreOpen(todos) ? (
        <ContextUsageReadout usage={usage} windowSize={usageWindow} expanded={usageHover} />
      ) : null}
      </div>
      {(onOpenWorktree || (showServer && onRunServer)) ? (
        <div className="mt-1 flex items-center gap-2 px-2.5">
          <div className="min-w-0 flex-1">
            {onOpenWorktree ? (
              <WorktreeBar
                workspace={workspace}
                suggested={suggestedWorktree}
                onOpen={onOpenWorktree}
                locked={worktreeLocked}
                onCreate={onCreateWorktree}
                onOpenPullRequest={onOpenPullRequest}
                checkingOut={checkingOutPullRequest}
              />
            ) : null}
          </div>
          {showServer && onRunServer ? <ServerSelect value={runServer} onChange={onRunServer} /> : null}
        </div>
      ) : null}
    </form>
  );
}
