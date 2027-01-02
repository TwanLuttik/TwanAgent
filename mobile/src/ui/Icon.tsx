import { memo } from "react";
import Svg, { Path } from "react-native-svg";
import { C } from "./theme";

const PATHS = {
  back: "M15 5l-7 7 7 7",
  right: "M9 5l7 7-7 7",
  down: "M5 9l7 7 7-7",
  up: "M12 19V5M5.5 11.5L12 5l6.5 6.5",
  close: "M6 6l12 12M18 6L6 18",
  check: "M5 12.5l4.5 4.5L19 7.5",
  stop: "M7 7h10v10H7z",
  chat: "M20 12a8 8 0 0 1-11.6 7.1L4 20l1-4.2A8 8 0 1 1 20 12z",
  team: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8",
  link: "M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1",
  desktop: "M4 5h16v11H4zM9 20h6M12 16v4",
  server: "M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01",
  phone: "M7 3h10v18H7zM11 18h2",
  qr: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM20 14v.01M18 18h2v2h-2zM14 20h.01",
  paste: "M9 4h6v3H9zM9 5H6v16h12V5h-3",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  alert: "M12 4l9 16H3zM12 10v4M12 17h.01",
  shield: "M12 3l8 3v6c0 4.5-3.4 7.8-8 9-4.6-1.2-8-4.5-8-9V6z",
  refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6",
  leave: "M10 4H5v16h5M15 8l4 4-4 4M19 12H9",
  plan: "M4 6l1.5 1.5L8 5M4 13l1.5 1.5L8 12M11 6h9M11 13h9M11 19h9M5 19h1",
  chart: "M5 20V11M12 20V5M19 20v-6",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4",
  bolt: "M13 3L5 14h6l-1 7 8-11h-6z",
  relay: "M4 12h4M16 12h4M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
  key: "M8 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 12h9M18 12v3",
  terminal: "M5 7l5 5-5 5M13 18h6",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2",
  pencil: "M4 20l1-4L16 5l3 3L8 19zM14 7l3 3",
  list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
  play: "M8 5l11 7-11 7z",
  bookmark: "M6 4h12v17l-6-4-6 4z",
  flag: "M5 21V4M5 5h12l-2 4 2 4H5",
  forward: "M7 17L17 7M8 7h9v9",
  reply: "M5 5v7a3 3 0 0 0 3 3h11M15 11l4 4-4 4",
  arrowLeft: "M19 12H5M11.5 5.5L5 12l6.5 6.5",
  arrowDown: "M12 5v14M5.5 12.5L12 19l6.5-6.5",
  share: "M12 15V4M8 8l4-4 4 4M7 11H5v9h14v-9h-2",
  select: "M8 4h8M8 20h8M12 4v16M4 9v6M20 9v6",
  offline: "M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5-2.7M14.5 10.5A10 10 0 0 1 19 13M2 9.5a15 15 0 0 1 4-2.6M10.5 6A15 15 0 0 1 22 9.5M12 20h.01",
  plus: "M12 5v14M5 12h14",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3",
  micOff: "M4 4l16 16M9 9v3a3 3 0 0 0 5 2.2M15 10V6a3 3 0 0 0-5.7-1.3M5.5 11.5a6.5 6.5 0 0 0 10.6 5M18.5 11.5a6.5 6.5 0 0 1-.4 2.2M12 18v3",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.6 3.7 5.6 3.7 9s-1.2 6.4-3.7 9c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3z",
  gauge: "M4.5 18a9 9 0 1 1 15 0M12 13l4-4M12 13h.01",
  folder: "M3 6h6l2 2.5h10V19H3z",
  doc: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h4",
  code: "M8.5 7L3.5 12l5 5M15.5 7l5 5-5 5",
  book: "M12 6.5C10 5 7 4.5 3.5 5v13.5C7 18 10 18.5 12 20c2-1.5 5-2 8.5-1.5V5C17 4.5 14 5 12 6.5zM12 6.5V20",
  more: "M5.5 12h.01M12 12h.01M18.5 12h.01",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5.5M12 7.5h.01",
  sliders: "M4 7h9M17 7h3M15 5v4M4 17h3M11 17h9M9 15v4",
} as const;

export type IconName = keyof typeof PATHS;

export const Icon = memo(function Icon({ name, size = 16, color = C.ink, weight = 2 }: { name: IconName; size?: number; color?: string; weight?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={name === "stop" ? color : "none"} stroke={color} strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round">
      <Path d={PATHS[name]} />
    </Svg>
  );
});
