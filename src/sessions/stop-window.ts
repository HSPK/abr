import type { Command, WireMessage } from "../protocol.js";
import { RECEIPT_TIMEOUT_MS } from "./commands.js";

type Stop = Extract<Command, { kind: "interrupt" }>;
type Frame = Extract<WireMessage, { type: "command" }>;
type Check = Extract<WireMessage, { type: "stop-check" }>;

// Deadlines belong to the server's monotonic clock. A daemon echoes the value,
// never compares it with its own clock, and can request the budget only once.
export class StopWindows {
  private readonly issued = new Map<string, { command: Stop; deadline: number }>();

  issue(command: Stop, deadline: number) {
    this.issued.set(command.id, { command, deadline });
    return { stopCheck: true as const, stopDeadline: deadline };
  }

  expire(id: string) { this.issued.delete(id); }

  remaining(check: Check) {
    const entry = this.issued.get(check.id);
    if (!entry || entry.deadline !== check.stopDeadline || entry.command.sessionId !== check.sessionId ||
        entry.command.generation !== check.generation) return 0;
    this.expire(check.id);
    return Math.max(0, Math.floor(entry.deadline - performance.now()));
  }
}

export class StopChecks {
  private readonly waiting = new Map<string, (remainingMs: number) => void>();

  constructor(private readonly send: (check: Check) => boolean) {}

  check({ command, stopCheck, stopDeadline }: Frame): Promise<number> {
    if (!stopCheck || stopDeadline === undefined || this.waiting.has(command.id)) return Promise.resolve(0);
    const { id, sessionId, generation } = command;
    // Charge the entire round trip against the returned budget, including any
    // delay after the server sends its reply. A lost reply cannot authorize Stop.
    const started = performance.now();
    return new Promise(resolve => {
      const timer = setTimeout(() => this.finish(id, 0), RECEIPT_TIMEOUT_MS);
      this.waiting.set(id, remainingMs => {
        clearTimeout(timer);
        const deadline = started + remainingMs;
        resolve(remainingMs <= RECEIPT_TIMEOUT_MS && deadline > performance.now() ? deadline : 0);
      });
      if (!this.send({ type: "stop-check", id, sessionId, generation, stopDeadline })) this.finish(id, 0);
    });
  }

  finish(id: string, remainingMs: number) {
    this.waiting.get(id)?.(remainingMs);
    this.waiting.delete(id);
  }

  close() {
    for (const id of this.waiting.keys()) this.finish(id, 0);
  }
}
