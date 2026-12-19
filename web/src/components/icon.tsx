import { createEffect } from "solid-js";

export function BrandMark() {
  return <span class="brand-mark" aria-hidden="true" />;
}

const paths: Record<string, string> = {
  focus: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-5 0a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  menu: "M4 6h16M4 12h16M4 18h16",
  camera: "M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3ZM12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  sidebar: "M4 4h16v16H4zM10 4v16",
  "panel-right": "M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm10 0v16",
  edit: "m14 5 5 5M4 20l5-1L20 8l-4-4L5 15l-1 5Z",
  tag: "M3 3h8l10 10-8 8L3 11V3Zm4 4h.01",
  mail: "M3 5h18v14H3V5Zm0 1 9 7 9-7",
  "mail-open": "m3 9 9-6 9 6v12H3V9Zm0 0 9 6 9-6M3 21l6-7m12 7-6-7",
  clock: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
  queue: "M3 5h16M3 11h7M3 17h5M21 16a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM16 13.5v2.7l1.6 1",
  agents: "M12 4v4M7 8h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3ZM9.5 13v2M14.5 13v2",
  plan: "M10 6h10M10 12h10M10 18h10M3 6l1.5 1.5L7 4.5M3 12l1.5 1.5L7 10.5M4.5 18h.01",
  autopilot: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm4 5-2.5 5.5L8 16l2.5-5.5L16 8Z",
  user: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
  pin: "M9 3h6m-5 0v6l-4 4v2h12v-2l-4-4V3m-2 12v7",
  star: "m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3L2.9 9.6l6.3-.9L12 3Z",
  working: "M12 3a9 9 0 1 1-9 9M12 7v5l3 2",
  offline: "m4 4 16 16M8 3.9a9 9 0 0 1 12.1 12.1M16 20.1A9 9 0 0 1 3.9 8",
  ellipsis: "M6 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  logout: "M10 5H5v14h5m5-12 5 5-5 5m-6-5h11",
  settings: "M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1zM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  machines: "M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM7 21h10m-5-4v4",
  notifications: "M4 17h16l-2-4V9a6 6 0 0 0-12 0v4l-2 4Zm6 4h4",
  terminal: "m5 7 5 5-5 5m8 0h6",
  plug: "M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v5",
  code: "m8 5-6 7 6 7m8-14 6 7-6 7M14 3l-4 18",
  memory: "M8 3h8v4h4v10h-4v4H8v-4H4V7h4V3Zm1 6h6v6H9V9Z",
  skills: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z",
  folder: "M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
  "folder-open": "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2",
  home: "m3 11 9-8 9 8M5 10v11h5v-7h4v7h5V10",
  forward: "m10 6 6 6-6 6",
  file: "M5 3h9l5 5v13H5V3Zm9 0v5h5",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  upload: "M12 15V3m-5 5 5-5 5 5M4 16v5h16v-5",
  plus: "M12 5v14M5 12h14",
  "new-space": "M18 10V4H3v14h7m7-6v10m-5-5h10",
  minus: "M5 12h14",
  fit: "M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5",
  "open-session": "M13 4h7v7m0-7L10 14M10 5H5v14h14v-5",
  undo: "M9 4 4 9l5 5M5 9h9a6 6 0 0 1 0 12",
  trash: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  spaces: "M4 3h7a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm9 11h7a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1ZM7 10v6a2 2 0 0 0 2 2h3M12 6h3a2 2 0 0 1 2 2v6",
  copy: "M9 9h11v11H9zM5 15H3V3h12v2",
  fork: "M8 7v10m0-7h5a5 5 0 0 0 5-5M10 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm0 14a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm10-16a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  back: "m14 6-6 6 6 6",
  arrow: "M5 12h14m-5-5 5 5-5 5",
  "arrow-up": "M12 19V5m-5 5 5-5 5 5",
  "arrow-down": "M12 5v14m5-5-5 5-5-5",
  search: "m20 20-4.5-4.5M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15Z",
  refresh: "M18 8a7 7 0 1 0 1 7M18 8h-5M18 8V3",
  filter: "M4 5h16l-6 7v6l-4 2v-8L4 5Z",
  "filter-lines": "M3 6h18M6 12h12M9 18h6",
  close: "m6 6 12 12M18 6 6 18",
  info: "M12 11v6m0-10v1M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
  stop: "M8 5h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3Z",
  chevron: "m6 9 6 6 6-6",
  check: "m5 12 4 4L19 6",
  messages: "M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2Zm3 5h8m-8 4h6",
  teams: "M3 8h12v13H3V8Zm3 4h6m-3 0v6M13 4a2 2 0 1 1-4 0 2 2 0 0 1 4 0M18 9h3v7a3 3 0 0 1-3 3M21 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  sun: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  moon: "M20 14A9 9 0 0 1 10 4a9 9 0 1 0 10 10Z",
};

export interface IconProps { name: string; id?: string; hidden?: boolean }
export function Icon(props: IconProps) {
  return <svg class={`ui-icon icon-${props.name}`} id={props.id}
    ref={element => createEffect(() => element.toggleAttribute("hidden", Boolean(props.hidden)))}
    viewBox="0 0 24 24" aria-hidden="true"><path d={paths[props.name] ?? paths.info} /></svg>;
}
