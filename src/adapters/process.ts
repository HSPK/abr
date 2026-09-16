import type { Session, TerminalAdapter } from "../protocol.js";
import { makeSession, type AdapterOptions } from "./common.js";
import { LinuxProcesses, topLevelCopilots, type ProcessSource } from "./processes.js";

export class ProcessAdapter implements TerminalAdapter {
  readonly name = "process" as const;
  readonly limitations = [
    "Discovery only: /proc cannot recover a running process's output or safely inject prompts. No command lines or environment variables are returned.",
    "Linux, current UID only; recognized top-level Copilot executables/entry points only. Nested workers and unrecognized wrappers may be omitted.",
  ] as const;
  private readonly processes: ProcessSource;

  constructor(private readonly options: AdapterOptions, dependencies: { processes?: ProcessSource } = {}) {
    this.processes = dependencies.processes ?? new LinuxProcesses();
  }

  async discover(): Promise<Session[]> {
    return topLevelCopilots(await this.processes.list()).map((item) =>
      makeSession(this.options, this.name, String(item.pid), item.identity, item.pid, item.cwd, false));
  }

  async read(_session: Session): Promise<string> {
    throw new Error("Process adapter is discovery-only; output is unavailable. Use an extension, tmux, or Herdr session");
  }

  async send(_session: Session, _text: string): Promise<void> {
    throw new Error("Process adapter is read-only and cannot send input");
  }

  async interrupt(_session: Session): Promise<void> {
    throw new Error("Process adapter is read-only and cannot interrupt");
  }
}
