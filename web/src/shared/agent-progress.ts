import { formatElapsedHMS } from "./format.ts";

type AgentProgressState = "running" | "completed" | "failed" | "pending";

export function agentProgressState(status: string): AgentProgressState {
  if (status === "Working") return "running";
  if (status === "Completed") return "completed";
  if (status === "Failed") return "failed";
  return "pending";
}

function parseMs(value?: string): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export interface AgentTiming {
  progressState: AgentProgressState;
  startMs?: number;
  durationMs?: number;
}

export function agentTiming(
  progressState: AgentProgressState,
  times: { startedAt?: string; endedAt?: string; durationMs?: number },
  reversed: "clamp" | "omit",
): AgentTiming {
  const startMs = parseMs(times.startedAt);
  const durationMs = times.durationMs;
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
    return { progressState, startMs, durationMs };
  }
  const endMs = parseMs(times.endedAt);
  if (startMs === undefined || endMs === undefined || (endMs < startMs && reversed === "omit")) {
    return { progressState, startMs };
  }
  return { progressState, startMs, durationMs: Math.max(0, endMs - startMs) };
}

export function agentElapsed(agent: AgentTiming, now: () => number): string {
  if (agent.progressState !== "running") return formatElapsedHMS(agent.durationMs);
  const start = agent.startMs;
  return start !== undefined ? formatElapsedHMS(Math.max(0, now() - start)) : "";
}
