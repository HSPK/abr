import type { ContextAction, ContextTarget } from "./context-types.ts";
import type { AgentMode } from "../../../src/protocol.ts";
import type { PendingInteraction, InteractionResponse } from "../../../src/protocol/interaction-protocol.ts";
import type { UserNavigationActions } from "../features/timeline/navigation-model.ts";
import type { WorkspaceQuery, WorkspaceReply } from "../../../src/protocol/machine-workspace-protocol.ts";
import type { NavigationEntry } from "../../../src/protocol/navigation-protocol.ts";
import type { ModelOption } from "./state.ts";
import type { machineModelSource } from "../features/composer/model-catalog.ts";

export interface GlobalSessionResult {
  id: string; title: string; project: string; machine: string; status: string; statusTone: string; historyUpdatedAt?: string | undefined;
}

export interface ApplicationActions {
  openProject(id: string, issueId?: number): void;
  setProjectColor(input: import("../../../src/protocol/project-colors.ts").ProjectColorMutation): Promise<void>;
  setMessagePinned(pin: import("../features/timeline/message-pins.ts").MessagePin, pinned: boolean): void;
  projectRequest: ReturnType<typeof import("../features/projects/client.ts").createProjectRequest>;
  updateRequest: import("../features/settings/updates.ts").UpdateRequest;
  sessionCreations: import("../features/sessions/creating.ts").SessionCreations;
  conversations: import("../features/sessions/conversation-drafts.ts").ConversationDrafts;
  issueAgent: ReturnType<typeof import("./issue-agent.ts").createIssueAgent>;
  messageControls: import("../features/messages/controller.ts").MessageControls;
  interrupt(target: import("./runtime-state.ts").SessionTarget): Promise<void>;
  aliases: import("../features/sessions/inventory-aliases.tsx").InventoryAliases;
  notify(message: string): void;
  pwa: import("../features/pwa/platform.ts").BrowserPwa;
  closeSettings(): void;
  toggleSessionPin(): void;
  openWorkspace(page: import("./state.ts").WorkspacePage): boolean;
  showSidebar(): void;
  setSessionFilter(kind: "machine" | "tag" | "sort" | "age" | "status" | "starred" | "reset", value?: string): void;
  toggleFavorite(target: import("../../../src/protocol/favorites.ts").FavoriteTarget): Promise<void>;
  teamsConnection: import("../features/sessions/teams.tsx").TeamsConnection;
  sessionUserSwitch: import("../features/sessions/user-switch.tsx").SessionUserSwitch;
  sessionTools: import("../features/session-tools/controller.ts").SessionToolsController;
  sessionAvailable(id: string, generation?: string): boolean;
  images: import("../features/composer/images.ts").ImageDrafts;
  userNavigation: UserNavigationActions;
  selectSession(id: string): void;
  markSessionRead(target: { id: string; generation: string }, automatic?: boolean): void;
  browseMachine(id: string): void;
  setMachineStatus(status: string | undefined): void;
  machineRequest(id: string, query: WorkspaceQuery & { issueId?: number | undefined }, signal?: AbortSignal): Promise<WorkspaceReply>;
  machineModelSource(id: string): ReturnType<typeof machineModelSource>;
  machineModels(source: ReturnType<typeof machineModelSource>["source"], cached: ModelOption[], signal: AbortSignal): Promise<ModelOption[]>;
  showSessions(): void;
  contextFor(target: Element | null): ContextTarget | null;
  contextAction(action: ContextAction, context: ContextTarget): void | Promise<boolean>;
  showSelectedMenu(anchor: HTMLElement): void;
  beginTitleEdit(id: string): ((name: string) => Promise<void>) | undefined;
  saveAnnotations(event: Event): Promise<void>;
  reloadAnnotations(): Promise<void>;
  copy(value: unknown, onError?: (message: string) => void): Promise<boolean>;
  openMode(): void;
  openModel(): void;
  toggleUsage(): void;
  closeComposerPanel(): void;
  applyMode(mode: AgentMode): void;
  applyModel(modelId: string, reasoningEffort?: string | null, contextTier?: "default" | "long_context"): void;
  copyInspectorField(field: "workspace" | "session" | "launch", attach?: string): void;
  respondToInteraction(request: PendingInteraction, response: InteractionResponse): Promise<void>;
  refreshInteractions(): Promise<void>;
  globalSessions(query: string): GlobalSessionResult[];
  cachedGlobalMessages(query: string): NavigationEntry[] | undefined;
  globalMessages(query: string, signal?: AbortSignal): Promise<NavigationEntry[]>;
  openGlobalMessage(sequence: number): void;
}
