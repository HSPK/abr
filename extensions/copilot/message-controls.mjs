import { createHash } from "node:crypto";
import { detailSnapshot } from "./tool-details.mjs";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fingerprint = item => hash([item.id, item.messageId, item.kind, item.displayText, item.source]);
export const messageControlIdentity = command => [command.action, command.targetId, command.expected, command.text ?? null];

export async function readMessageControls(session) {
  const pending = await session.rpc.queue.pendingItems();
  const tail = typeof session.rpc.eventLog?.tail === "function" ? await session.rpc.eventLog.tail() : undefined;
  return { ...pending, ...(typeof tail?.cursor === "string" ? { historyVersion: hash(tail.cursor) } : {}) };
}

export function projectMessageControls(value, secrets) {
  if (!Array.isArray(value.items)) throw new Error("Missing native queue");
  const messages = value.items.filter(item => item.kind === "message");
  const rows = messages.slice(0, 32).map(item => {
    if (typeof item.id !== "string" || !item.id || item.id.length > 256 || typeof item.displayText !== "string") {
      throw new Error("Invalid native queue entry");
    }
    const text = detailSnapshot(item.displayText, secrets, { limit: 8192 });
    return { id: item.id, text: text.text.slice(0, 8192), fingerprint: fingerprint(item),
      editable: !text.truncated && !text.redacted,
      ...(typeof item.messageId === "string" && item.messageId.length <= 256 ? { messageId: item.messageId } : {}) };
  });
  let bytes = Buffer.byteLength(JSON.stringify(rows));
  while (bytes > 80 * 1024) {
    const row = rows.pop();
    bytes -= Buffer.byteLength(JSON.stringify(row)) + Number(rows.length > 0);
  }
  return { kind: "messages", rows, total: messages.length, truncated: messages.length > rows.length,
    ...(value.historyVersion ? { historyVersion: value.historyVersion } : {}) };
}

export async function dispatchMessageControl(session, command, signal, ready) {
  const rejected = output => ({ status: "rejected", output });
  const rpc = session.rpc;
  const pending = await rpc.queue.pendingItems();
  signal.throwIfAborted();
  if (!Array.isArray(pending?.items)) return rejected("Native queue is unavailable; nothing changed.");
  if (command.action === "rewind") {
    const processing = await rpc.metadata.isProcessing();
    signal.throwIfAborted();
    if (processing?.processing !== false || pending.items.length || pending.steeringMessages?.length) {
      return rejected("Wait for the session and its queue to become idle before rewinding.");
    }
    const tail = await rpc.eventLog.tail();
    signal.throwIfAborted();
    if (typeof tail?.cursor !== "string" || hash(tail.cursor) !== command.expected || !ready()) {
      return rejected("Conversation changed. Reopen the message action; nothing was rewound.");
    }
    const result = await rpc.history.rewind({ eventId: command.targetId, mode: "conversation" });
    if (["session-busy", "file-change-tracking-disabled", "unsupported-remote-session"].includes(result?.outcome)) {
      return rejected(`Native rewind is unavailable (${result.outcome}). Nothing was rewound.`);
    }
    if (!["success", "checkpoint-cleanup-failed", "snapshot-prune-failed"].includes(result?.outcome)) {
      return { status: "delivery_unknown", output: "Native rewind outcome is unconfirmed. Check history; nothing was resent." };
    }
    return { status: "completed", output: `Conversation rewound. Project files were not changed. Nothing was resent.${result.outcome === "success" ? "" : " Native snapshot cleanup reported a warning."}` };
  }
  const item = pending.items.find(item => item.id === command.targetId && item.kind === "message");
  if (!item || fingerprint(item) !== command.expected) return rejected("The queued message changed or started processing. Nothing was changed.");
  signal.throwIfAborted();
  if (!ready()) return rejected("The session changed; nothing was changed.");
  const result = command.action === "edit"
    ? await rpc.queue.updateText({ id: item.id, prompt: command.text, displayPrompt: command.text })
    : await rpc.queue.removeAt({ id: item.id });
  if (command.action === "edit" ? result?.updated !== true : result?.removed !== true) {
    return rejected("The message could not be changed; it may already be processing. Refresh the queue.");
  }
  return { status: "completed", output: command.action === "edit" ? "Queued message updated. Nothing was resent." : "Queued message withdrawn. Nothing was resent." };
}
