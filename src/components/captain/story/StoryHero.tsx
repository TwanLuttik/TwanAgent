import { memo, type CSSProperties, type ReactNode } from "react";
import { useDitherMask } from "../../../hooks/useStoryPane";
import { captainAvatarColor } from "../../../lib/captain-avatar";
import type { CaptainProfile } from "../../../lib/captain-profile";
import { captainTint, DITHER_COLS, DITHER_DOT, DITHER_ROWS, type DitherShape } from "../../../lib/captain-tint";
import type { WeekDay } from "../../../lib/captain-story-view";
import { count } from "../../../lib/captain-summary";
import { cn } from "../../../lib/cn";
import { tip } from "../../../lib/tooltip";
import { CaptainAvatar } from "../../CaptainAvatar";
import { Symbol } from "../../Symbol";
import { focusRing } from "../../ui/styles";
import { Pill } from "./StoryBits";

/** The header takes the captain's own color. */
export function tintOf(profile: CaptainProfile): CSSProperties {
  return captainTint(captainAvatarColor(profile.color)) as CSSProperties;
}

/** A wash in the captain's color under a still dither, drawn once. */
export const Backdrop = memo(function Backdrop({ seed, shape }: { seed: number; shape: DitherShape }) {
  const mask = useDitherMask(seed, shape);
  const size = `${DITHER_COLS * DITHER_DOT}px ${DITHER_ROWS[shape] * DITHER_DOT}px`;
  return (
    <div className="story-backdrop" aria-hidden>
      <i className="story-wash" />
      {mask ? (
        <i className="story-dots">
          <i style={{ WebkitMaskImage: mask, maskImage: mask, WebkitMaskSize: size, maskSize: size }} />
        </i>
      ) : null}
    </div>
  );
});

const Face = ({ profile, moving, className }: { profile: CaptainProfile; moving: boolean; className: string }) => (
  <CaptainAvatar still={!moving} color={profile.color} seed={profile.seed} className={cn("shrink-0 [image-rendering:pixelated]", className)} />
);

export function StopAll({ onStop }: { onStop: () => void }) {
  return (
    <Pill onClick={onStop} title="Stop all work" className="hover:bg-err/15! hover:text-err!">
      <Symbol name="stop.fill" className="size-2.5 shrink-0" />
      <span className="@max-[17rem]/story:sr-only">Stop all</span>
    </Pill>
  );
}

export const StoryHero = memo(function StoryHero({ profile, job, working, away, week, picked, onDay, onSettings, onStop }: { profile: CaptainProfile; /** Null hides the job line. */ job: string | null; working: boolean; away: boolean; week: WeekDay[] | null; picked: number; onDay: (day: WeekDay) => void; onSettings: () => void; onStop?: () => void }) {
  return (
    <header className="story-glow" data-away={away ? "" : undefined}>
      <Backdrop seed={profile.seed} shape="tall" />
      <div className="story-hero story-body pt-3.5 pb-3" data-away={away ? "" : undefined}>
        <div className="flex items-center gap-3">
          <button type="button" onClick={onSettings} title={job || "Captain settings"} className={cn("-m-1 flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-[10px] p-1 text-left", focusRing)}>
            <Face profile={profile} moving={working} className="story-face size-10 @[24rem]/story:size-11" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[18px] leading-[22px] font-semibold tracking-[-0.01em] text-ink">{profile.name.trim() || "Captain"}</span>
              {job !== null ? <span className={cn("mt-0.5 line-clamp-2 text-[12.5px] leading-[17px] @[24rem]/story:text-[13px]", job ? "text-ink/80" : "text-ink/60")}>{job || "Give this captain a standing job."}</span> : null}
            </span>
          </button>
          {onStop ? <StopAll onStop={onStop} /> : null}
        </div>
        {week ? (
          <div className="mt-2.5 grid grid-cols-7 gap-1" role="group" aria-label="Activity this week">
            {week.map((d, i) => (
              <button
                key={d.day}
                type="button"
                className={cn("story-day flex cursor-pointer flex-col items-center gap-1 rounded-[6px] py-0.5 text-[10.5px] leading-3 text-ink/65 disabled:cursor-default disabled:text-ink/45 data-on:font-medium data-on:text-ink!", focusRing)}
                data-on={(picked ? picked === d.day : i === 6) ? "" : undefined}
                disabled={!d.count}
                aria-label={`${d.label}: ${d.count ? count(d.count, "job") : "no work"}`}
                {...tip(d.label, { detail: d.count ? count(d.count, "job") : "No work", side: "bottom" })}
                onClick={() => onDay(d)}
              >
                <span className="flex h-6 w-full items-end justify-center">
                  <i className="story-bar" style={{ height: `${Math.max(12, d.share * 100)}%`, animationDelay: `${i * 30}ms` }} />
                </span>
                {d.letter}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </header>
  );
});

/** The compact header of the other tabs, and of the timeline once scrolled. */
export const SlimHero = memo(function SlimHero({ profile, working, onSettings, children }: { profile: CaptainProfile; working: boolean; onSettings: () => void; children?: ReactNode }) {
  return (
    <div className="relative isolate">
      <Backdrop seed={profile.seed} shape="slim" />
      <div className="story-body flex min-h-12 items-center gap-2.5 py-2.5">
        <button type="button" onClick={onSettings} title="Captain settings" className={cn("-m-1 flex min-w-0 cursor-pointer items-center gap-2.5 rounded-[8px] p-1", focusRing)}>
          <Face profile={profile} moving={working} className="size-[26px]" />
          <span className="truncate text-[15px] font-semibold text-ink">{profile.name.trim() || "Captain"}</span>
        </button>
        <span className="flex-1" />
        {children}
      </div>
    </div>
  );
});
