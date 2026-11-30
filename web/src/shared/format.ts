export function formatDuration(milliseconds: number | undefined) {
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds < 0) return "";
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  if (milliseconds < 60000) return `${(milliseconds / 1000).toFixed(1)} s`;
  const seconds = Math.round(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function outputRate(tokens: number | undefined, durationMs: number | undefined) {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens < 0 ||
      durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return "";
  const rate = tokens / durationMs * 1000;
  return Number.isFinite(rate) ? `${rate.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} token/s` : "";
}

export function formatTimestamp(value: string | undefined) {
  if (!value) return "";
  const time = new Date(value);
  return Number.isFinite(time.valueOf()) ? time.toLocaleString() : "";
}

export function formatClock(value: string | undefined) {
  if (!value) return "";
  const time = new Date(value);
  return Number.isFinite(time.valueOf()) ? time.toLocaleTimeString(undefined, {
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }) : "";
}

export function formatElapsedHMS(milliseconds: number | undefined): string {
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds < 0) return "";
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatCompactTokens(tokens: number | undefined): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return "";
  const rounded = Math.round(tokens);
  if (rounded < 1000) return String(rounded);
  if (rounded < 999_950) return `${(rounded / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${(rounded / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}
