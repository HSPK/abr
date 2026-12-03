import type { SpaceNode, SpaceOp } from "../../../../src/protocol/space-protocol.ts";
import type { view } from "../../app/state.ts";
import type { Point, Rect } from "./geometry.ts";
import { commandId } from "../../shared/command-id.ts";

export type LiveSession = (typeof view)["spaces"]["sessions"][number];
export type Commit = (ops: SpaceOp[], revision?: number) => Promise<boolean>;
export type NodeKind = SpaceNode["kind"];
export type CreateSite = { point: Point; frameId?: string };
export type CanvasControls = {
  center(): Point; bounds(): Rect; fit(): void; focus(ids: string[]): void; reveal(id: string): void;
  openCreate(anchor: HTMLElement): void; focusItem(id?: string): void; focusBody(id: string): void; revealTitle(id: string): void;
};
export const kindLabel: Record<NodeKind, string> = { note: "Note", work: "Work item", frame: "Frame", session: "Session", reference: "Reference" };
export const kindIcon: Record<NodeKind, string> = { note: "edit", work: "check", frame: "grid", session: "messages", reference: "file" };
export const workStatuses = [
  { value: "todo", label: "To do", icon: "clock" }, { value: "doing", label: "Doing", icon: "working" },
  { value: "decision", label: "Needs decision", icon: "messages" }, { value: "done", label: "Done", icon: "check" },
] as const;
export function exactSession(node: SpaceNode, sessions: readonly LiveSession[]) {
  return node.sessionId && node.generation ? sessions.find(s => s.id === node.sessionId && s.generation === node.generation) : undefined;
}
export function newNode(kind: NodeKind, center: Point): SpaceNode {
  const width = kind === "frame" ? 620 : kind === "session" ? 400 : 284;
  const height = kind === "frame" ? 380 : kind === "session" ? 412 : kind === "work" ? 224 : 166;
  return { id: commandId(), kind, title: "", body: "", x: Math.round(center.x - width / 2), y: Math.round(center.y - height / 2),
    width, height, ...(kind === "work" ? { status: "todo" as const } : {}), ...(kind === "session" ? { collapsed: true } : {}) };
}
