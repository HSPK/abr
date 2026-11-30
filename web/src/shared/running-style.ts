export type RunningMarkStyle = "dots" | "beacon" | "arc" | "shimmer";

export interface RunningMarkOption {
  id: RunningMarkStyle;
  label: string;
}

export const DEFAULT_RUNNING_MARK_STYLE: RunningMarkStyle = "dots";

export const RUNNING_MARK_OPTIONS: readonly RunningMarkOption[] = [
  { id: "dots", label: "Fluid dots" },
  { id: "beacon", label: "Beacon" },
  { id: "arc", label: "Hairline arc" },
  { id: "shimmer", label: "Shimmer" },
];

const STORAGE_KEY = "abr.running-mark-style.v1";
const HIDE_TOOL_CALLS_KEY = "abr.hide-tool-calls.v1";

export function isRunningMarkStyle(value: unknown): value is RunningMarkStyle {
  return value === "dots" || value === "beacon" || value === "arc" || value === "shimmer";
}

export function readRunningMarkStyle(): RunningMarkStyle {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (isRunningMarkStyle(raw)) return raw;
  } catch { /* ignore unavailable storage */ }
  return DEFAULT_RUNNING_MARK_STYLE;
}

export function writeRunningMarkStyle(style: RunningMarkStyle): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, style);
  } catch { /* ignore unavailable storage */ }
}

export function readHideToolCalls(): boolean {
  try {
    return window.localStorage.getItem(HIDE_TOOL_CALLS_KEY) === "true";
  } catch { /* ignore unavailable storage */ }
  return false;
}

export function writeHideToolCalls(hidden: boolean): void {
  try {
    if (hidden) window.localStorage.setItem(HIDE_TOOL_CALLS_KEY, "true");
    else window.localStorage.removeItem(HIDE_TOOL_CALLS_KEY);
  } catch { /* ignore unavailable storage */ }
}
