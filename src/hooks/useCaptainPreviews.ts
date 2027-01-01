import { useEffect, useMemo, useRef, useState } from "react";
import { isSameProject, type SidebarThread } from "../lib/all-projects";
import type { CaptainIcon } from "../lib/captain-profile";
import type { CaptainOverview } from "../lib/captain-settings";
import {
  captainLastFromLine,
  captainLastFromMessages,
  captainMotion,
  captainNeedsRead,
  captainThreads,
  mergeCaptainLast,
  type CaptainLast,
  type CaptainRead,
} from "../lib/captain-sidebar";
import { shareMap } from "../lib/captain-share";
import { onCaptainActivity } from "../lib/captain-store";
import type { ChatMessage } from "../lib/chat-types";
import { displayProjectMentions, mentionProjectsNow, useMentionProjects } from "../lib/project-mention";
import { getConversation } from "../lib/tauri";
import { useShared } from "./useCaptainSelect";

/** Enough to look past a few quiet routine runs. */
const TAIL = 40;
/** Lets the save that follows a turn land first. */
const SETTLE_MS = 800;

type Watch = { home: string; motion: string; loaded: boolean; base: string | null; turn: number; timer: number };
type Source = { id: string; home: string; listed?: SidebarThread; remote: boolean; known: boolean };

const shown = (text: string) => displayProjectMentions(text, mentionProjectsNow());

function keepRead(id: string, read: CaptainRead) {
  return (prev: ReadonlyMap<string, CaptainRead>): ReadonlyMap<string, CaptainRead> => {
    const old = prev.get(id);
    if (old && old.preview === read.preview && old.updatedAt === read.updatedAt && old.hidden === read.hidden && old.base === read.base) return prev;
    return new Map(prev).set(id, read);
  };
}

/**
 * The last message of each captain, from the sidebar rows.
 * A short tail of the transcript fills in what those rows miss: captains without
 * a project, background turns, and quiet replies that hide the real message.
 */
export function useCaptainPreviews({
  captains,
  threads,
  homes,
  board,
  running,
  ready,
}: {
  captains: readonly CaptainIcon[];
  threads: readonly SidebarThread[];
  homes: readonly { path: string; remote?: boolean; server?: unknown }[];
  board: CaptainOverview;
  running: Readonly<Record<string, unknown>>;
  ready: boolean;
}): Map<string, CaptainLast> {
  const [reads, setReads] = useState<ReadonlyMap<string, CaptainRead>>(new Map());
  const watches = useRef(new Map<string, Watch>());
  const sources = useRef(new Map<string, Source>());
  const key = captains.map((row) => `${row.id}\t${row.path}`).join("\n");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const listed = useMemo(() => captainThreads(captains, threads), [key, threads]);

  const read = useRef((id: string, wait: number) => {
    const watch = watches.current.get(id);
    if (!watch) return;
    window.clearTimeout(watch.timer);
    const turn = ++watch.turn;
    watch.timer = window.setTimeout(() => {
      const source = sources.current.get(id);
      if (!source) return;
      const base = source.listed?.preview ?? "";
      watch.base = base;
      void getConversation(source.home, id, TAIL)
        .then((full) => {
          if (watches.current.get(id) !== watch || watch.turn !== turn) return;
          const now = sources.current.get(id)?.listed;
          // A server captain's cached copy can be behind its row.
          if (source.remote && now && captainLastFromLine(now.preview).preview) return;
          const rows = ((full.messages ?? []) as ChatMessage[])
            .slice(-TAIL)
            .map((row) => (row.role === "user" && row.content ? { ...row, content: shown(String(row.content)) } : row));
          setReads(keepRead(id, { ...captainLastFromMessages(rows, full.updated_at ?? ""), base }));
        })
        .catch(() => undefined);
    }, wait);
  }).current;

  useEffect(() => {
    const all = watches.current;
    const stop = onCaptainActivity((news) => {
      for (const row of news) {
        const source = sources.current.get(row.captain_id);
        if (!source?.remote || (row.kind !== "update" && row.kind !== "error")) continue;
        const at = row.at ? new Date(row.at).toISOString() : new Date().toISOString();
        const last = captainLastFromLine(row.text, at);
        if (!last.preview) continue;
        const watch = all.get(row.captain_id);
        if (watch) watch.turn++;
        setReads(keepRead(row.captain_id, { ...last, base: source.listed?.preview ?? "" }));
      }
    });
    return () => {
      stop();
      for (const watch of all.values()) window.clearTimeout(watch.timer);
      all.clear();
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    const next = new Map<string, Source>();
    for (const captain of captains) {
      const row = listed.get(captain.id);
      const record = board.captains.find((item) => item.id === captain.id);
      const group = homes.find((item) => isSameProject(item.path, captain.path));
      const remote = Boolean(record?.remote || row?.server || group?.remote || group?.server);
      const source: Source = { id: captain.id, home: row?.path || captain.path, listed: row, remote, known: Boolean(group) };
      next.set(captain.id, source);
      sources.current.set(captain.id, source);

      const motion = captainMotion(board, captain.id, Boolean(running[captain.id]));
      const loaded = Boolean(board.loaded);
      let watch = watches.current.get(captain.id);
      if (watch && watch.home !== source.home) {
        window.clearTimeout(watch.timer);
        watch = undefined;
      }
      if (!watch) {
        watch = { home: source.home, motion: motion.key, loaded, base: null, turn: 0, timer: 0 };
        watches.current.set(captain.id, watch);
      }
      const moved = watch.loaded && watch.motion !== motion.key;
      watch.motion = motion.key;
      watch.loaded = loaded;
      if (motion.working) {
        if (moved) {
          window.clearTimeout(watch.timer);
          watch.turn++;
          watch.base = null;
        }
        continue;
      }

      const base = row?.preview ?? "";
      const needed = captainNeedsRead(source.home, row, source.known);
      if (moved && !remote && (row || needed)) {
        watch.base = base;
        read(captain.id, SETTLE_MS);
      } else if (needed && watch.base !== base) {
        watch.base = base;
        read(captain.id, 0);
      }
    }
    sources.current = next;
    for (const [id, watch] of watches.current) {
      if (next.has(id)) continue;
      window.clearTimeout(watch.timer);
      watches.current.delete(id);
    }
    // `key` stands for the captains.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, key, listed, homes, board, running, read]);

  const mentioned = useMentionProjects();
  const lasts = useMemo(() => {
    const out = new Map<string, CaptainLast>();
    for (const captain of captains) {
      const last = mergeCaptainLast(listed.get(captain.id), reads.get(captain.id));
      out.set(captain.id, last.preview ? { ...last, preview: displayProjectMentions(last.preview, mentioned) } : last);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, listed, reads, mentioned]);
  return useShared(lasts, shareMap);
}
