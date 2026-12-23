interface ContextBase { epoch: number; selection?: () => string }
export type ContextTarget = ContextBase & (
  | { kind: "group"; name: import("./state.ts").SidebarGroup }
  | { kind: "session"; id: string; generation: string; cwd: string; machineId?: string; inProject?: boolean; starred?: boolean; canMoveUp?: boolean; canMoveDown?: boolean; unread?: boolean; restart?: boolean; close?: boolean; fork?: boolean; switchUser?: boolean; teams?: boolean; teamsConnected?: boolean }
  | { kind: "project"; cwd: string; machineId: string; canMoveUp?: boolean; canMoveDown?: boolean }
  | { kind: "machine"; machineId: string }
  | { kind: "message"; text: string; link?: string; pin?: import("../features/timeline/message-pins.ts").MessagePin;
      source?: import("../features/projects/session-issues.tsx").IssueSource; code?: () => string | null; formula?: import("../features/timeline/math-syntax.ts").Formula; target?: import("../features/messages/controller.ts").MessageTarget }
  | { kind: "tool"; key?: string; text?: string | null; revision: number }
);
export type ContextAction = "search-group" | "filter-machines" | "reload-connections" | "create-issue" | "copy-link" | "pin-message" | "unpin-message" |
  { folderColor: import("../../../src/protocol/project-colors.ts").FolderColor } | `copy-formula-${import("../features/timeline/math-syntax.ts").FormulaFormat}` | "edit-message" | "withdraw-message" | "copy-message" | "copy-tool" | "copy-code" | "copy-selection" |
  "copy-id" | "copy-path" | "rename" | "tags" | "open" | "info" | "files" | "star" | "unstar" |
  "tool-details" | "mark-read" | "mark-unread" | "restart" | "close" | "fork" | "switch-user" | "teams" | "session-move-up" | "session-move-down" | "project-alias" | "project-move-up" | "project-move-down" | "machine-alias";
