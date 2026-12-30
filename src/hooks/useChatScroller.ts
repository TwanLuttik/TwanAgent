import { useLayoutEffect, useRef, type RefObject } from "react";
import { ChatScroller } from "../lib/chat-scroller";

/**
 * Scroll behavior for one chat scroller.
 * `chatId` is empty while the selected chat's transcript has not mounted.
 */
export function useChatScroller(
  scroller: RefObject<HTMLElement | null>,
  chatId: string,
  stick?: RefObject<boolean>,
) {
  const own = useRef(true);
  const control = useRef<ChatScroller | null>(null);
  useLayoutEffect(() => {
    if (!scroller.current) return;
    const next = new ChatScroller(scroller.current, own);
    control.current = next;
    return () => {
      next.destroy();
      control.current = null;
    };
  }, [scroller]);
  useLayoutEffect(() => {
    control.current?.sync(chatId, stick ?? own);
  });
}
