import type { InspectionSnapshot } from "../../src/protocol/session-inspection-protocol.js";
export function projectContext(value: Record<string, unknown>, clean: (value: string, limit: number) => string):
  Omit<Extract<InspectionSnapshot, { kind: "context" }>, "kind" | "truncated">;
