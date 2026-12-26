import type { BridgeStore, BrowserSession, StoredCommand } from "./store.js";
import type { Session, Machine, SessionAnnotations, Command, CommandResult } from "../protocol.js";
import type { ConnectionDelivery } from "../protocol/connection-delivery.js";
import type { Favorites, FavoriteTarget, FavoriteChange } from "../protocol/favorites.js";
import type { InventoryAlias } from "../protocol/inventory-aliases.js";
import type { ProjectColor, ProjectColorMutation } from "../protocol/project-colors.js";
import type { ReadMarker, ReadMarkerMutation } from "../protocol/read-markers.js";
import type { MessagePins, MessagePinMutation } from "../protocol/message-pins.js";
import type { IssueSessionLink, Project, ProjectTarget } from "../protocol/projects.js";
import type { ProjectRead, ProjectReadReply } from "../protocol/project-context.js";

export const MAX_REALTIME_BYTES = 32 * 1024 * 1024;
export interface RealtimeSnapshot {
  sessions: Session[];
  machines: Machine[];
  annotations: Record<string, SessionAnnotations>;
  readMarkers: Record<string, ReadMarker>;
  messagePins: MessagePins[];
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
  pendingTeams: { args: []; result: ReturnType<BridgeStore["pendingTeams"]> };
  enqueueTeams: { args: [pending: Parameters<BridgeStore["enqueueTeams"]>[0]]; result: ReturnType<BridgeStore["enqueueTeams"]> };
  finishTeams: { args: [id: string]; result: void };
  addInbox: { args: Parameters<BridgeStore["addInbox"]>; result: boolean };
  inbox: { args: Parameters<BridgeStore["inbox"]>; result: ReturnType<BridgeStore["inbox"]> };
  changeInbox: { args: Parameters<BridgeStore["changeInbox"]>; result: boolean };
  getProject: { args: [target: ProjectTarget]; result: Project };
  syncProject: { args: Parameters<BridgeStore["syncProject"]>; result: ReturnType<BridgeStore["syncProject"]> };
  patchProject: { args: Parameters<BridgeStore["patchProject"]>; result: ReturnType<BridgeStore["patchProject"]> };
  readProject: { args: [input: ProjectRead]; result: ProjectReadReply | undefined };
  linkIssueSession: { args: [link: IssueSessionLink]; result: ReturnType<BridgeStore["linkIssueSession"]> };
  setProject: { args: [project: Project]; result: Project | undefined };
  setProjectFile: { args: [file: string]; result: Project | undefined };
  setReadMarker: { args: [mutation: ReadMarkerMutation]; result: ReadMarker | undefined };
  setMessagePin: { args: [mutation: MessagePinMutation]; result: MessagePins | undefined };
  setAlias: { args: [value: InventoryAlias]; result: InventoryAlias | undefined };
  setProjectColor: { args: [input: ProjectColorMutation]; result: ProjectColor };
  setFavorite: { args: [target: FavoriteTarget, starred: boolean]; result: FavoriteChange };
  command: { args: [id: string]; result: StoredCommand | undefined };
  commandReceipt: { args: [id: string]; result: ReturnType<BridgeStore["commandReceipt"]> };
  claimCommand: { args: [command: Command, result: CommandResult]; result: CommandClaim };
  claimPermission: { args: Parameters<BridgeStore["claimPermission"]>; result: boolean };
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
export type StoreAccess = Pick<BridgeStore, "getSession" | "sessions" | "sessionName" | "annotations" | "readMarkers" | "machines" | "hasMachine" | "hasProject" |
  "onChange" | "notifyHistoryChanged" | "pendingPayloadBytes" | "validBrowserSession" | "persistenceStatus" | "favorites" | "aliases" | "projectColors" | "messagePins"> & {
  [K in "addInbox" | "inbox" | "changeInbox" | "getProject" | "syncProject" | "patchProject" | "readProject" | "setProject" | "linkIssueSession" | "command" | "commandReceipt" | "addCommand" | "setResult" | "connectionDelivery" | "claimConnectionDelivery" |
    "settleConnectionDelivery" | "pendingTeams" | "enqueueTeams" | "finishTeams" | "setAnnotations" | "saveBrowserSession" | "revokeBrowserSession" | "setFavorite" | "setAlias" | "setReadMarker" | "setProjectColor" | "setMessagePin"]:
    (...args: StoreCalls[K]["args"]) => MaybePromise<StoreCalls[K]["result"]>;
};
