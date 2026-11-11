import type { ContextAction, ContextTarget } from "./context-types.ts";
import type { PendingInteraction, InteractionResponse } from "../../../src/interaction-protocol.ts";
import type { UserNavigationActions } from "../features/timeline/navigation-model.ts";
import type { WorkspaceQuery, WorkspaceReply } from "../../../src/machine-workspace-protocol.ts";

export interface ApplicationActions {
  toggleSessionPin(): void;
  setSessionFilter(kind: "machine" | "tag", value: string | undefined): void;
  toggleFavorite(target: import("../../../src/favorites.ts").FavoriteTarget): Promise<void>;
  teamsConnection: import("../features/sessions/teams.tsx").TeamsConnection;
  sessionRestart: import("../features/sessions/restart.tsx").SessionRestart;
  sessionTools: import("../features/session-tools/controller.ts").SessionToolsController;
  sessionAvailable(id: string, generation?: string): boolean;
  images: import("../features/composer/images.ts").ImageDrafts;
  userNavigation: UserNavigationActions;
  selectSession(id: string): void;
  browseMachine(id: string): void;
  setMachineStatus(status: string | undefined): void;
  machineRequest(id: string, query: WorkspaceQuery, signal?: AbortSignal): Promise<WorkspaceReply>;
  showSessions(): void;
  contextFor(target: Element | null): ContextTarget;
  contextAction(action: ContextAction, context: ContextTarget): void;
  showSelectedMenu(anchor: HTMLElement): void;
  saveAnnotations(event: Event): Promise<void>;
  reloadAnnotations(): Promise<void>;
  copy(value: unknown, label?: string, feedback?: (message: string) => void): Promise<unknown>;
  openModel(): void;
  toggleUsage(): void;
  closeComposerPanel(): void;
  applyModel(modelId: string, reasoningEffort?: string | null): void;
  copyInspectorField(field: "workspace" | "session"): void;
  cancelInterrupt(): void;
  confirmInterrupt(): void;
  respondToInteraction(request: PendingInteraction, response: InteractionResponse): Promise<void>;
  refreshInteractions(): Promise<void>;
}
