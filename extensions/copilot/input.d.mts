import type { Command, InputMode, Registration } from "../../src/protocol.js";
import type { JoinedSession } from "./runtime.mjs";

type InputCapabilities = NonNullable<Registration["capabilities"]["input"]>;
export class InputRejected extends Error {}
export function modelReasoningOptions(model: unknown): { supportedReasoningEfforts?: string[]; defaultReasoningEffort?: string };
export function modelContextOptions(model: unknown): { contextWindowTokens?: number; contextTiers?: { id: "default" | "long_context"; maxPromptTokens?: number; contextWindowTokens?: number }[] };
export function promptSyntaxError(text: string): string | undefined;
export function messageControlError(command: Extract<Command, { kind: "message" }>, capabilities: InputCapabilities["messageControls"]): string | undefined;
export function visibleSlashCommands<T extends { name: string }>(commands: T[]): T[];
export function responseIdentity(command: Extract<Command, { kind: "respond" }>): unknown[];
export function inputCapabilities(session: JoinedSession, timeoutMs?: number, closeHost?: () => Promise<void>): Promise<InputCapabilities>;
export function validateInput(command: Command, capabilities: InputCapabilities): { name: string; input: string } | undefined;
export function promptMode(session: JoinedSession, requested: InputMode | undefined, activity: string): Promise<"enqueue" | "immediate">;
export function dispatchSlash(
  session: JoinedSession, parsed: { name: string; input: string }, capabilities: InputCapabilities, activity: string, signal?: AbortSignal,
  reloadReady?: () => boolean,
  closeHost?: () => Promise<void>,
): Promise<{ status: "accepted" | "completed"; output: string }>;
