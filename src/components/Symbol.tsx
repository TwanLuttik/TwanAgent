import { useId, type ReactNode } from "react";

const stroke = {
  fill: "none",
  stroke: "currentColor",
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

const thick = {
  ...stroke,
  strokeWidth: 2.5,
};

/** One weight and one ring for the controls and states on a team card. */
const team = (children: ReactNode) => (
  <g {...stroke} strokeWidth={2.2}>
    {children}
  </g>
);
const teamState = (children: ReactNode) =>
  team(
    <>
      <circle cx="12" cy="12" r="9.4" fill="currentColor" fillOpacity={0.16} />
      {children}
    </>,
  );

/** The chat dock pills share the team weight and one footprint, drawn to read at 14px. */
const dock = team;

const ICONS: Record<string, ReactNode> = {
  "dock.mcp": dock(
    <>
      <path d="M8.6 3.2v4.5M15.4 3.2v4.5M12 17.2v3.6" />
      <path d="M6.4 7.7h11.2a1.2 1.2 0 0 1 1.2 1.2v2.5a5.8 5.8 0 0 1-5.8 5.8h-2a5.8 5.8 0 0 1-5.8-5.8V8.9a1.2 1.2 0 0 1 1.2-1.2Z" />
    </>,
  ),
  "dock.skills": dock(
    <>
      <path d="M10.4 5.8c.9 4.1 3.3 6.5 7.4 7.4-4.1.9-6.5 3.3-7.4 7.4-.9-4.1-3.3-6.5-7.4-7.4 4.1-.9 6.5-3.3 7.4-7.4Z" />
      <path
        d="M18.4 3.2c.3 1.3 1.1 2.1 2.4 2.4-1.3.3-2.1 1.1-2.4 2.4-.3-1.3-1.1-2.1-2.4-2.4 1.3-.3 2.1-1.1 2.4-2.4Z"
        fill="currentColor"
        strokeWidth={1.6}
      />
    </>,
  ),
  "team.message": team(
    <>
      <path d="M12 3.4c5 0 9 3.6 9 8s-4 8-9 8c-1.1 0-2.2-.2-3.2-.5l-4.6 1.5 1.3-3.9C4 15.1 3 13.3 3 11.4c0-4.4 4-8 9-8Z" />
      <path d="M8.6 11.5h.01M12 11.5h.01M15.4 11.5h.01" strokeWidth={2.5} />
    </>,
  ),
  "team.stop": team(
    <>
      <circle cx="12" cy="12" r="9.4" />
      <rect x="8.6" y="8.6" width="6.8" height="6.8" rx="1.6" fill="currentColor" stroke="none" />
    </>,
  ),
  "team.expand": team(<path d="m6.5 9.5 5.5 5.5 5.5-5.5" />),
  "team.details": team(
    <>
      <rect x="3" y="4.2" width="18" height="15.6" rx="3.6" />
      <path d="M14.5 4.4v15.2" />
      <path d="M17.7 9v2.4" />
    </>,
  ),
  "team.reply": team(<path d="M9.5 5.5 4 11l5.5 5.5M4.5 11H14a6 6 0 0 1 6 6v1.5" />),
  "team.retry": team(<path d="M4 12a8 8 0 1 0 2.6-5.9L4 8.5M4 4v4.8h4.8" />),
  "team.resume": team(<path d="M8 6.2v11.6a1 1 0 0 0 1.5.9l9.3-5.8a1 1 0 0 0 0-1.8L9.5 5.3A1 1 0 0 0 8 6.2Z" />),
  "team.done": teamState(<path d="m8 12.4 2.8 2.8 5.4-5.8" />),
  "team.failed": teamState(
    <>
      <path d="M12 7.4v5.2" />
      <path d="M12 16.4h.01" strokeWidth={2.8} />
    </>,
  ),
  "team.stopped": teamState(<rect x="8.8" y="8.8" width="6.4" height="6.4" rx="1.5" fill="currentColor" stroke="none" />),
  "team.paused": teamState(<path d="M9.6 9v6M14.4 9v6" />),
  "team.queued": team(<path d="M12 2.6a9.4 9.4 0 1 1 0 18.8 9.4 9.4 0 0 1 0-18.8ZM12 7.6V12l3 2" />),
  "team.todo": team(<circle cx="12" cy="12" r="9.4" />),
  "team.skipped": team(
    <>
      <circle cx="12" cy="12" r="9.4" />
      <path d="M8.2 12h7.6" />
    </>,
  ),
  "team.held": teamState(<circle cx="12" cy="12" r="3.6" fill="currentColor" stroke="none" />),
  "team.jump": team(<path d="M12 19V5M6 11l6-6 6 6" />),
  "team.members": team(
    <>
      <circle cx="9" cy="8" r="3.6" />
      <path d="M2.8 19.5c.5-3.2 3-5.2 6.2-5.2s5.7 2 6.2 5.2M16 4.7a3.6 3.6 0 0 1 0 6.6M18 14.8c1.8.8 2.9 2.4 3.2 4.7" />
    </>,
  ),
  "folder.badge.plus": (
    <>
      <path d="M11.5 18.6H6.2a2.6 2.6 0 0 1-2.6-2.6V7.6A2.6 2.6 0 0 1 6.2 5h2.9c.7 0 1.3.3 1.7.9l1.1 1.5h5.9a2.6 2.6 0 0 1 2.6 2.6v1.4" {...stroke} />
      <path d="M17.5 14v6M14.5 17h6" {...stroke} />
    </>
  ),
  "rail.compose": (
    <>
      <path d="M11.5 4.6H7.6a3.2 3.2 0 0 0-3.2 3.2v8.8a3.2 3.2 0 0 0 3.2 3.2h8.8a3.2 3.2 0 0 0 3.2-3.2v-3.9" {...stroke} />
      <path d="m16.6 4.3 3.1 3.1-7.2 7.2-3.9.8.8-3.9Z" {...stroke} />
    </>
  ),
  "rail.chats": (
    <>
      <path d="M8.4 16.4h-.2l-4.2 3.4V7.6A3.2 3.2 0 0 1 7.2 4.4h9.6A3.2 3.2 0 0 1 20 7.6v5.6a3.2 3.2 0 0 1-3.2 3.2Z" {...stroke} />
      <path d="M8.2 9h7.6M8.2 12.4h4.6" {...stroke} />
    </>
  ),
  "settings.appearance": (
    <>
      <path
        d="M12 3.6a8.4 8.4 0 0 0 0 16.8c1.2 0 1.8-.8 1.8-1.7 0-.5-.2-.9-.5-1.2-.3-.4-.5-.7-.5-1.2 0-1 .8-1.7 1.8-1.7h1.9c2.2 0 3.9-1.7 3.9-3.9 0-4-3.8-7.1-8.4-7.1Z"
        {...stroke}
      />
      <g fill="currentColor">
        <circle cx="7.9" cy="11.4" r="1.25" />
        <circle cx="10.4" cy="7.8" r="1.25" />
        <circle cx="14.6" cy="7.9" r="1.25" />
      </g>
    </>
  ),
  "settings.browser": (
    <>
      <circle cx="12" cy="12" r="8.4" {...stroke} />
      <path d="M3.6 12h16.8M12 3.6c2.3 2.4 3.5 5.2 3.5 8.4s-1.2 6-3.5 8.4c-2.3-2.4-3.5-5.2-3.5-8.4s1.2-6 3.5-8.4Z" {...stroke} />
    </>
  ),
  "settings.providers": (
    <>
      <rect x="6.3" y="6.3" width="11.4" height="11.4" rx="2.4" {...stroke} />
      <rect x="10.2" y="10.2" width="3.6" height="3.6" rx="0.6" {...stroke} />
      <path
        d="M9.8 3.4v2.8M14.2 3.4v2.8M9.8 17.8v2.8M14.2 17.8v2.8M3.4 9.8h2.8M3.4 14.2h2.8M17.8 9.8h2.8M17.8 14.2h2.8"
        {...stroke}
      />
    </>
  ),
  "settings.voice": (
    <path d="M4 10.4v3.2M8 7.2v9.6M12 3.8v16.4M16 7.2v9.6M20 10.4v3.2" {...stroke} />
  ),
  "settings.projects": (
    <path
      d="M3.6 7a2.2 2.2 0 0 1 2.2-2.2h3.4c.7 0 1.3.3 1.7.8l1 1.3c.3.4.8.6 1.3.6h5a2.2 2.2 0 0 1 2.2 2.2V17a2.2 2.2 0 0 1-2.2 2.2H5.8A2.2 2.2 0 0 1 3.6 17Z"
      {...stroke}
    />
  ),
  "settings.permissions": (
    <>
      <path
        d="M11.3 3.8a1.8 1.8 0 0 1 1.4 0l5.6 2.1c.6.2.9.7.9 1.3v4.3c0 4.2-3 7.3-6.6 8.9a1.5 1.5 0 0 1-1.2 0c-3.6-1.6-6.6-4.7-6.6-8.9V7.2c0-.6.3-1.1.9-1.3Z"
        {...stroke}
      />
      <path d="m9 11.9 2.1 2.1 4-4.2" {...stroke} />
    </>
  ),
  "settings.credentials": (
    <>
      <circle cx="8.2" cy="15.8" r="4.4" {...stroke} />
      <path d="m11.4 12.6 8.4-8.4M16.6 7.4l2.8 2.8M14 10l2 2" {...stroke} />
      <circle cx="7.4" cy="16.6" r="1.1" fill="currentColor" />
    </>
  ),
  "settings.mcp": (
    <>
      <path d="M9 3.6v4M15 3.6v4" {...stroke} />
      <path d="M5.4 7.8h13.2v2.8a6.4 6.4 0 0 1-6.4 6.4h-.4a6.4 6.4 0 0 1-6.4-6.4Z" {...stroke} />
      <path d="M12 17v3.6" {...stroke} />
    </>
  ),
  "settings.usage": (
    <>
      <path d="M4 4.4v13.4a2.2 2.2 0 0 0 2.2 2.2H20" {...stroke} />
      <path d="m8 14.6 3.6-4.2 3 2.6 5-6" {...stroke} />
    </>
  ),
  "settings.limits": (
    <>
      <path d="M5.6 18.4a8.6 8.6 0 1 1 12.8 0" {...stroke} />
      <path d="m12 13.6 3.6-4.2" {...stroke} />
      <circle cx="12" cy="13.6" r="1.4" fill="currentColor" />
    </>
  ),
  "settings.servers": (
    <>
      <rect x="3.8" y="4.2" width="16.4" height="6.4" rx="2" {...stroke} />
      <rect x="3.8" y="13.4" width="16.4" height="6.4" rx="2" {...stroke} />
      <g fill="currentColor">
        <circle cx="7.6" cy="7.4" r="1.15" />
        <circle cx="7.6" cy="16.6" r="1.15" />
      </g>
    </>
  ),
  "settings.mobile": (
    <>
      <rect x="6.4" y="2.8" width="11.2" height="18.4" rx="2.6" {...stroke} />
      <path d="M10.6 17.6h2.8" {...stroke} />
    </>
  ),
  "settings.storage": (
    <>
      <ellipse cx="12" cy="6.6" rx="7.4" ry="2.8" {...stroke} />
      <path d="M4.6 6.6v10.8c0 1.5 3.3 2.8 7.4 2.8s7.4-1.3 7.4-2.8V6.6M4.6 12c0 1.5 3.3 2.8 7.4 2.8s7.4-1.3 7.4-2.8" {...stroke} />
    </>
  ),
  desktop: (
    <>
      <rect x="3.4" y="4.2" width="17.2" height="11" rx="1.6" {...stroke} />
      <path d="M8.6 19.4h6.8M12 15.2v4.2" {...stroke} />
    </>
  ),
  star: (
    <path d="m12 3.6 2.1 4.7 5.1.5-3.8 3.4 1.1 5.1L12 14.8 7.5 17.3l1.1-5.1L4.8 8.8l5.1-.5Z" {...stroke} />
  ),
  "star.fill": (
    <path d="m12 3.2 2.3 5.1 5.6.5-4.2 3.7 1.3 5.6L12 15.4 7 18.1l1.3-5.6L4.1 8.8l5.6-.5Z" fill="currentColor" />
  ),
  checklist: (
    <>
      <path d="M4.2 6.2 5.7 7.7 8.2 4.8M4.2 12l1.5 1.5L8.2 10.6M4.2 17.8l1.5 1.5 2.5-2.9" {...stroke} />
      <path d="M11 6.4h8.4M11 12h8.4M11 17.6h8.4" {...stroke} />
    </>
  ),
  externaldrive: (
    <>
      <rect x="2.6" y="7.4" width="18.8" height="8.4" rx="2.1" {...stroke} />
      <circle cx="6.4" cy="11.6" r="0.95" fill="currentColor" />
      <path d="M7 15.8v1.6M17 15.8v1.6" {...stroke} />
    </>
  ),
  "externaldrive.fill": (
    <>
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M4.7 7.4h14.6A2.1 2.1 0 0 1 21.4 9.5v4.2a2.1 2.1 0 0 1-2.1 2.1H4.7A2.1 2.1 0 0 1 2.6 13.7V9.5A2.1 2.1 0 0 1 4.7 7.4Zm1.7 5.15a1.05 1.05 0 1 0 0-2.1 1.05 1.05 0 0 0 0 2.1Z"
      />
      <path d="M7 15.8v1.6M17 15.8v1.6" {...stroke} />
    </>
  ),
  "rectangle.stack": (
    <>
      <rect x="5.2" y="4.2" width="14.2" height="9.6" rx="1.8" {...stroke} />
      <rect x="3.4" y="8.4" width="14.2" height="9.6" rx="1.8" {...stroke} />
    </>
  ),
  "rectangle.stack.fill": (
    <>
      <rect x="5.2" y="4.2" width="14.2" height="9.6" rx="1.8" fill="currentColor" opacity="0.4" />
      <rect x="3.4" y="8.4" width="14.2" height="9.6" rx="1.8" fill="currentColor" />
    </>
  ),
  folder: (
    <path
      d="M3.3 8.6A2.1 2.1 0 0 1 5.4 6.5h3.1l1.55 1.75h8.65A2.1 2.1 0 0 1 20.8 10.35v7.15a2.1 2.1 0 0 1-2.1 2.1H5.4A2.1 2.1 0 0 1 3.3 17.5Z"
      {...stroke}
    />
  ),
  "folder.fill": (
    <path
      d="M3.3 8.6A2.1 2.1 0 0 1 5.4 6.5h3.1l1.55 1.75h8.65A2.1 2.1 0 0 1 20.8 10.35v7.15a2.1 2.1 0 0 1-2.1 2.1H5.4A2.1 2.1 0 0 1 3.3 17.5Z"
      fill="currentColor"
    />
  ),
  book: (
    <>
      <path
        d="M4.4 5.6c1.6-.8 3.4-1 5-.4.8.3 1.6.6 2.6.6s1.8-.3 2.6-.6c1.6-.6 3.4-.4 5 .4v13.2c-1.6-.8-3.4-1-5-.4-.8.3-1.6.6-2.6.6s-1.8-.3-2.6-.6c-1.6-.6-3.4-.4-5 .4Z"
        {...stroke}
      />
      <path d="M12 5.8v13" {...stroke} />
    </>
  ),
  "book.fill": (
    <path
      d="M4.4 5.6c1.6-.8 3.4-1 5-.4.8.3 1.6.6 2.6.6s1.8-.3 2.6-.6c1.6-.6 3.4-.4 5 .4v13.2c-1.6-.8-3.4-1-5-.4-.8.3-1.6.6-2.6.6s-1.8-.3-2.6-.6c-1.6-.6-3.4-.4-5 .4Z"
      fill="currentColor"
    />
  ),
  doc: (
    <>
      <path d="M7.8 3.4h5.4L19.6 9.8V19.6A1.6 1.6 0 0 1 18 21.2H7.8A1.6 1.6 0 0 1 6.2 19.6V5A1.6 1.6 0 0 1 7.8 3.4Z" {...stroke} />
      <path d="M13.2 3.4V9.4H19.6" {...stroke} />
    </>
  ),
  "doc.fill": (
    <path
      d="M7.4 3.4h5.6v6.2H20V19.6A1.7 1.7 0 0 1 18.3 21.3H7.4A1.7 1.7 0 0 1 5.7 19.6V5.1A1.7 1.7 0 0 1 7.4 3.4Z"
      fill="currentColor"
    />
  ),
  cloud: (
    <path
      d="M7.4 17.6h8.7a3.5 3.5 0 0 0 .5-7 4.6 4.6 0 0 0-8.8-1.2A3.2 3.2 0 0 0 7.4 17.6Z"
      {...stroke}
    />
  ),
  "cloud.fill": (
    <path
      d="M7.4 17.6h8.7a3.5 3.5 0 0 0 .5-7 4.6 4.6 0 0 0-8.8-1.2A3.2 3.2 0 0 0 7.4 17.6Z"
      fill="currentColor"
    />
  ),
  "cloud.server": (
    <>
      <path
        d="M8.2 11.4h7.2a2.7 2.7 0 0 0 .4-5.3 3.6 3.6 0 0 0-6.9-.9 2.5 2.5 0 0 0-.7 6.2Z"
        {...stroke}
      />
      <rect x="6.2" y="13.2" width="11.6" height="3.2" rx="0.9" {...stroke} />
      <rect x="6.2" y="17.6" width="11.6" height="3.2" rx="0.9" {...stroke} />
      <circle cx="8.4" cy="14.8" r="0.55" fill="currentColor" />
      <circle cx="8.4" cy="19.2" r="0.55" fill="currentColor" />
    </>
  ),
  at: (
    <>
      <circle cx="12" cy="12" r="3.1" {...stroke} />
      <path d="M15.1 12v2.6a2.1 2.1 0 0 0 4.2 0V12" {...stroke} />
      <path d="M8.2 8.4A6.2 6.2 0 0 1 18.2 12" {...stroke} />
    </>
  ),
  link: (
    <path
      d="M9.2 14.8 7.6 16.4a3.2 3.2 0 1 1-4.5-4.5l3.2-3.2a3.2 3.2 0 0 1 4.5 0M14.8 9.2l1.6-1.6a3.2 3.2 0 1 1 4.5 4.5l-3.2 3.2a3.2 3.2 0 0 1-4.5 0M9.8 14.2l4.4-4.4"
      {...stroke}
    />
  ),
  "cable.connector": (
    <>
      <path d="M8 4.6h8M10 4.6v3.2M14 4.6v3.2" {...stroke} />
      <rect x="7.2" y="7.6" width="9.6" height="5.2" rx="1.4" {...stroke} />
      <path d="M12 12.8v3.2M9.4 16h5.2a2 2 0 0 1 2 2v1.4" {...stroke} />
    </>
  ),
  "cable.connector.fill": (
    <>
      <rect x="9.15" y="3.5" width="1.7" height="4.2" rx="0.45" fill="currentColor" />
      <rect x="13.15" y="3.5" width="1.7" height="4.2" rx="0.45" fill="currentColor" />
      <rect x="7.2" y="7.2" width="9.6" height="5.6" rx="1.5" fill="currentColor" />
      <path
        d="M12 12.6v3.2M9.4 15.8h5.2a2 2 0 0 1 2 2v1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  desktopcomputer: (
    <>
      <rect x="2.8" y="3.6" width="18.4" height="12.2" rx="2" {...stroke} />
      <path d="M9 20.4h6M12 15.8v4.6" {...stroke} />
    </>
  ),
  "server.rack": (
    <>
      <rect x="3.2" y="3.2" width="17.6" height="6.2" rx="1.6" {...stroke} />
      <rect x="3.2" y="14.6" width="17.6" height="6.2" rx="1.6" {...stroke} />
      <circle cx="7" cy="6.3" r="0.9" fill="currentColor" />
      <circle cx="7" cy="17.7" r="0.9" fill="currentColor" />
      <path d="M10.2 6.3h6.4M10.2 17.7h6.4" {...stroke} />
    </>
  ),
  "desktopcomputer.fill": (
    <>
      <rect x="2.8" y="3.6" width="18.4" height="12.2" rx="2" fill="currentColor" />
      <path d="M9 20.4h6M12 15.8v4.6" {...stroke} />
    </>
  ),
  "list.bullet": (
    <>
      <path d="M9 7h11M9 12h11M9 17h11" {...stroke} />
      <circle cx="5.2" cy="7" r="1.05" fill="currentColor" />
      <circle cx="5.2" cy="12" r="1.05" fill="currentColor" />
      <circle cx="5.2" cy="17" r="1.05" fill="currentColor" />
    </>
  ),
  "list.tree": (
    <>
      <path d="M5 5.6v8.8" {...stroke} />
      <path d="M5 10h4.4M5 14.4h4.4" {...stroke} />
      <path d="M11.6 6.4h7.8M11.6 10h7.8M11.6 14.4h7.8M11.6 18.8h7.8" {...stroke} />
      <path d="M5 5.6h4.4" {...stroke} />
    </>
  ),
  "rectangle.split.2x1": (
    <>
      <rect x="3.4" y="5.2" width="17.2" height="13.6" rx="2" {...stroke} />
      <path d="M12 5.2v13.6" {...stroke} />
    </>
  ),
  "sidebar.left": (
    <>
      <rect x="3.4" y="4.4" width="17.2" height="15.2" rx="2" {...stroke} />
      <path d="M9.2 4.4v15.2" {...stroke} />
    </>
  ),
  "sidebar.right": (
    <>
      <rect x="3.4" y="4.4" width="17.2" height="15.2" rx="2" {...stroke} />
      <path d="M14.8 4.4v15.2" {...stroke} />
    </>
  ),
  "square.grid.2x2": (
    <>
      <rect x="3.3" y="3.3" width="6.5" height="6.5" rx="1.5" {...stroke} />
      <rect x="14.2" y="3.3" width="6.5" height="6.5" rx="1.5" {...stroke} />
      <rect x="3.3" y="14.2" width="6.5" height="6.5" rx="1.5" {...stroke} />
      <rect x="14.2" y="14.2" width="6.5" height="6.5" rx="1.5" {...stroke} />
    </>
  ),
  "square.grid.2x2.fill": (
    <>
      <rect x="3.3" y="3.3" width="6.5" height="6.5" rx="1.5" fill="currentColor" />
      <rect x="14.2" y="3.3" width="6.5" height="6.5" rx="1.5" fill="currentColor" />
      <rect x="3.3" y="14.2" width="6.5" height="6.5" rx="1.5" fill="currentColor" />
      <rect x="14.2" y="14.2" width="6.5" height="6.5" rx="1.5" fill="currentColor" />
    </>
  ),
  "chevron.left": <path d="M14.5 5.5 8.5 12l6 6.5" {...stroke} />,
  "chevron.right": <path d="M9.5 5.5 15.5 12l-6 6.5" {...stroke} />,
  "chevron.forward": <path d="M10 6l6 6-6 6" {...stroke} />,
  "chevron.up": <path d="M5.5 14.5 12 8.5l6.5 6" {...stroke} />,
  "chevron.down": <path d="M5.5 9.5 12 15.5l6.5-6" {...stroke} />,
  magnifyingglass: (
    <>
      <circle cx="11" cy="11" r="6.2" {...stroke} />
      <path d="m15.8 15.8 4.2 4.2" {...stroke} />
    </>
  ),
  "magnifyingglass.fill": (
    <>
      <path fill="currentColor" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" d="M15.1 15.1 20.2 20.2" />
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M10.4 3.5a6.9 6.9 0 1 0 .01 0Zm0 2.55a4.35 4.35 0 1 1-.01 0Z"
      />
    </>
  ),
  tag: <path d="M4 4.8h6.4L20 14.4l-5.6 5.6L4.8 10.4V4.8Z M7.4 8.2h.01" {...stroke} />,
  "tag.fill": <path d="M4 4.8h6.4L20 14.4l-5.6 5.6L4.8 10.4V4.8Z" fill="currentColor" />,
  plus: <path d="M12 5v14M5 12h14" {...thick} />,
  minus: <path d="M5 12h14" {...thick} />,
  wrench: (
    <path
      d="M14.6 4.4a3.4 3.4 0 0 0-4.1 4.4L5 14.3a1.9 1.9 0 0 0 2.7 2.7l5.5-5.5a3.4 3.4 0 0 0 4.4-4.1l-2.2 2.2-1.6-.4-.4-1.6 1.2-3.2Z"
      {...stroke}
    />
  ),
  "wrench.fill": (
    <path
      d="M15.2 3.6a4.2 4.2 0 0 0-5.2 5.1L4.2 14.5a2.2 2.2 0 1 0 3.1 3.1l5.8-5.8a4.2 4.2 0 0 0 5.1-5.2l-2.6 2.6-2.1-2.1 2.6-2.6Z"
      fill="currentColor"
    />
  ),
  ellipsis: (
    <>
      <circle cx="6" cy="12" r="1.7" fill="currentColor" />
      <circle cx="12" cy="12" r="1.7" fill="currentColor" />
      <circle cx="18" cy="12" r="1.7" fill="currentColor" />
    </>
  ),
  "square.and.arrow.down": (
    <>
      <path d="M12 3.4v10.2M8 10.2 12 14.2l4-4" {...thick} />
      <path
        d="M5.2 14.2v3.6A2 2 0 0 0 7.2 19.8h9.6a2 2 0 0 0 2-2v-3.6"
        {...thick}
      />
    </>
  ),
  "square.and.arrow.up": (
    <>
      <path d="M12 14.2V4M8 8l4-4 4 4" {...thick} />
      <path
        d="M5.2 14.2v3.6A2 2 0 0 0 7.2 19.8h9.6a2 2 0 0 0 2-2v-3.6"
        {...thick}
      />
    </>
  ),
  "doc.badge.plus": (
    <>
      <path d="M7.4 3.6h5.2L18.6 9.6V14" {...thick} />
      <path d="M12.6 3.6V9.4H18.6" {...thick} />
      <path d="M7.4 3.6A1.6 1.6 0 0 0 5.8 5.2V19a1.6 1.6 0 0 0 1.6 1.6H12" {...thick} />
      <path d="M16.6 15.2v6.2M13.5 18.3h6.2" {...thick} />
    </>
  ),
  eject: (
    <>
      <path d="M12 4.6 5.4 13.8h13.2Z" fill="currentColor" />
      <rect x="5.2" y="16.4" width="13.6" height="2.6" rx="0.8" fill="currentColor" />
    </>
  ),
  "eject.fill": (
    <>
      <path d="M12 4.6 5.4 13.8h13.2Z" fill="currentColor" />
      <rect x="5.2" y="16.4" width="13.6" height="2.6" rx="0.8" fill="currentColor" />
    </>
  ),
  play: <path d="M8.5 6.5v11l9-5.5Z" {...stroke} />,
  "play.fill": <path d="M8.5 6.5v11l9-5.5Z" fill="currentColor" />,
  pause: (
    <>
      <rect x="6.5" y="5.5" width="3.4" height="13" rx="0.8" {...stroke} />
      <rect x="14.1" y="5.5" width="3.4" height="13" rx="0.8" {...stroke} />
    </>
  ),
  "pause.fill": (
    <>
      <rect x="6.5" y="5.5" width="3.4" height="13" rx="0.8" fill="currentColor" />
      <rect x="14.1" y="5.5" width="3.4" height="13" rx="0.8" fill="currentColor" />
    </>
  ),
  "arrow.up.left.and.arrow.down.right": (
    <>
      <path d="M8.2 4.6H4.6V8.2" {...stroke} />
      <path d="M4.6 4.6 10 10" {...stroke} />
      <path d="M15.8 19.4h3.6V15.8" {...stroke} />
      <path d="M19.4 19.4 14 14" {...stroke} />
    </>
  ),
  "arrow.down.right.and.arrow.up.left": (
    <>
      <path d="M9.6 4.6V8.2H6" {...stroke} />
      <path d="M4.6 4.6 10 10" {...stroke} />
      <path d="M14.4 19.4V15.8H18" {...stroke} />
      <path d="M19.4 19.4 14 14" {...stroke} />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="3.4" width="6" height="10.2" rx="3" {...stroke} />
      <path d="M6.4 11.2a5.6 5.6 0 0 0 11.2 0M12 16.8v3.2" {...stroke} />
    </>
  ),
  "mic.fill": (
    <>
      <rect x="9" y="3.4" width="6" height="10.2" rx="3" fill="currentColor" />
      <path d="M6.4 11.2a5.6 5.6 0 0 0 11.2 0M12 16.8v3.2" {...stroke} />
    </>
  ),
  speaker: (
    <>
      <path d="M4.8 9.2h3.2L12.4 6v12L8 14.8H4.8Z" fill="currentColor" />
      <path d="M15.2 9.2a4.2 4.2 0 0 1 0 5.6" {...stroke} />
    </>
  ),
  "speaker.slash": (
    <>
      <path d="M4.8 9.2h3.2L12.4 6v12L8 14.8H4.8Z" fill="currentColor" />
      <path d="M16 8.2 20.4 15.8" {...thick} />
    </>
  ),
  trash: (
    <>
      <path d="M4.8 7.2h14.4" {...thick} />
      <path d="M9 7.2V5.2h6v2" {...thick} />
      <path d="M8 7.4 8.8 19.2h6.4L16 7.4" {...thick} />
    </>
  ),
  "trash.fill": (
    <>
      <path d="M8.8 4.2h6.4c.5 0 .9.4.9.9v1.1H7.9V5.1c0-.5.4-.9.9-.9Z" fill="currentColor" />
      <path d="M4.6 7h14.8v1.6H4.6Z" fill="currentColor" />
      <path d="M7.1 8.8h9.8l-.75 10.3a1.5 1.5 0 0 1-1.5 1.4H9.35a1.5 1.5 0 0 1-1.5-1.4L7.1 8.8Z" fill="currentColor" />
    </>
  ),
  "git.pull": <path d="M12 5v14M6.5 13.5 12 19l5.5-5.5" {...stroke} />,
  "git.push": <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" {...stroke} />,
  "git.discard": <path d="M8.5 6.5 4.5 10.5l4 4M5 10.5h9.5a5 5 0 0 1 0 10H12" {...stroke} transform="translate(0 -2)" />,
  "arrow.down.to.line": <path d="M12 4v11M7.5 11.5 12 16l4.5-4.5M6 20h12" {...stroke} />,
  checkmark: <path d="M5.5 12.5 10 17l8.5-9.5" {...stroke} />,
  "checkmark.thick": <path d="M5.2 12.4 10 17.3 18.8 7.8" {...thick} />,
  "checkmark.circle.fill": (
    <>
      <circle cx="12" cy="12" r="12" fill="currentColor" />
      <path
        d="M7.6 12.2 10.5 15.1 16.4 8.8"
        fill="none"
        stroke="#fff"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  "exclamationmark.triangle": (
    <>
      <path
        d="M12 4.2 20.35 19.1a.95.95 0 0 1-.82 1.4H4.47a.95.95 0 0 1-.82-1.4L12 4.2Z"
        {...stroke}
        strokeWidth="1.7"
      />
      <path d="M12 10.1v4.2" {...stroke} strokeWidth="1.7" />
      <circle cx="12" cy="16.85" r="0.7" fill="currentColor" />
    </>
  ),
  "exclamationmark.triangle.thick": (
    <>
      <path
        d="M12 4.2 20.35 19.1a.95.95 0 0 1-.82 1.4H4.47a.95.95 0 0 1-.82-1.4L12 4.2Z"
        {...thick}
      />
      <path d="M12 10v4.3" {...thick} />
      <circle cx="12" cy="16.9" r="0.85" fill="currentColor" />
    </>
  ),
  "exclamationmark.triangle.fill": (
    <>
      <path
        d="M12 4.1 20.5 19.15A.95.95 0 0 1 19.67 20.6H4.33A.95.95 0 0 1 3.5 19.15L12 4.1Z"
        fill="currentColor"
      />
      <path
        d="M12 10v4.15"
        fill="none"
        stroke="var(--color-canvas)"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <circle cx="12" cy="16.9" r="0.72" fill="var(--color-canvas)" />
    </>
  ),
  "arrow.2.circlepath": (
    <>
      <path d="M16.4 7.1A6.5 6.5 0 0 0 6.2 9.4" {...stroke} />
      <path d="M6.2 5.6v3.8H10" {...stroke} />
      <path d="M7.6 16.9A6.5 6.5 0 0 0 17.8 14.6" {...stroke} />
      <path d="M17.8 18.4v-3.8H14" {...stroke} />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.1" {...stroke} />
      <path d="M12 7.6v4.7l3.3 2" {...stroke} />
    </>
  ),
  circle: <circle cx="12" cy="12" r="7.2" {...stroke} />,
  "info.circle": (
    <>
      <circle cx="12" cy="12" r="8.1" {...stroke} />
      <path d="M12 11.1v5" {...stroke} />
      <circle cx="12" cy="7.7" r="0.85" fill="currentColor" />
    </>
  ),
  camera: (
    <>
      <path d="M9.1 6.2 8.2 8H5.4A1.8 1.8 0 0 0 3.6 9.8v8.2A1.8 1.8 0 0 0 5.4 19.8h13.2a1.8 1.8 0 0 0 1.8-1.8V9.8A1.8 1.8 0 0 0 18.6 8h-2.8l-.9-1.8Z" {...stroke} />
      <circle cx="12" cy="13.2" r="3.1" {...stroke} />
    </>
  ),
  power: (
    <>
      <path d="M12 3.4v6.2" {...stroke} />
      <path d="M7.1 6.6a6.6 6.6 0 1 0 9.8 0" {...stroke} />
    </>
  ),
  "clock.fill": (
    <>
      <circle cx="12" cy="12" r="8.1" fill="currentColor" />
      <path
        d="M12 7.6v4.7l3.3 2"
        fill="none"
        stroke="var(--color-canvas)"
        strokeWidth="2.15"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  xmark: <path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5" {...stroke} />,
  "text.lines": (
    <>
      <path d="M4.6 7.2h14.8M4.6 12h14.8M4.6 16.8h8.4" {...stroke} />
    </>
  ),
  "arrow.up.forward": (
    <>
      <path d="M10 5.5H7.4A2 2 0 0 0 5.4 7.5v9.2A2 2 0 0 0 7.4 18.7h9.2a2 2 0 0 0 2-2V14" {...stroke} />
      <path d="M13.2 5.4h5.4V10.8M18.6 5.4 11 13" {...stroke} />
    </>
  ),
  "arrow.turn.down.right": (
    <>
      <path d="M6.4 5.6v6.4c0 1.6 1.3 2.9 2.9 2.9h8.4" {...stroke} />
      <path d="M14.6 11.8 20.2 14.9 14.6 18" {...stroke} />
    </>
  ),
  copy: (
    <>
      <rect x="8.4" y="4.6" width="10.2" height="12.4" rx="1.6" {...stroke} />
      <path d="M5.6 8.2H4.8A1.6 1.6 0 0 0 3.2 9.8v9.6A1.6 1.6 0 0 0 4.8 21h8.8a1.6 1.6 0 0 0 1.6-1.6v-1" {...stroke} />
    </>
  ),
  "doc.on.doc": (
    <>
      <rect x="8.4" y="6.6" width="10.2" height="12.8" rx="1.6" {...stroke} />
      <path d="M5.4 16.2V6.8A1.8 1.8 0 0 1 7.2 5h7.2" {...stroke} />
    </>
  ),
  "pane.terminal": (
    <>
      <rect x="3.5" y="4.75" width="17" height="14.5" rx="2.6" {...stroke} />
      <path d="m7.4 9.6 2.6 2.4-2.6 2.4M12.4 14.6h4" {...stroke} />
    </>
  ),
  "pane.files": (
    <path
      d="M3.6 7.4a1.9 1.9 0 0 1 1.9-1.9h3.3c.5 0 1 .2 1.3.6l1.1 1.3h7.3a1.9 1.9 0 0 1 1.9 1.9v7.9a1.9 1.9 0 0 1-1.9 1.9H5.5a1.9 1.9 0 0 1-1.9-1.9Z"
      {...stroke}
    />
  ),
  "pane.git": (
    <>
      <circle cx="7" cy="5.8" r="1.9" {...stroke} />
      <circle cx="7" cy="18.2" r="1.9" {...stroke} />
      <circle cx="17" cy="7.8" r="1.9" {...stroke} />
      <path d="M7 7.7v8.6M17 9.7c0 3.6-2.2 4.9-5.4 5.3-2 .3-3.6.8-4.6 1.4" {...stroke} />
    </>
  ),
  "pane.context": (
    <>
      <path d="M12 3.9a8.1 8.1 0 1 0 8.1 8.1" {...stroke} />
      <path d="M14.6 3.9a6.6 6.6 0 0 1 5.5 5.5h-5.5Z" {...stroke} />
    </>
  ),
  "chart.xyaxis.line": (
    <>
      <path d="M4.4 4.4v15.2H19.6" {...stroke} />
      <path d="m6.6 14.4 3.2-3.6 2.8 2.2 5.2-6.4" {...stroke} />
    </>
  ),
  photo: (
    <>
      <rect x="3.4" y="5.4" width="17.2" height="13.2" rx="2" {...stroke} />
      <circle cx="8.4" cy="10" r="1.5" {...stroke} />
      <path d="m3.8 16.4 4.6-4.2 3.2 2.8 3.6-4.1 5.2 5.5" {...stroke} />
    </>
  ),
  "chevron.left.forwardslash.chevron.right": (
    <>
      <path d="M9.2 7.4 5.2 12l4 4.6M14.8 7.4 18.8 12l-4 4.6M13.4 5.4l-2.8 13.2" {...stroke} />
    </>
  ),
  "eye.fill": (
    <path
      fill="currentColor"
      fillRule="evenodd"
      d="M2.2 12C4.2 8.1 7.6 5.8 12 5.8s7.8 2.3 9.8 6.2c-2 3.9-5.4 6.2-9.8 6.2s-7.8-2.3-9.8-6.2Zm6.4 0a3.4 3.4 0 1 0 6.8 0 3.4 3.4 0 0 0-6.8 0Z"
    />
  ),
  film: (
    <>
      <rect x="3.6" y="4.6" width="16.8" height="14.8" rx="1.8" {...stroke} />
      <path d="M8.6 4.6v14.8M15.4 4.6v14.8M3.6 8.4h5M3.6 12h5M3.6 15.6h5M15.4 8.4h5M15.4 12h5M15.4 15.6h5" {...stroke} />
    </>
  ),
  music: (
    <>
      <path d="M9.2 18.6a2.4 2.4 0 1 1-2.4-2.4" {...stroke} />
      <path d="M9.2 16.2V6.4l9.2-1.8v9.8" {...stroke} />
      <path d="M18.4 16.8a2.4 2.4 0 1 1-2.4-2.4" {...stroke} />
    </>
  ),
  archivebox: (
    <>
      <path d="M4.2 7.2h15.6l-1.1 11.2a1.8 1.8 0 0 1-1.8 1.6H7.1a1.8 1.8 0 0 1-1.8-1.6L4.2 7.2Z" {...stroke} />
      <path d="M3.6 4.4h16.8v2.8H3.6Z" {...stroke} />
      <path d="M9.4 11.6h5.2" {...stroke} />
    </>
  ),
  key: (
    <>
      <circle cx="8.2" cy="12" r="3.2" {...stroke} />
      <path d="M11.2 12H20.2M16.4 12v2.2M18.6 12v1.6" {...stroke} />
    </>
  ),
  lock: (
    <>
      <rect x="5.6" y="10.6" width="12.8" height="9.2" rx="1.8" {...stroke} />
      <path d="M8.2 10.6V8a3.8 3.8 0 0 1 7.6 0v2.6" {...stroke} />
    </>
  ),
  "lock.fill": (
    <>
      <rect x="5.6" y="10.6" width="12.8" height="9.2" rx="1.8" fill="currentColor" />
      <path d="M8.2 10.6V8a3.8 3.8 0 0 1 7.6 0v2.6" {...stroke} />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8.1" {...stroke} />
      <path d="M3.9 12h16.2M12 3.9c2.2 2.3 3.3 5.1 3.3 8.1s-1.1 5.8-3.3 8.1c-2.2-2.3-3.3-5.1-3.3-8.1s1.1-5.8 3.3-8.1Z" {...stroke} />
    </>
  ),
  sparkles: (
    <>
      <path
        d="M12 3.4 13.55 8.2 18.4 9.8 13.55 11.4 12 16.2 10.45 11.4 5.6 9.8 10.45 8.2Z"
        fill="currentColor"
      />
      <path d="M18.2 14.2v3.6M16.4 16h3.6" {...stroke} strokeWidth="1.7" />
      <path d="M6.2 15.4v2.4M5 16.6h2.4" {...stroke} strokeWidth="1.6" />
    </>
  ),
  "sparkles.fill": (
    <>
      <path d="M12 3.2 13.7 8.05 18.6 9.8 13.7 11.55 12 16.4 10.3 11.55 5.4 9.8 10.3 8.05Z" fill="currentColor" />
      <path d="m18.2 13.5.6 1.55 1.55.6-1.55.6-.6 1.55-.6-1.55-1.55-.6 1.55-.6Z" fill="currentColor" />
      <path d="m6.15 14.7.45 1.15 1.15.45-1.15.45-.45 1.15-.45-1.15-1.15-.45 1.15-.45Z" fill="currentColor" />
    </>
  ),
  person: (
    <>
      <circle cx="12" cy="8.2" r="2.6" {...stroke} />
      <path d="M6.2 18.4c.5-3.1 2.7-4.8 5.8-4.8s5.3 1.7 5.8 4.8" {...stroke} />
    </>
  ),
  "person.fill": (
    <>
      <circle cx="12" cy="8.2" r="2.7" fill="currentColor" />
      <path d="M6.1 18.6c.5-3.2 2.8-5 5.9-5s5.4 1.8 5.9 5" fill="currentColor" />
    </>
  ),
  "person.circle": (
    <>
      <circle cx="12" cy="12" r="8.2" {...stroke} />
      <circle cx="12" cy="10" r="1.85" {...stroke} />
      <path d="M8.1 16.4c.45-1.9 1.9-2.9 3.9-2.9s3.45 1 3.9 2.9" {...stroke} />
    </>
  ),
  "person.2": (
    <>
      <circle cx="9" cy="8.4" r="2.4" {...stroke} />
      <path d="M4.4 17.4c.4-2.6 2.2-4 4.6-4s4.2 1.4 4.6 4" {...stroke} />
      <circle cx="16.2" cy="8.8" r="2.1" {...stroke} />
      <path d="M15.2 13.6c2 .3 3.5 1.6 3.9 3.8" {...stroke} />
    </>
  ),
  "arrow.up": <path d="M12 19V6.2M7.2 10.6 12 5.8l4.8 4.8" {...thick} />,
  stop: <rect x="6.4" y="6.4" width="11.2" height="11.2" rx="2.2" {...stroke} />,
  "stop.fill": <rect x="6.4" y="6.4" width="11.2" height="11.2" rx="2.2" fill="currentColor" />,
  "arrow.up.circle.fill": (
    <>
      <circle cx="12" cy="12" r="8.4" fill="currentColor" />
      <path d="M12 16.2V8.4M8.6 11.4 12 8l3.4 3.4" stroke="#fff" strokeWidth={2.15} strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </>
  ),
  leaf: (
    <path
      d="M12 20.2c0-8.2 2.2-12.6 7.6-15.2-1.2 8.8-4.4 13-7.6 15.2Zm0 0C12 12 9.8 7.6 4.4 5c1.2 8.8 4.4 13 7.6 15.2Z"
      {...stroke}
    />
  ),
  bolt: (
    <path d="M13.2 3.4 5.6 13.2h5.2l-1 7.4 7.6-10.2h-5.2l1-7Z" fill="currentColor" />
  ),
  "gauge.medium": (
    <>
      <path d="M5.2 16.8a7.2 7.2 0 1 1 13.6 0" {...stroke} />
      <path d="M12 16.6 15.4 11" {...stroke} />
      <circle cx="12" cy="16.6" r="1.15" fill="currentColor" />
    </>
  ),
  speedometer: (
    <>
      <path d="M4.6 17a8 8 0 1 1 14.8 0" {...stroke} />
      <path d="M12 16.8 17.2 9.4" {...stroke} />
      <circle cx="12" cy="16.8" r="1.2" fill="currentColor" />
    </>
  ),
  brain: (
    <>
      <path
        d="M9.2 5.6a2.4 2.4 0 0 1 2.8 0 2.4 2.4 0 0 1 3.4 2.2c1.3.3 2.2 1.5 2.2 2.9 0 .7-.3 1.4-.7 1.9.4.5.7 1.2.7 1.9 0 1.5-1.1 2.7-2.6 2.9v.8a1.4 1.4 0 0 1-1.4 1.4h-5.2A1.4 1.4 0 0 1 7 17.2v-.8A3 3 0 0 1 4.6 13.6c0-.7.3-1.4.7-1.9A2.9 2.9 0 0 1 4.6 10c0-1.4.9-2.6 2.2-2.9A2.4 2.4 0 0 1 9.2 5.6Z"
        {...stroke}
      />
      <path d="M12 8.2v9" {...stroke} />
    </>
  ),
  "brain.fill": (
    <path
      fill="currentColor"
      d="M8.7 5.2c-2.1.2-3.7 2-3.7 4.1 0 .5.1 1 .3 1.4A3.1 3.1 0 0 0 3.6 13.4c0 1.5 1 2.7 2.4 3 .3 1.5 1.6 2.6 3.2 2.6h1.6V5.4c-.7 0-1.4-.1-2.1-.2Zm6.6 0c-.7.1-1.4.2-2.1.2v13.6h1.6c1.6 0 2.9-1.1 3.2-2.6a3.1 3.1 0 0 0 2.4-3c0-1.4-.9-2.6-2.2-3 .2-.4.3-.9.3-1.4 0-2.1-1.6-3.9-3.2-4.1Z"
    />
  ),
  "chart.bars": (
    <>
      <rect x="3.6" y="13.2" width="4.2" height="6.6" rx="1.15" fill="currentColor" />
      <rect x="9.9" y="8.2" width="4.2" height="11.6" rx="1.15" fill="currentColor" />
      <rect x="16.2" y="4.2" width="4.2" height="15.6" rx="1.15" fill="currentColor" />
    </>
  ),
  "cap.vision": (
    <>
      <path d="M3.2 12s3.3-5.6 8.8-5.6 8.8 5.6 8.8 5.6-3.3 5.6-8.8 5.6S3.2 12 3.2 12Z" {...stroke} />
      <circle cx="12" cy="12" r="2.3" {...stroke} />
    </>
  ),
  "cap.pdf": (
    <>
      <path d="M7 3.6h6.2L18.2 8.6V19a1.4 1.4 0 0 1-1.4 1.4H7A1.4 1.4 0 0 1 5.6 19V5A1.4 1.4 0 0 1 7 3.6Z" {...stroke} />
      <path d="M13 3.8V8.4h4.8" {...stroke} />
    </>
  ),
  "cap.think": (
    <>
      <path d="M12 3.4v2.2M12 18.4v2.2M4.8 12H7M17 12h2.2M6.4 6.4l1.6 1.6M16 16l1.6 1.6M17.6 6.4 16 8M8 16l-1.6 1.6" {...stroke} />
      <circle cx="12" cy="12" r="3.1" {...stroke} />
    </>
  ),
  "cap.effort": (
    <path d="M13.2 2.8 5.6 13.2h5.2L10.2 21.2 18.4 10.2h-5.2L13.2 2.8Z" {...stroke} />
  ),
  "bubble.left": (
    <path
      d="M5.2 6.2h13.6A2.2 2.2 0 0 1 21 8.4v6.4a2.2 2.2 0 0 1-2.2 2.2H11l-3.8 3v-3H5.2A2.2 2.2 0 0 1 3 14.8V8.4A2.2 2.2 0 0 1 5.2 6.2Z"
      {...stroke}
    />
  ),
  messages: (
    <>
      <path
        d="M10.4 3.8h7.4a1.8 1.8 0 0 1 1.8 1.8v4.2a1.8 1.8 0 0 1-1.8 1.8h-4.6"
        {...stroke}
      />
      <path
        d="M3.8 9.2h8.6a1.8 1.8 0 0 1 1.8 1.8v4.2a1.8 1.8 0 0 1-1.8 1.8H7.2L4.2 19.8v-2.8H5.6a1.8 1.8 0 0 1-1.8-1.8v-4.2a1.8 1.8 0 0 1 1.8-1.8Z"
        {...stroke}
      />
    </>
  ),
  "bubble.left.fill": (
    <path
      d="M5.2 6.2h13.6A2.2 2.2 0 0 1 21 8.4v6.4a2.2 2.2 0 0 1-2.2 2.2H11l-3.8 3v-3H5.2A2.2 2.2 0 0 1 3 14.8V8.4A2.2 2.2 0 0 1 5.2 6.2Z"
      fill="currentColor"
    />
  ),
  "bubble.round": (
    <path
      d="M10.12 16.58Q7.4 19.3 4.9 19.5Q6.6 16.8 6.48 14.03A6.5 6.5 0 1 1 10.12 16.58Z"
      fill="currentColor"
    />
  ),
  "bubble.dots": (
    <>
      <path
        d="M6.2 6.1h10.2A2.1 2.1 0 0 1 18.5 8.2v4.7a2.1 2.1 0 0 1-2.1 2.1H10l-2.5 2.5v-2.5H6.2A2.1 2.1 0 0 1 4.1 12.9V8.2A2.1 2.1 0 0 1 6.2 6.1Z"
        {...stroke}
      />
      <path d="M8.2 10.55h.01M11.3 10.55h.01M14.4 10.55h.01" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" />
    </>
  ),
  "arrow.triangle.pull": (
    <>
      <circle cx="7.2" cy="6.4" r="2.1" {...stroke} />
      <circle cx="7.2" cy="17.6" r="2.1" {...stroke} />
      <circle cx="16.8" cy="12" r="2.1" {...stroke} />
      <path d="M7.2 8.5v7M9.3 16.4c2.6-.2 4.6-1.6 5.4-3.2" {...stroke} />
    </>
  ),
  "arrow.triangle.branch": (
    <>
      <circle cx="7.2" cy="6.4" r="2.1" {...stroke} />
      <circle cx="7.2" cy="17.6" r="2.1" {...stroke} />
      <circle cx="16.8" cy="12" r="2.1" {...stroke} />
      <path d="M7.2 8.5v6.6M9.2 7.6c3.2.4 5.4 2 5.6 4.4" {...stroke} />
    </>
  ),
  "arrow.triangle.branch.fill": (
    <>
      <path d="M7.2 8.7v6.2" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" />
      <path d="M9.15 7.55c2.65.4 4.65 1.8 5.05 3.9" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" fill="none" />
      <circle cx="7.2" cy="6.15" r="2.45" fill="currentColor" />
      <circle cx="7.2" cy="17.85" r="2.45" fill="currentColor" />
      <circle cx="16.9" cy="12" r="2.45" fill="currentColor" />
    </>
  ),
  terminal: (
    <>
      <rect x="3.4" y="4.4" width="17.2" height="15.2" rx="2.2" {...stroke} />
      <path d="M7.2 9.2 10.2 12 7.2 14.8M12.4 15.2h4.4" {...stroke} />
    </>
  ),
  "terminal.fill": (
    <path
      fill="currentColor"
      fillRule="evenodd"
      d="M5.6 4.4h12.8a2.2 2.2 0 0 1 2.2 2.2v10.8a2.2 2.2 0 0 1-2.2 2.2H5.6a2.2 2.2 0 0 1-2.2-2.2V6.6a2.2 2.2 0 0 1 2.2-2.2zM6.5 8.9l4.05 3.1L6.5 15.1l1.25 1.05 5.15-4.15L7.75 7.85 6.5 8.9zM12.2 14.35h4.7v1.6h-4.7v-1.6z"
    />
  ),
  pencil: (
    <path
      d="M14.6 5.2 18.8 9.4 9.2 19H5v-4.2ZM13 6.8l4.2 4.2"
      {...stroke}
    />
  ),
  eye: (
    <>
      <path d="M3.4 12s3.2-6.2 8.6-6.2S20.6 12 20.6 12s-3.2 6.2-8.6 6.2S3.4 12 3.4 12Z" {...stroke} />
      <circle cx="12" cy="12" r="2.4" {...stroke} />
    </>
  ),
  "doc.text.magnifyingglass": (
    <>
      <path d="M6.2 3.6h5.1L16.6 9v2.2" {...stroke} />
      <path d="M11.2 3.6V8.8h5.4" {...stroke} />
      <path d="M6.2 3.6A1.5 1.5 0 0 0 4.7 5.1v13.8A1.5 1.5 0 0 0 6.2 20.4H11" {...stroke} />
      <circle cx="15.7" cy="15.6" r="3.15" {...stroke} />
      <path d="m18 17.9 2.3 2.3" {...stroke} />
    </>
  ),
  "eye.slash": (
    <>
      <path d="M3.4 12s3.2-6.2 8.6-6.2c1.6 0 3 .4 4.2 1" {...stroke} />
      <path d="M20.6 12s-1.2 2.3-3.2 4" {...stroke} />
      <path d="M9.6 9.8A2.4 2.4 0 0 0 12 14.4" {...stroke} />
      <path d="M4.2 4.2 19.8 19.8" {...stroke} />
    </>
  ),
  "logo.grok": (
    <path
      fill="currentColor"
      fillRule="evenodd"
      d="M9.27 15.29 17.248 9.393c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 0 0-1.829-1A8.975 8.975 0 0 0 5.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"
    />
  ),
  "logo.minimax": null,
  "logo.minimax.mark": (
    <path fill="currentColor" d="M4.2 19.2V5.4L12 12.2l7.8-6.8v13.8h-3.1V10.6L12 14.8 7.3 10.6v8.6H4.2Z" />
  ),
  "logo.minimax.wave": (
    <>
      <rect x="3.6" y="11" width="2.6" height="5.2" rx="0.7" fill="currentColor" />
      <rect x="8.2" y="7.4" width="2.6" height="9.2" rx="0.7" fill="currentColor" />
      <rect x="12.8" y="4.2" width="2.6" height="13.6" rx="0.7" fill="currentColor" />
      <rect x="17.4" y="8.6" width="2.6" height="7.2" rx="0.7" fill="currentColor" />
    </>
  ),
  "square.stack": (
    <>
      <path d="M8.2 7.2 12 5.2l7.2 3.6L12 12.4 4.8 8.8Z" {...stroke} />
      <path d="M4.8 12 12 15.6 19.2 12" {...stroke} />
      <path d="M4.8 15.2 12 18.8l7.2-3.6" {...stroke} />
    </>
  ),
  "logo.claude": (
    <path
      fill="currentColor"
      d="m4.714 15.956 4.718-2.648.079-.23-.079-.128h-.231l-.789-.048-2.696-.073-2.337-.097-2.265-.122-.571-.121-.534-.704.055-.352.48-.322.686.061 1.518.103 2.277.158 1.651.097 2.447.255h.389l.054-.158-.134-.097-.103-.097-2.356-1.595-2.55-1.688-1.336-.971-.722-.492-.365-.461-.157-1.008.655-.722.88.06.225.061.893.686 1.906 1.476 2.489 1.833.364.304.146-.103.018-.073-.164-.273-1.354-2.447-1.445-2.489-.644-1.032-.17-.62c-.06-.254-.103-.467-.103-.728L6.287.134 6.7 0l.996.134.419.364.619 1.415 1.002 2.228 1.554 3.03.455.898.243.832.091.255h.158v-.146l.127-1.706.237-2.095.231-2.696.079-.759.376-.91.747-.492.583.279.48.686-.067.443-.285 1.852-.559 2.902-.364 1.943h.212l.243-.243.984-1.305 1.651-2.064.729-.82.85-.904.546-.432h1.032l.759 1.13-.34 1.165-1.062 1.348-.881 1.142-1.263 1.7-.789 1.36.073.109.188-.018 2.853-.607 1.542-.28 1.84-.315.832.388.091.395-.328.808-1.967.485-2.307.462-3.437.813-.042.031.048.061 1.548.146.662.036h1.621l3.018.225.789.522.473.637-.078.486-1.214.62-1.64-.39-3.825-.91-1.311-.328h-.182v.109l1.093 1.069 2.003 1.809 2.508 2.332.127.576-.322.456-.34-.048-2.204-1.658-.85-.747-1.925-1.621h-.127v.17l.443.65 2.344 3.521.121 1.081-.17.352-.607.213-.668-.122-1.372-1.924-1.86-2.545-1.141-1.943-.14.079-.674 7.255-.316.37-.728.28-.608-.462-.321-.746.322-1.476.388-1.924.316-1.53.285-1.901.17-.631-.012-.042-.14.018-1.433 1.967-2.18 2.945-1.724 1.846-.413.164-.716-.371.067-.661.4-.59 2.387-3.035 1.439-1.882.929-1.087-.006-.158h-.055l-6.338 4.117-1.13.145-.485-.455.06-.747.231-.243 1.907-1.311Z"
    />
  ),
  "logo.openai": (
    <path
      fill="currentColor"
      d="M22.28 9.82a6 6 0 0 0-.52-4.91 6.05 6.05 0 0 0-6.51-2.9A6.06 6.06 0 0 0 4.98 4.18a6 6 0 0 0-4 2.9 6.05 6.05 0 0 0 .74 7.1 6 6 0 0 0 .52 4.9 6.05 6.05 0 0 0 6.51 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.77-4.2 6 6 0 0 0 4-2.9 6.06 6.06 0 0 0-.75-7.08Zm-9.02 12.61a4.48 4.48 0 0 1-2.88-1.04l.14-.08 4.78-2.76a.8.8 0 0 0 .39-.68v-6.74l2.02 1.17a.07.07 0 0 1 .04.05v5.58a4.5 4.5 0 0 1-4.49 4.5Zm-9.66-4.13a4.47 4.47 0 0 1-.53-3.01l.14.08 4.78 2.76a.77.77 0 0 0 .78 0l5.85-3.37v2.33a.08.08 0 0 1-.03.06l-4.78 2.79a4.5 4.5 0 0 1-6.21-1.64ZM2.34 7.9a4.49 4.49 0 0 1 2.37-1.98v5.68a.77.77 0 0 0 .39.68l5.81 3.35-2.02 1.17a.08.08 0 0 1-.07 0L4.01 14.1A4.5 4.5 0 0 1 2.34 7.87Zm16.6 3.86-5.84-3.39 2.02-1.16a.08.08 0 0 1 .07 0l4.83 2.79a4.49 4.49 0 0 1-.68 8.1v-5.67a.79.79 0 0 0-.4-.67Zm2.01-3.02-.14-.09-4.77-2.78a.78.78 0 0 0-.79 0L9.41 9.23V6.9a.07.07 0 0 1 .03-.06l4.83-2.79a4.5 4.5 0 0 1 6.68 4.66ZM8.31 12.86l-2.02-1.16a.08.08 0 0 1-.04-.06V6.07a4.5 4.5 0 0 1 7.38-3.45l-.14.08-4.78 2.76a.8.8 0 0 0-.4.68Zm1.1-2.37 2.6-1.5 2.61 1.5v3l-2.6 1.51-2.61-1.5Z"
    />
  ),
  "logo.deepseek": (
    <path
      fill="currentColor"
      d="M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45"
    />
  ),
  paintbrush: (
    <>
      <path d="M14.8 4.6a2.1 2.1 0 0 1 3 0l1.6 1.6a2.1 2.1 0 0 1 0 3L9.2 19.4 4.6 19.4 4.6 14.8Z" {...stroke} />
      <path d="m13.2 6.2 4.6 4.6" {...stroke} />
    </>
  ),
  "paintbrush.fill": (
    <path d="M14.8 4.6a2.1 2.1 0 0 1 3 0l1.6 1.6a2.1 2.1 0 0 1 0 3L9.2 19.4H4.6v-4.6Z" fill="currentColor" />
  ),
  "arrow.clockwise": (
    <>
      <path d="M19.2 12a7.2 7.2 0 1 1-2.1-5.1" {...stroke} />
      <path d="M19.4 4.2v4.6h-4.6" {...stroke} />
    </>
  ),
  "slider.horizontal.3": (
    <>
      <path d="M4.2 7.2h15.6M4.2 12h15.6M4.2 16.8h15.6" {...stroke} />
      <circle cx="9" cy="7.2" r="1.7" fill="currentColor" />
      <circle cx="15" cy="12" r="1.7" fill="currentColor" />
      <circle cx="8" cy="16.8" r="1.7" fill="currentColor" />
    </>
  ),
  gearshape: (
    <>
      <path
        d="M9.48 3.2 14.52 3.2 13.81 5.7A6.55 6.55 0 0 1 16.55 7.29L18.36 5.42 20.88 9.79 18.36 10.42A6.55 6.55 0 0 1 18.36 13.58L20.88 14.21 18.36 18.58 16.55 16.71A6.55 6.55 0 0 1 13.81 18.3L14.52 20.8 9.48 20.8 10.19 18.3A6.55 6.55 0 0 1 7.45 16.71L5.64 18.58 3.12 14.21 5.64 13.58A6.55 6.55 0 0 1 5.64 10.42L3.12 9.79 5.64 5.42 7.45 7.29A6.55 6.55 0 0 1 10.19 5.7Z"
        {...stroke}
      />
      <circle cx="12" cy="12" r="2.55" {...stroke} />
    </>
  ),
  "gearshape.fill": (
    <path
      fill="currentColor"
      fillRule="evenodd"
      d="M9.48 3.2 14.52 3.2 13.81 5.7A6.55 6.55 0 0 1 16.55 7.29L18.36 5.42 20.88 9.79 18.36 10.42A6.55 6.55 0 0 1 18.36 13.58L20.88 14.21 18.36 18.58 16.55 16.71A6.55 6.55 0 0 1 13.81 18.3L14.52 20.8 9.48 20.8 10.19 18.3A6.55 6.55 0 0 1 7.45 16.71L5.64 18.58 3.12 14.21 5.64 13.58A6.55 6.55 0 0 1 5.64 10.42L3.12 9.79 5.64 5.42 7.45 7.29A6.55 6.55 0 0 1 10.19 5.7ZM14.55 12a2.55 2.55 0 1 1-5.1 0 2.55 2.55 0 1 1 5.1 0Z"
    />
  ),
};

export type SymbolWeight = "light" | "regular" | "semibold";

const WEIGHT: Record<SymbolWeight, number> = {
  light: 1.3,
  regular: 1.55,
  semibold: 2.15,
};

export function Symbol({
  name,
  className = "size-4",
  weight = "semibold",
  colored = false,
}: {
  name: string;
  className?: string;
  weight?: SymbolWeight;
  /** MiniMax only. Show its gradient instead of the muted current color. */
  colored?: boolean;
}) {
  const node = name === "logo.minimax" ? null : (ICONS[name] ?? ICONS[name.replace(/\.fill$/, "")] ?? ICONS.doc);
  return (
    <svg
      viewBox="0 0 24 24"
      className={`block shrink-0 ${className}`}
      aria-hidden
      strokeWidth={WEIGHT[weight]}
    >
      {name === "logo.minimax" ? <MinimaxMark colored={colored} /> : node}
    </svg>
  );
}

const MINIMAX_MARK =
  "M203.475 0C217.925 0 229.638 11.5875 229.638 25.875V182.137C229.85 187.087 233.987 191.025 238.937 191C243.887 191.025 248.012 187.075 248.225 182.137V88.7374C248.3 74.6624 259.9 63.1249 273.975 63.1249C274.025 63.1249 274.2 63.1249 274.25 63.1249C288.325 63.1249 299.938 74.6749 300 88.7499V170.762C299.975 175.212 296.3 178.85 291.85 178.825H291.8C287.362 178.825 283.712 175.2 283.687 170.762V88.7499C283.662 83.5374 279.375 79.2749 274.163 79.2749H274.062C268.85 79.2749 264.563 83.5374 264.538 88.7499V182.15C264.463 196.062 252.987 207.475 239.075 207.475H238.8C224.888 207.475 213.412 196.062 213.337 182.15V25.9C213.125 20.65 208.737 16.4625 203.487 16.4875C198.237 16.45 193.85 20.6375 193.625 25.8875L193.613 224.687C193.525 238.65 181.975 250.075 168.012 250C167.962 250 167.925 250 167.875 250C153.963 250 142.487 238.587 142.412 224.675V200.5C142.412 196.05 146.063 192.437 150.563 192.437C155.063 192.437 158.712 196.05 158.712 200.5V224.675C158.712 227.962 160.488 231 163.363 232.65C166.238 234.287 169.787 234.287 172.662 232.65C175.525 231.025 177.313 227.975 177.313 224.675V25.875C177.313 11.5875 189.025 0 203.475 0ZM132.55 0C147 0 158.712 11.5875 158.712 25.875V169.912C158.687 174.337 155.037 177.975 150.612 177.975H150.513C146.088 177.975 142.437 174.337 142.412 169.912V25.875C142.375 20.5 137.925 16.1 132.55 16.125C127.175 16.1 122.725 20.5 122.687 25.875V201.037C122.6 215.15 110.925 226.712 96.8125 226.637C82.6875 226.712 71.0125 215.162 70.925 201.037V88.7499C70.9 83.5374 66.6125 79.2749 61.4 79.2749H61.3C56.0875 79.2749 51.8 83.5374 51.775 88.7499V136.25C51.7 150.325 40.1 161.862 26.025 161.862H25.75C11.675 161.862 0.075 150.325 0 136.25V119.025C0 114.562 3.65 110.95 8.15 110.95C12.65 110.95 16.3125 114.575 16.3125 119.025V136.25C16.3125 141.475 20.6 145.712 25.8875 145.712C31.175 145.712 35.4625 141.475 35.4625 136.25V88.7374C35.55 74.6249 47.225 63.0624 61.3375 63.1374C75.4625 63.0624 87.1375 74.6124 87.225 88.7374V201.037C87.225 206.275 91.5125 210.512 96.8125 210.512C102.1 210.512 106.387 206.275 106.387 201.037V25.875C106.387 11.5875 118.1 0 132.55 0Z";

/**
 * The MiniMax wordmark. It follows `currentColor` like the other provider marks.
 * A parent with `group/minimax` reveals the pink-to-orange gradient on hover,
 * and `data-colored` keeps the gradient showing while that provider is selected.
 */
function MinimaxMark({ colored }: { colored: boolean }) {
  const id = useId();
  return (
    <svg viewBox="0 0 300 250" x="1.5" y="4.5" width="21" height="15" aria-hidden stroke="none">
      <path className={colored ? "hidden" : "minimax-plain fill-current"} d={MINIMAX_MARK} />
      <path className={colored ? undefined : "minimax-color hidden"} fill={`url(#${id})`} d={MINIMAX_MARK} />
      <defs>
        <linearGradient id={id} x1="0" y1="125.142" x2="300.546" y2="125.142" gradientUnits="userSpaceOnUse">
          <stop stopColor="#E2167E" />
          <stop offset="1" stopColor="#FE603C" />
        </linearGradient>
      </defs>
    </svg>
  );
}
