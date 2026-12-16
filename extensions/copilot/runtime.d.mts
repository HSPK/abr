import type { Config } from "../../src/shared/config.js";
import type { Registration } from "../../src/protocol.js";
import type { InteractionRpc } from "./interactions.mjs";
import type { createSpaceTools } from "./space-tools.mjs";
import type { createFocusTools } from "./focus-tools.mjs";

export interface CopilotEvent {
  type: string;
  data: Record<string, unknown>;
  id?: string;
  timestamp?: string;
  agentId?: string;
}

interface Account {
  accountId: string; host: string; login: string; label?: string;
  kind: "gitHub" | "gitHubEnterpriseCloud" | "entraEmu" | "entra" | "microsoft365Copilot";
  supportsInference: boolean; authSource?: string; derivedFrom?: string; active: boolean; switchable?: boolean;
  health?: "available" | "unavailable" | "warning" | "error"; statusMessage?: string;
}

export interface JoinedSession {
  readonly sessionId: string;
  readonly rpc?: InteractionRpc & {
    accounts?: {
      list?(params?: { refresh?: boolean }): Promise<Account[]>;
      getActive?(): Promise<{ account: Account | null; authInfo?: unknown }>;
      switchActive?(params: { accountId: string }): Promise<void>;
    };
    queue?: {
      pendingItems(): Promise<{ items: { id: string; kind: string; displayText: string; messageId?: string; source?: string }[]; steeringMessages?: string[] }>;
      updateText(options: { id: string; prompt: string; displayPrompt: string }): Promise<{ updated: boolean }>;
      removeAt(options: { id: string }): Promise<{ removed: boolean }>;
    };
    eventLog?: { tail(): Promise<{ cursor: string }> };
    history?: { rewind(options: { eventId: string; mode: "conversation" }): Promise<{ outcome: string; eventsRemoved?: number }> };
    plan?: { readSqlTodos?(): Promise<unknown> };
    tasks?: { list?(): Promise<unknown> };
    quota?: { get?(): Promise<unknown> };
    mcp?: { listConfigured?(): Promise<unknown> };
    lsp?: { list?(options: Record<string, never>): Promise<unknown> };
    skills?: { list?(): Promise<unknown> };
    extensions?: { list(): Promise<{ extensions: unknown[] }>; reload(): Promise<void> };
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
    mode?: {
      get?(): Promise<unknown>;
      set?(options: { mode: "interactive" | "plan" | "autopilot" }): Promise<{
        status?: string; modelChanged?: boolean; modeApplied?: boolean; confirmation?: unknown; warning?: string; message?: string;
      }>;
    };
    model?: {
      getCurrent(): Promise<{ modelId?: string; reasoningEffort?: string; contextTier?: string }>;
      list?(): Promise<{ list: unknown[] }>;
      switchTo?(options: {
        modelId: string; requireAvailable: boolean; runCompactionPreflight: boolean; deferIfModelChangeQueued: boolean;
        reasoningEffort?: string | null;
        contextTier?: "default" | "long_context";
      }): Promise<{ modelId?: string; deferred?: boolean; status?: string; confirmation?: unknown; persistenceError?: string; warning?: string }>;
    };
  };
  on(handler: (event: CopilotEvent) => void): () => void;
  send(options: { prompt: string; mode: "enqueue" | "immediate"; attachments?: { type: "blob"; data: string; mimeType: string; displayName?: string }[] }): Promise<string>;
  abort(): Promise<void>;
}

export interface BridgeOptions {
  session: JoinedSession;
  spaceTools?: ReturnType<typeof createSpaceTools>;
  focusTools?: ReturnType<typeof createFocusTools>;
  closeHost?: () => Promise<void>;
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
