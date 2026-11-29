import type { InspectionSnapshot } from "../../src/protocol/session-inspection-protocol.js";
type EnvironmentSnapshot = Extract<InspectionSnapshot, { kind: "mcp" | "lsp" | "skills" }>;
export function projectEnvironment(
  kind: "mcp" | "lsp" | "skills", value: Record<string, unknown>,
  clean: (value: unknown, limit: number) => string | undefined,
  fields: (source: Record<string, unknown>, spec: Record<string, number>) => Record<string, string>,
): Pick<EnvironmentSnapshot, "total" | "rows"> & { notice?: string; truncated?: boolean };
