import type { Command, CommandResult, Session } from "../protocol.js";
import type { InteractionSnapshot } from "../protocol/interaction-protocol.js";
import type { HistoryRead } from "../history/history-source.js";

export interface NativeHost {
  machineId: string;
  publish(session: Session): void;
  changed(sessionId: string, generation: string): void;
}

export interface NativeAdapter {
  close(): void | Promise<void>;
  read: HistoryRead;
  dispatch(command: Command, deadline?: number): Promise<CommandResult>;
  interactions(session: Session): Promise<InteractionSnapshot>;
}
