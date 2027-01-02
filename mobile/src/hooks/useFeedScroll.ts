import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { FlatList, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { motionReduced } from "./useMotion";

const AWAY = 160;
const NEAR = 60;
const HOLD = { minIndexForVisible: 0 };

export type FeedHandle = { toBottom: () => void };

/** Follows an inverted chat list: pinned at the newest message, steady while reading back. */
export function useFeedScroll<T>(newest: string, handle?: RefObject<FeedHandle | null>) {
  const list = useRef<FlatList<T>>(null);
  const dragged = useRef(false);
  const [away, setAway] = useState(false);
  const [mark, setMark] = useState(newest);

  const onScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = e.nativeEvent.contentOffset.y;
    setAway((was) => (was ? y > NEAR : y > AWAY));
  }, []);
  const onScrollBeginDrag = useCallback(() => {
    dragged.current = true;
  }, []);
  const toBottom = useCallback(() => {
    list.current?.scrollToOffset({ offset: 0, animated: !motionReduced() });
    setAway(false);
  }, []);

  useEffect(() => {
    if (!away) setMark(newest);
  }, [away, newest]);
  useEffect(() => {
    if (!handle) return;
    handle.current = { toBottom };
    return () => {
      handle.current = null;
    };
  }, [handle, toBottom]);

  return {
    list,
    away,
    /** Something arrived while reading back. */
    missed: away && newest !== mark,
    dragged,
    toBottom,
    props: { onScroll, onScrollBeginDrag, scrollEventThrottle: 64, maintainVisibleContentPosition: away ? HOLD : undefined },
  };
}
