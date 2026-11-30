export interface NetworkProfile {
  constrained: boolean;
  saveData: boolean;
  rttMs: number | null;
  suggestedHistoryPage: number;
  maxConcurrentImages: number;
}

let smoothedRttMs: number | null = null;
let recentTimeoutUntil = 0;
let consecutiveSuccesses = 0;

export function reportSocketLatency(latencyMs: number | null): void {
  if (latencyMs === null || !Number.isFinite(latencyMs) || latencyMs < 0) return;
  smoothedRttMs = smoothedRttMs === null ? latencyMs : smoothedRttMs * 0.75 + latencyMs * 0.25;
}

export function reportRequestTimeout(): void {
  recentTimeoutUntil = Date.now() + 30000;
  consecutiveSuccesses = 0;
}

export function reportRequestSuccess(): void {
  if (++consecutiveSuccesses >= 2) {
    recentTimeoutUntil = 0;
    consecutiveSuccesses = 2;
  }
}

export function getNetworkProfile(): NetworkProfile {
  const conn = (globalThis.navigator as {
    connection?: { effectiveType?: string; saveData?: boolean; rtt?: number };
  } | undefined)?.connection;
  const saveData = Boolean(conn?.saveData);
  const rttMs = smoothedRttMs ?? (typeof conn?.rtt === "number" && conn.rtt > 0 ? conn.rtt : null);
  const constrained = saveData || ["slow-2g", "2g", "3g"].includes(conn?.effectiveType ?? "") ||
    (rttMs !== null && rttMs >= 800) || Date.now() < recentTimeoutUntil;
  return { constrained, saveData, rttMs, suggestedHistoryPage: constrained ? 18 : 40, maxConcurrentImages: constrained ? 1 : 2 };
}

export function isNetworkConstrained(): boolean {
  return getNetworkProfile().constrained;
}

export function resetNetworkProfileForTests(): void {
  smoothedRttMs = null;
  recentTimeoutUntil = 0;
  consecutiveSuccesses = 0;
}
