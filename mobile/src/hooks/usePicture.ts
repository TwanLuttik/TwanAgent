import { useCallback, useEffect, useState } from "react";
import type { Picture } from "../client/images";
import type { ImageRef } from "../protocol/types";
import { useClient } from "./useClient";

export function usePicture(img: ImageRef, full = false) {
  const client = useClient();
  const [got, setGot] = useState<{ id: string; pic?: Picture; failed?: boolean } | null>(null);
  const [tries, setTries] = useState(0);
  const held = client.heldImage(img, full);
  const { id, member_id } = img;
  useEffect(() => {
    if (held) return setGot((g) => (g?.pic === held ? g : { id, pic: held }));
    let on = true;
    client.image({ id, member_id, name: "", width: 0, height: 0 }, full).then(
      (pic) => on && setGot({ id, pic }),
      () => on && setGot((g) => (g?.id === id && g.pic ? g : { id, failed: true })),
    );
    return () => {
      on = false;
    };
  }, [client, id, member_id, full, held, tries]);
  const mine = got?.id === id ? got : null;
  const retry = useCallback(() => {
    setGot(null);
    setTries((n) => n + 1);
  }, []);
  return { pic: held ?? mine?.pic, failed: !held && !!mine?.failed, retry };
}
