import type { CaptainClient, ChatView, ClientState, MemberView } from "../client/types.ts";

const GONE = "This chat isn't open anymore. Go back and try again.";

const owners = new WeakMap<CaptainClient, () => boolean>();

/** Whether this screen's chat is the one the client has open right now. */
export const holdsChat = (client: CaptainClient) => owners.get(client)?.() ?? true;

/**
 * The client as one screen sees it. The client holds a single open chat; a screen
 * that is covered or leaving keeps showing what it last had, and can't act on
 * whichever chat is open instead.
 */
export function scopeClient(client: CaptainClient, captainId: string, memberId?: string): CaptainClient {
  let chat: ChatView | null = null;
  let member: MemberView | null = null;
  let from: ClientState | null = null;
  let view: ClientState | null = null;

  const mine = () => client.getState().chat?.captainId === captainId;
  const getState = () => {
    const s = client.getState();
    if (s === from && view) return view;
    from = s;
    const live = s.chat?.captainId === captainId;
    if (live) chat = s.chat;
    if (live && s.member && (!memberId || s.member.memberId === memberId)) member = s.member;
    const m = memberId ? member : live ? s.member : null;
    view = live && m === s.member ? s : { ...s, chat, member: m };
    return view;
  };
  const act = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => (...a: A): Promise<R> => (mine() ? fn(...a) : Promise.reject(new Error(GONE)));
  const quiet = <A extends unknown[]>(fn: (...a: A) => Promise<void>) => (...a: A): Promise<void> => (mine() ? fn(...a) : Promise.resolve());

  const own: Partial<CaptainClient> = {
    getState,
    subscribe: (fn) => client.subscribe(fn),
    loadOlder: quiet(() => client.loadOlder()),
    send: quiet((t: string) => client.send(t)),
    retrySend: quiet((id: string) => client.retrySend(id)),
    dropSend: (id) => void (mine() && client.dropSend(id)),
    stopWork: act((id?: string) => client.stopWork(id)),
    approve: act((id: string, allow: boolean) => client.approve(id, allow)),
    choose: act((id: string, answers: string[]) => client.choose(id, answers)),
    models: act(() => client.models()),
    setModel: act((c) => client.setModel(c)),
    image: act((ref, full?: boolean) => client.image(ref, full)),
    heldImage: (ref, full) => (mine() ? client.heldImage(ref, full) : undefined),
    doc: act((ref) => client.doc(ref)),
    heldDoc: (ref) => (mine() ? client.heldDoc(ref) : undefined),
    openMember: (id) => void (mine() && client.openMember(id)),
  };
  // Everything else, including methods added later, goes straight through.
  const scoped = new Proxy(client, {
    get(target, key) {
      if (Object.prototype.hasOwnProperty.call(own, key)) return own[key as keyof CaptainClient];
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  owners.set(scoped, mine);
  return scoped;
}
