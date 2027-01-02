import { useCallback, useEffect, useRef, useState } from "react";
import { newlyPaired, type MobileAction, type MobileOffer, type MobileStatus } from "../lib/mobile-access";
import { mobileControl, mobileOffer, onMobileChanged } from "../lib/tauri";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Mobile access settings, kept current, and the pairing code on screen. */
export function useMobileAccess() {
  const [status, setStatus] = useState<MobileStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [offer, setOffer] = useState<(MobileOffer & { before: string[]; live: boolean }) | null>(null);
  const [paired, setPaired] = useState("");
  const latest = useRef(0);
  const offering = useRef(false);
  const shown = useRef(false);

  const take = useCallback((next: MobileStatus) => {
    setStatus(next);
    if (!next.ready) return;
    setOffer((now) => {
      if (!now) return now;
      if (!next.enabled) return null;
      // A read that started before the offer may still say no code is open.
      return next.pairing && !now.live ? { ...now, live: true } : now;
    });
  }, []);

  const reload = useCallback(() => {
    const turn = ++latest.current;
    return mobileControl({ op: "status" }).then(
      (next) => {
        if (turn === latest.current) take(next);
      },
      (e) => {
        if (turn === latest.current) setStatus((prev) => prev ?? { ready: false, error: message(e) });
      },
    );
  }, [take]);

  useEffect(() => {
    shown.current = true;
    void reload();
    const stop = onMobileChanged(() => void reload()).catch(() => () => undefined);
    const timer = window.setInterval(() => void reload(), 15_000);
    return () => {
      shown.current = false;
      window.clearInterval(timer);
      void stop.then((fn) => fn());
      // Leaving the page withdraws the code.
      if (offering.current) void mobileControl({ op: "cancel_pair" }).catch(() => undefined);
    };
  }, [reload]);

  useEffect(() => {
    offering.current = offer !== null;
    if (!offer || !status?.ready) return;
    const fresh = newlyPaired(offer.before, status.devices);
    if (fresh) {
      setPaired(fresh.name);
      setOffer(null);
    }
  }, [offer, status]);

  const act = useCallback(
    async (action: MobileAction) => {
      setBusy(action.op);
      setError("");
      try {
        const next = await mobileControl(action);
        latest.current++;
        take(next);
        return true;
      } catch (e) {
        setError(message(e));
        void reload();
        return false;
      } finally {
        setBusy("");
      }
    },
    [reload, take],
  );

  const pair = useCallback(async () => {
    const before = status?.ready ? status.devices.map((d) => d.id) : [];
    setBusy("pair");
    setError("");
    setPaired("");
    try {
      const next = await mobileOffer();
      if (!shown.current) {
        await mobileControl({ op: "cancel_pair" });
        return;
      }
      latest.current++;
      setOffer({ ...next, before, live: false });
    } catch (e) {
      setOffer(null);
      setError(message(e));
    } finally {
      setBusy("");
      void reload();
    }
  }, [reload, status]);

  const cancel = useCallback(() => {
    setOffer(null);
    void act({ op: "cancel_pair" });
  }, [act]);

  /** The code was withdrawn elsewhere before it expired. */
  const withdrawn = Boolean(offer?.live && status?.ready && !status.pairing);
  return { status, error, busy, offer, withdrawn, paired, act, pair, cancel };
}

/** The current time, ticking each second while `on`. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [on]);
  return now;
}
