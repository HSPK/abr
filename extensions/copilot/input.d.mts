import type { AgentMode, Command, Registration } from "../../src/protocol.js";
import type { JoinedSession } from "./runtime.mjs";

type InputCapabilities = NonNullable<Registration["capabilities"]["input"]>;
export class InputRejected extends Error {}
export function normalizeAgentMode(value: unknown): AgentMode | undefined;
export function projectAccountOption(item: unknown, clean: (value: unknown, limit: number) => string | undefined):
  import("../../src/protocol/session-inspection-protocol.js").AccountOption | undefined;
export function readWithTimeout<T>(read: () => T | PromiseLike<T>, timeoutMs: number): Promise<T>;
export function modelReasoningOptions(model: unknown): { supportedReasoningEfforts?: string[]; defaultReasoningEffort?: string };
export function modelContextOptions(model: unknown): { contextWindowTokens?: number; contextTiers?: { id: "default" | "long_context"; maxPromptTokens?: number; contextWindowTokens?: number }[] };
export function promptSyntaxError(text: string): string | undefined;
export const promptModelWaitMs: number;
export function messageControlError(command: Extract<Command, { kind: "message" }>, capabilities: InputCapabilities["messageControls"]): string | undefined;
export function visibleSlashCommands<T extends { name: string }>(commands: T[]): T[];
export function responseIdentity(command: Extract<Command, { kind: "respond" }>): unknown[];
export function inputCapabilities(session: JoinedSession, timeoutMs?: number, closeHost?: () => Promise<void>, metadataSnapshot?: Promise<unknown>): Promise<InputCapabilities>;
export function validateInput(command: Command, capabilities: InputCapabilities): { name: string; input: string } | undefined;
export function dispatchSlash(
  session: JoinedSession, parsed: { name: string; input: string }, capabilities: InputCapabilities, activity: string, signal?: AbortSignal,
  reloadReady?: () => boolean,
  closeHost?: () => Promise<void>,
  secrets?: readonly string[],
): Promise<{ status: "accepted" | "completed"; output: string; mode?: AgentMode; modelChanged?: boolean }>;
