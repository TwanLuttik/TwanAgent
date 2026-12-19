import { useEffect, useRef, useState } from "react";
import {
  pullRequestCanSend,
  pullRequestOfferBegin,
  pullRequestOfferChange,
  pullRequestOfferClosed,
  pullRequestOfferFail,
  pullRequestOfferFromDraft,
  pullRequestOfferSend,
  pullRequestOfferStop,
  type PullRequestFields,
  type PullRequestOffer,
} from "../lib/pull-request-offer";
import * as api from "../lib/tauri";

function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err;
  return "Could not open the pull request.";
}

/**
 * Commit when the tree is dirty, push with the existing sync command, then open
 * a GitHub pull request. An open request is shown instead of creating another.
 */
export function useOpenPullRequest({
  workspace,
  branch,
  upstream,
  onRefresh,
  onOpen,
}: {
  workspace: string;
  branch: string;
  upstream: boolean;
  onRefresh: () => void;
  onOpen: (url: string) => void;
}) {
  const [offer, setOffer] = useState<PullRequestOffer>(pullRequestOfferClosed);
  const offerRef = useRef(offer);
  const ticket = useRef(0);
  offerRef.current = offer;

  useEffect(() => {
    ticket.current += 1;
    setOffer(pullRequestOfferClosed());
  }, [workspace, branch]);

  async function open(preferred: string) {
    const current = offerRef.current;
    const next = pullRequestOfferBegin(current);
    if (next === current) return;
    const mine = ++ticket.current;
    setOffer(next);
    if (!workspace) {
      setOffer(pullRequestOfferStop("This folder is not a GitHub remote."));
      return;
    }
    try {
      const draft = await api.gitPullRequestDraft(workspace, preferred);
      if (ticket.current !== mine) return;
      setOffer(pullRequestOfferFromDraft(draft));
    } catch (err) {
      if (ticket.current !== mine) return;
      setOffer(pullRequestOfferStop(errorText(err)));
    }
  }

  function dismiss() {
    ticket.current += 1;
    setOffer(pullRequestOfferClosed());
  }

  function edit(patch: Partial<PullRequestFields>) {
    setOffer((current) => pullRequestOfferChange(current, patch));
  }

  async function send() {
    const current = offerRef.current;
    if (!pullRequestCanSend(current) || !workspace) return;
    const mine = ++ticket.current;
    const sending = pullRequestOfferSend(current);
    setOffer(sending);
    if (sending.phase !== "sending") return;
    try {
      const changes = await api.gitStatus(workspace, false);
      if (changes.length > 0) {
        const message = sending.commit.trim() || sending.title.trim();
        if (!message) throw new Error("Commit message is empty.");
        await api.gitStage(
          workspace,
          changes.map((row) => row.path),
        );
        await api.gitCommit(workspace, message);
      }
      await api.gitSync(workspace, upstream ? "push" : "publish");
      const created = await api.gitCreatePullRequest(workspace, sending.title.trim(), sending.body);
      if (ticket.current !== mine) return;
      setOffer(pullRequestOfferClosed());
      if (created.url) onOpen(created.url);
    } catch (err) {
      if (ticket.current !== mine) return;
      setOffer(pullRequestOfferFail(sending, errorText(err)));
    } finally {
      if (ticket.current === mine) onRefresh();
    }
  }

  return { offer, open, dismiss, edit, send };
}
