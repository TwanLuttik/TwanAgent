// Connects a client's feed to a pipeline.
import type { CaptainClient } from "../client/types.ts";
import { detailOf, type Pipeline } from "./pipeline.ts";

export function bind(client: CaptainClient, pipeline: Pipeline, changed: () => void = () => {}): () => void {
  const feed = client.feed;
  if (!feed) return () => {};
  let hosts = "";
  const follow = () => {
    const s = client.getState();
    const key = s.hosts.map((h) => `${h.host.id}:${h.phase}`).join(" ");
    if (key !== hosts) {
      hosts = key;
      pipeline.reach(s.hosts.filter((h) => h.phase === "online" || h.phase === "relayed").map((h) => h.host.id), s.hosts.map((h) => h.host.id));
      changed();
    }
    const chat = s.chat?.chat;
    if (s.chat && chat) pipeline.chat({ captainId: s.chat.captainId, plan: chat.plan, detail: detailOf({ live: chat.live, members: chat.members ?? [] }) });
    else if (!s.chat) pipeline.chat(null);
  };
  follow();
  const offs = [
    client.subscribe(follow),
    feed.onList((l) => {
      pipeline.list(l);
      changed();
    }),
    feed.onAction((a) => {
      pipeline.act(a);
      changed();
    }),
  ];
  return () => offs.forEach((off) => off());
}
