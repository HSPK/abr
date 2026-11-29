export type RunningMarkStyle = "dots" | "beacon" | "arc" | "shimmer";

export interface RunningMarkOption {
  id: RunningMarkStyle;
  label: string;
  description: string;
}

export const DEFAULT_RUNNING_MARK_STYLE: RunningMarkStyle = "dots";

export const RUNNING_MARK_OPTIONS: readonly RunningMarkOption[] = [
  { id: "dots", label: "Fluid dots", description: "Soft staggered pulse wave" },
  { id: "beacon", label: "Beacon", description: "Calm dot with gentle halo" },
  { id: "arc", label: "Hairline arc", description: "Minimal thin-stroke orbit" },
  { id: "shimmer", label: "Shimmer", description: "Micro dot with gliding elapsed glow" },
];

const STORAGE_KEY = "abr.running-mark-style.v1";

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
