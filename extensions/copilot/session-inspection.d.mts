import type { JoinedSession } from "./runtime.mjs";
import type { InspectionKind, InspectionSnapshot, InspectionRequest, InspectionResult } from "../../src/protocol/session-inspection-protocol.js";
export function backgroundTaskState(task: unknown): "running" | "idle" | "settled" | "unknown";
export function projectInspection(kind: InspectionKind, value: unknown, secrets?: readonly string[]): InspectionSnapshot;
export function createInspectionReads(session: Pick<JoinedSession, "rpc">, secrets?: readonly string[], timeoutMs?: number, onSnapshot?: (snapshot: InspectionSnapshot) => void): {
  kinds: InspectionKind[];
  read(frame: InspectionRequest, reply: (result: InspectionResult) => void): void;
  close(): void;
};
