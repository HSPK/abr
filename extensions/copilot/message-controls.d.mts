import type { Command } from "../../src/protocol.js";
import type { JoinedSession } from "./runtime.mjs";
type MessageCommand = Extract<Command, { kind: "message" }>;
export function messageControlIdentity(command: MessageCommand): unknown[];
export function readMessageControls(session: JoinedSession): Promise<unknown>;
export function projectMessageControls(value: Record<string, unknown>, secrets: string[]): unknown;
export function dispatchMessageControl(session: JoinedSession, command: MessageCommand, signal: AbortSignal, ready: () => boolean): Promise<{ status: "completed" | "rejected" | "delivery_unknown"; output: string }>;
