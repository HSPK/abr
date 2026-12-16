import type { BridgeStore, BrowserSession, StoredCommand } from "./store.js";
import type { Session, Machine, SessionAnnotations, Command, CommandResult } from "../protocol.js";
import type { ConnectionDelivery } from "../protocol/connection-delivery.js";
import type { Favorites, FavoriteTarget, FavoriteChange } from "../protocol/favorites.js";
import type { InventoryAlias } from "../protocol/inventory-aliases.js";
import type { ProjectColor, ProjectColorMutation } from "../protocol/project-colors.js";
import type { ReadMarker, ReadMarkerMutation } from "../protocol/read-markers.js";
import type { SpaceAgentBinding, SpaceCreate, SpaceDoc, SpaceGrant, SpaceList, SpaceOpsRequest, SpaceSelection } from "../protocol/space-protocol.js";
import type { SpaceFence, SpaceOwnerAccess } from "./space-store.js";
import type { FocusAccess, FocusWrite, FocusResult } from "./focus-store.js";
import type { FocusBinding, FocusDoc } from "../protocol/focus-protocol.js";

export const MAX_REALTIME_BYTES = 32 * 1024 * 1024;
export interface RealtimeSnapshot {
  sessions: Session[];
  machines: Machine[];
  annotations: Record<string, SessionAnnotations>;
  readMarkers: Record<string, ReadMarker>;
  browserSessions: BrowserSession[];
  pendingBytes: number;
  favorites: Favorites;
  aliases: InventoryAlias[];
  projectColors: ProjectColor[];
}
export type MetadataChange = { kind: "session"; value: Session } | { kind: "machine"; value: Machine };
export interface CommandClaim { created: boolean; result: CommandResult }
export interface ResultPage { results: CommandResult[]; next?: string }
export interface ResultWrite { id: number; deadline: number; result: CommandResult }
export interface ResultWriteOutcome {
  id: number;
  result?: boolean;
  expired?: boolean;
  error?: { status: 503; message: string };
}
export interface StoreCalls {
  focusGet: { args: []; result: FocusDoc };
  focusReplay: { args: Parameters<FocusAccess["replay"]>; result: FocusDoc | undefined };
  focusWrite: { args: [action: FocusWrite, fence?: SpaceFence]; result: FocusResult };
  focusAgentRead: { args: [binding: FocusBinding, fence: SpaceFence]; result: FocusDoc };
  setReadMarker: { args: [mutation: ReadMarkerMutation]; result: ReadMarker | undefined };
  spaceList: { args: []; result: SpaceList };
  spaceCreate: { args: [input: SpaceCreate]; result: SpaceDoc };
  spaceGet: { args: [id: string]; result: SpaceDoc };
  spaceOperations: { args: [id: string, request: SpaceOpsRequest]; result: SpaceDoc };
  spaceGrant: { args: [id: string, grant: SpaceGrant, fence: SpaceFence]; result: { handoffId: string } };
  spaceRevoke: { args: [id: string, handoffId: string]; result: void };
  spaceAgentRead: { args: [binding: SpaceAgentBinding, fence: SpaceFence]; result: SpaceSelection };
  spaceAgentOperations: { args: [binding: SpaceAgentBinding, request: SpaceOpsRequest, fence: SpaceFence]; result: SpaceSelection };
  setAlias: { args: [value: InventoryAlias]; result: InventoryAlias | undefined };
  setProjectColor: { args: [input: ProjectColorMutation]; result: ProjectColor };
  setFavorite: { args: [target: FavoriteTarget, starred: boolean]; result: FavoriteChange };
  command: { args: [id: string]; result: StoredCommand | undefined };
  commandReceipt: { args: [id: string]; result: ReturnType<BridgeStore["commandReceipt"]> };
  claimCommand: { args: [command: Command, result: CommandResult]; result: CommandClaim };
  addCommand: { args: [command: Command, result: CommandResult]; result: void };
  setResult: { args: [result: CommandResult]; result: boolean };
  markUnconfirmed: { args: [ids: string[], reason: string]; result: void };
  resultPage: { args: [after: string]; result: ResultPage };
  connectionDelivery: { args: [id: string]; result: ReturnType<BridgeStore["connectionDelivery"]> };
  claimConnectionDelivery: { args: [fingerprint: string, receipt: ConnectionDelivery]; result: boolean };
  settleConnectionDelivery: { args: [receipt: ConnectionDelivery]; result: void };
  setAnnotations: { args: [id: string, value: SessionAnnotations]; result: SessionAnnotations | undefined };
  saveBrowserSession: { args: [hash: string, fingerprint: string, expiresAt: string]; result: void };
  revokeBrowserSession: { args: [hash: string]; result: void };
  flush: { args: []; result: void };
}
export type StoreCall = { [K in keyof StoreCalls]: { method: K; args: StoreCalls[K]["args"] } }[keyof StoreCalls];
export type ReceiptReadMethod = "command" | "commandReceipt" | "connectionDelivery" | "resultPage";
/** Only immutable receipt queries may bypass the durable writer queue. */
export function isReceiptRead(method: keyof StoreCalls): method is ReceiptReadMethod {
  return method === "command" || method === "commandReceipt" || method === "connectionDelivery" || method === "resultPage";
}
export class CommandConflictError extends Error {}
export class PendingInputError extends Error {}
type MaybePromise<T> = T | Promise<T>;
export type StoreAccess = Pick<BridgeStore, "getSession" | "sessions" | "annotations" | "readMarkers" | "machines" | "hasMachine" | "hasProject" |
  "onChange" | "notifyHistoryChanged" | "pendingPayloadBytes" | "validBrowserSession" | "persistenceStatus" | "favorites" | "aliases" | "projectColors"> & {
  [K in "command" | "commandReceipt" | "addCommand" | "setResult" | "connectionDelivery" | "claimConnectionDelivery" |
    "settleConnectionDelivery" | "setAnnotations" | "saveBrowserSession" | "revokeBrowserSession" | "setFavorite" | "setAlias" | "setReadMarker" | "setProjectColor"]:
    (...args: StoreCalls[K]["args"]) => MaybePromise<StoreCalls[K]["result"]>;
} & { space: SpaceOwnerAccess; focus: FocusAccess };
