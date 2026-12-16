import type { ContextAction, ContextTarget } from "./context-types.ts";
import type { AgentMode } from "../../../src/protocol.ts";
import type { PendingInteraction, InteractionResponse } from "../../../src/protocol/interaction-protocol.ts";
import type { UserNavigationActions } from "../features/timeline/navigation-model.ts";
import type { WorkspaceQuery, WorkspaceReply } from "../../../src/protocol/machine-workspace-protocol.ts";
import type { NavigationEntry } from "../../../src/protocol/navigation-protocol.ts";

export interface GlobalSessionResult {
  id: string; title: string; project: string; machine: string; status: string; statusTone: string; historyUpdatedAt?: string | undefined;
}

export interface ApplicationActions {
  focusRequest: import("../features/focus/client.ts").FocusClient;
  dispatchFocusPrompt: import("../features/focus/client.ts").FocusDispatch;
  openFocusSession(id: string, eventId?: string, keepTask?: boolean): void;
  selectFocusTask(id: string): void;
  setFocusTab(tab: "overview" | "session"): void;
  sessionCreations: import("../features/sessions/creating.ts").SessionCreations;
  messageControls: import("../features/messages/controller.ts").MessageControls;
  panels: import("../features/timeline/panel-services.ts").PanelServices;
  aliases: import("../features/sessions/inventory-aliases.tsx").InventoryAliases;
  notify(message: string): void;
  pwa: import("../features/pwa/platform.ts").BrowserPwa;
  closeSettings(): void;
  toggleSessionPin(): void;
  setSessionFilter(kind: "machine" | "tag" | "sort" | "age", value: string | undefined): void;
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
  machineRequest(id: string, query: WorkspaceQuery, signal?: AbortSignal): Promise<WorkspaceReply>;
  showSessions(): void;
  contextFor(target: Element | null): ContextTarget | null;
  contextAction(action: ContextAction, context: ContextTarget): void;
  showSelectedMenu(anchor: HTMLElement): void;
  saveAnnotations(event: Event): Promise<void>;
  reloadAnnotations(): Promise<void>;
  copy(value: unknown, label?: string, feedback?: (message: string) => void): Promise<unknown>;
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
  globalMessages(query: string, signal?: AbortSignal): Promise<NavigationEntry[]>;
  openGlobalMessage(sequence: number): void;
}
