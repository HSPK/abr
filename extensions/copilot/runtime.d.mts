import type { Config } from "../../src/config.js";
import type { Registration } from "../../src/protocol.js";
import type { InteractionRpc } from "./interactions.mjs";

export interface CopilotEvent {
  type: string;
  data: Record<string, unknown>;
  id?: string;
  timestamp?: string;
  agentId?: string;
}

export interface JoinedSession {
  readonly sessionId: string;
  readonly rpc?: InteractionRpc & {
    plan?: { readSqlTodos?(): Promise<unknown> };
    tasks?: { list?(): Promise<unknown> };
    quota?: { get?(): Promise<unknown> };
    mcp?: { listConfigured?(): Promise<unknown> };
    lsp?: { list?(options: Record<string, never>): Promise<unknown> };
    skills?: { list?(): Promise<unknown> };
    metadata?: {
      getContextAttribution?(): Promise<unknown>;
      snapshot?(): Promise<{
        sessionId: string; workingDirectory: string; initialName?: string; summary?: string; selectedModel?: string; isRemote?: boolean;
        workspace?: { id: string; name?: string; user_named?: boolean } | null;
      }>;
      isProcessing?(): Promise<{ processing: boolean }>;
      contextInfo?(options: { promptTokenLimit: number; outputTokenLimit: number }): Promise<{
        contextInfo?: { totalTokens: number; limit: number } | null;
      }>;
    };
    gitHubAuth?: {
      getStatus?(): Promise<{ isAuthenticated: boolean; login?: string; host?: string }>;
    };
    commands?: {
      execute?(options: { commandName: string; args: string }): Promise<{ error?: string }>;
      enqueue?(options: { command: string }): Promise<{ queued: boolean; queueId?: string | null }>;
      list(options?: { includeBuiltins: boolean; includeSkills: boolean; includeClientCommands: boolean }): Promise<{
        commands: { name: string; description: string; kind?: string; aliases?: string[];
          allowDuringAgentExecution?: boolean; input?: { hint: string; required?: boolean } }[];
      }>;
      invoke?(options: { name: string; input: string }): Promise<{
        kind: string; text?: string; message?: string; title?: string;
        entry?: { text: string }; options?: { name: string; description: string }[];
      }>;
    };
    schedule?: {
      list?(): Promise<{ entries: { id: number; prompt: string; displayPrompt?: string;
        recurring: boolean; selfPaced?: boolean; nextRunAt?: string }[] }>;
      stop?(options: { id: number }): Promise<{ entry?: { id: number } }>;
    };
    model?: {
      getCurrent(): Promise<{ modelId?: string; reasoningEffort?: string; contextTier?: string }>;
      list?(): Promise<{ list: unknown[] }>;
      switchTo?(options: {
        modelId: string; requireAvailable: boolean; runCompactionPreflight: boolean; deferIfModelChangeQueued: boolean;
        reasoningEffort?: string | null;
      }): Promise<{ modelId?: string; deferred?: boolean; status?: string; confirmation?: unknown; persistenceError?: string; warning?: string }>;
    };
  };
  on(handler: (event: CopilotEvent) => void): () => void;
  send(options: { prompt: string; mode: "enqueue" | "immediate"; attachments?: { type: "blob"; data: string; mimeType: string; displayName?: string }[] }): Promise<string>;
  abort(): Promise<void>;
}

export interface BridgeOptions {
  session: JoinedSession;
  home?: string;
  cwd?: string;
  title?: string;
  log?: (message: string) => void;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  heartbeatMs?: number;
  handshakeMs?: number;
  shutdownGraceMs?: number;
  maxPendingEvents?: number;
  maxPendingBytes?: number;
  maxCommands?: number;
  maxQueuedCommands?: number;
  commandTimeoutMs?: number;
  metadataTimeoutMs?: number;
}

export function daemonUrl(endpoint: { host: string; port: number }): string;
export function readExtensionConfig(home?: string): Promise<Config>;
export function startBridge(options: BridgeOptions): Promise<{
  generation: string;
  registration: Registration;
  stop(emitDetach?: boolean): Promise<void>;
}>;
