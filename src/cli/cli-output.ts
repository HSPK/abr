import { styleText } from "node:util";
import type { CommandResult, Session } from "../protocol.js";
import { plainTerminalText } from "../shared/terminal-text.js";

type Field = readonly [label: string, value: string | number | boolean | null | undefined];
const clean = (value: string | number | boolean | null | undefined) => plainTerminalText(String(value ?? "-")).replace(/\t/g, "  ");
const bold = (value: string) => process.stdout.isTTY && process.env.NO_COLOR === undefined ? styleText("bold", value) : value;

export function printFields(title: string, fields: readonly Field[], note?: string) {
  const width = Math.max(0, ...fields.map(([label]) => label.length));
  const lines = fields.map(([label, value]) => {
    const text = clean(value).split("\n").join(`\n${" ".repeat(width + 4)}`);
    return `  ${clean(label).padEnd(width)}  ${text}`;
  });
  console.log([bold(clean(title)), ...lines, ...(note ? ["", clean(note)] : [])].join("\n"));
}

export function printJson(value: unknown) { console.log(JSON.stringify(value, null, 2)); }

export function printSessions(sessions: readonly Session[]) {
  const states = { idle: "idle", running: "working", waiting: "waiting", waiting_input: "input", waiting_permission: "approval", unknown: "idle" };
  const lines = sessions.flatMap(session => {
    const state = !session.connected ? "offline" : session.pendingInteractions
      ? session.activity === "waiting_permission" ? "approval" : "input" : states[session.activity];
    const title = clean(session.title || session.nativeSessionId).replace(/\s+/g, " ");
    return [`  ${state.padEnd(9)}  ${title}`, `  ${" ".repeat(9)}  ${clean(session.id)}`];
  });
  console.log([bold(`Sessions (${sessions.length})`), ...(lines.length ? lines : ["  No sessions."])].join("\n"));
}

export function printSessionInfo(session: Session) {
  printFields("Session", [
    ["Name", session.title], ["Connection", session.connected ? "connected" : "offline"],
    ["Activity", session.connected && session.activity === "unknown" ? "idle" : session.activity], ["Mode", session.agentMode], ["Model", session.modelName ?? session.model],
    ...(session.pendingInteractions ? [["Pending", session.pendingInteractions] as const] : []),
    ["Reasoning", session.reasoningEffort], ["Workspace", session.cwd],
    ["User", session.user?.login], ["Extension", session.extensionVersion],
    ["Access", Object.entries(session.capabilities).filter(([, value]) => value === true).map(([name]) => name).join(", ") || "none"],
    ["ID", session.id], ["Native ID", session.nativeSessionId], ["Generation", session.generation],
    ["Machine", session.machineId], ["PID", session.pid], ["Updated", session.updatedAt],
  ]);
}

export function printReceipt(result: CommandResult, json = false) {
  if (json) printJson(result);
  else printFields("Delivery", [
    ["Status", result.status], ["Command", result.commandId], ["Session", result.sessionId],
    ["Generation", result.generation],
    ...(result.messageId ? [["Message", result.messageId] as const] : []),
    ...(result.mode ? [["Mode", result.mode] as const] : []),
    ...(result.error ? [["Error", result.error] as const] : []),
    ...(result.output ? [["Output", result.output] as const] : []),
  ], "Delivery receipt, not task completion.");
  if (result.status === "rejected" || result.status === "delivery_unknown") process.exitCode = 1;
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
