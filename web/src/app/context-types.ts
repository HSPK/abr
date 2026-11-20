interface ContextBase { epoch: number; selection?: string }
export type ContextTarget = ContextBase & (
  | { kind: "session"; id: string; generation: string; cwd: string; unread?: boolean; restart?: boolean; close?: boolean; fork?: boolean; teams?: boolean; teamsConnected?: boolean; notifyWhenFinish?: boolean }
  | { kind: "project"; cwd: string; machineId: string }
  | { kind: "machine"; machineId: string }
  | { kind: "message"; text: string; code?: string | null; formula?: import("../features/timeline/math-syntax.ts").Formula; target?: import("../features/messages/controller.ts").MessageTarget }
  | { kind: "tool"; key?: string; text?: string | null; revision: number }
  | { kind: "workspace" }
);
export type ContextAction = `copy-formula-${import("../features/timeline/math-syntax.ts").FormulaFormat}` | "edit-message" | "withdraw-message" | "copy-message" | "copy-tool" | "copy-code" | "copy-selection" |
  "copy-id" | "copy-path" | "rename" | "tags" | "open" | "info" | "files" | "sessions" | "machines" |
  "notifications" | "refresh" | "tool-details" | "mark-read" | "mark-unread" | "restart" | "close" | "fork" | "teams" | "notify-finish" | "project-alias" | "machine-alias";
