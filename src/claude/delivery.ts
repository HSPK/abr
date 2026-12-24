import type { Command, CommandResult } from "../protocol.js";
import { commandResult, receiptDeadline, RECEIPT_TIMEOUT_MS } from "../sessions/commands.js";
import { MAX_PENDING_INPUT_BYTES } from "../../extensions/copilot/image-input.mjs";

type Pending = {
  command?: Command;
  turnId?: string;
  deadline?: number;
  result: CommandResult;
  weight: number;
  observedAt?: number;
  finish(result: CommandResult): void;
};

// A poll hands off a command once. Never keep prompt bodies in the receipt window.
export class ClaudeDelivery {
  private readonly pending = new Map<string, Pending>();
  private bytes = 0;

  submit(command: Command, turnId: string | undefined, answer?: () => void, deadline = receiptDeadline(command, "claude")) {
    const weight = 512 + (command.kind === "prompt" ? 2 * command.text.length : 0);
    if (this.pending.has(command.id) || this.bytes + weight > MAX_PENDING_INPUT_BYTES) {
      return Promise.resolve(commandResult(command, "rejected", "Claude delivery buffer busy; nothing was sent"));
    }
    return new Promise<CommandResult>(finish => {
      const entry: Pending = { result: commandResult(command, "queued"), weight, finish,
        ...(deadline !== undefined ? { deadline } : {}),
        ...(answer ? { observedAt: performance.now() } : { command }), ...(turnId ? { turnId } : {}) };
      this.pending.set(command.id, entry);
      this.bytes += weight;
      answer?.();
    });
  }

  private settle(entry: Pending, status: CommandResult["status"], error?: string) {
    if (!this.pending.delete(entry.result.commandId)) return;
    this.bytes -= entry.weight;
    entry.finish({ ...entry.result, status, ...(error ? { error } : {}) });
  }

  receipt(id: string, status: CommandResult["status"]) {
    const entry = this.pending.get(id);
    if (!entry || entry.command) return false;
    this.settle(entry, status, status === "rejected" ? "Claude rejected this request" : undefined);
    return true;
  }

  take(turnId: string | undefined, active?: string[]) {
    const now = performance.now();
    let submitted = 0;
    let next: Pending | undefined;
    for (const entry of this.pending.values()) {
      if (!entry.command) {
        // Legacy polls omit active entirely. A live Mod alone cannot prove that
        // a specific call is still pending, even if it listed that ID earlier.
        if (active?.includes(entry.result.commandId)) entry.observedAt = now;
        const grace = active === undefined ? RECEIPT_TIMEOUT_MS : 10_000;
        if (entry.deadline !== undefined && now >= entry.deadline || now - entry.observedAt! >= grace) {
          this.settle(entry, "delivery_unknown", "Claude did not confirm delivery; not retried");
          continue;
        }
        submitted++;
      } else if (entry.command.kind === "interrupt") {
        if (entry.turnId !== turnId || now >= entry.deadline!) this.settle(entry, "rejected", "Claude turn changed or stop expired");
        else if (next?.command?.kind !== "interrupt") next = entry;
      } else if (!next || next.command?.kind === "prompt" && next.command.mode === "enqueue" &&
          entry.command.kind === "prompt" && entry.command.mode !== "enqueue") next = entry;
    }
    if (!next?.command) return;
    // Leave room for steering and stop even when native queued submissions are waiting for idle.
    const window = next.command.kind === "interrupt" ? 32 : next.command.kind === "prompt" && next.command.mode === "enqueue" ? 8 : 16;
    if (submitted >= window) return;
    const command = next.command;
    delete next.command;
    this.bytes -= next.weight - 512;
    next.weight = 512;
    next.observedAt = now;
    return { ...command, turnId: next.turnId };
  }

  close() {
    for (const entry of this.pending.values()) {
      this.settle(entry, entry.command ? "rejected" : "delivery_unknown", "Claude detached; not retried");
    }
  }
}
