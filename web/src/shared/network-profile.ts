export type NetworkConstraintReason = "timeout" | "latency" | "savedata" | "slow-2g" | "2g";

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

interface NavigatorConnection {
  effectiveType?: string;
  saveData?: boolean;
  rtt?: number;
}

function readConnection(): NavigatorConnection | undefined {
  return (globalThis.navigator as { connection?: NavigatorConnection } | undefined)?.connection;
}

function resolveRttMs(conn: NavigatorConnection | undefined): number | null {
  return smoothedRttMs ?? (typeof conn?.rtt === "number" && conn.rtt > 0 ? conn.rtt : null);
}

function resolveConstraintReason(conn: NavigatorConnection | undefined, rttMs: number | null): NetworkConstraintReason | null {
  if (Date.now() < recentTimeoutUntil) return "timeout";
  if (rttMs !== null && rttMs >= 800) return "latency";
  if (conn?.saveData) return "savedata";
  if (conn?.effectiveType === "slow-2g" || conn?.effectiveType === "2g") return conn.effectiveType;
  return null;
}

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
  const conn = readConnection();
  const saveData = Boolean(conn?.saveData);
  const rttMs = resolveRttMs(conn);
  const constrained = resolveConstraintReason(conn, rttMs) !== null;
  return { constrained, saveData, rttMs, suggestedHistoryPage: constrained ? 18 : 40, maxConcurrentImages: constrained ? 1 : 2 };
}

export function getNetworkConstraintReason(): NetworkConstraintReason | null {
  const conn = readConnection();
  return resolveConstraintReason(conn, resolveRttMs(conn));
}

export function isNetworkConstrained(): boolean {
  return getNetworkProfile().constrained;
}

export function resetNetworkProfileForTests(): void {
  smoothedRttMs = null;
  recentTimeoutUntil = 0;
  consecutiveSuccesses = 0;
}
