import {
  MAX_SPACE_CHANGES, MAX_SPACE_LINKS, MAX_SPACE_NODES, validSpaceDecision, type SpaceDoc, type SpaceLink,
  type SpaceNode, type SpaceOpsRequest, type SpaceSelection,
} from "../protocol/space-protocol.js";

export class SpaceError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 429 | 503, message: string) { super(message); }
}
export type SpaceScope = { selected: Set<string>; owned: Set<string>; edges: Set<string>; since: number };
const visible = (scope: SpaceScope, id: string) => scope.selected.has(id) || scope.owned.has(id);
function forbidden(): never { throw new SpaceError(403, "Operation is outside this handoff."); }
function invalid(message: string): never { throw new SpaceError(400, message); }
function missing(): never { throw new SpaceError(409, "Space element no longer exists."); }
function conflict(): never { throw new SpaceError(409, "Space element ID already exists."); }

export function scopedSpace(doc: SpaceDoc, scope: SpaceScope): SpaceSelection {
  return {
    id: doc.id, revision: doc.revision,
    nodes: doc.nodes.filter(n => visible(scope, n.id)).map(node => {
      if (!node.frameId || visible(scope, node.frameId)) return node;
      const { frameId: _, ...rest } = node;
      return rest;
    }),
    links: doc.links.filter(link => visible(scope, link.from) && visible(scope, link.to)),
    changes: doc.changes.filter(change => change.revision > scope.since && change.nodeIds.every(id => visible(scope, id))),
  };
}

function validateGraph(nodes: Map<string, SpaceNode>, links: Map<string, SpaceLink>) {
  const resolved = new Set<string>();
  for (const start of nodes.values()) {
    let node = start;
    const path = new Set<string>();
    while (node.frameId && !resolved.has(node.id)) {
      if (path.has(node.id)) invalid("Frame nesting must be acyclic.");
      path.add(node.id);
      const parent = nodes.get(node.frameId);
      if (!parent || parent.kind !== "frame") invalid("Frame parent must exist and be a frame.");
      node = parent;
    }
    for (const id of path) resolved.add(id);
  }
  for (const link of links.values()) {
    if (link.from === link.to || !nodes.has(link.from) || !nodes.has(link.to)) invalid("Links require two distinct existing nodes.");
  }
}

export function applySpaceBatch(doc: SpaceDoc, request: SpaceOpsRequest, actor: string, scope: SpaceScope | undefined,
  validateSession: (id: string, generation: string) => void) {
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  const links = new Map(doc.links.map(link => [link.id, link]));
  const removed = new Set<string>(), changed = new Set<string>();
  const addedNodes = new Set<string>(), addedEdges = new Set<string>();
  const counts = new Map<string, number>();
  function validatePin(node: SpaceNode) {
    if (node.kind === "session") {
      if (!node.sessionId || !node.generation) invalid("Session pins require an exact session and generation.");
      validateSession(node.sessionId, node.generation);
    } else if (node.sessionId || node.generation) invalid("Only session pins can bind to sessions.");
  }
  function unlink(link: SpaceLink) {
    if (scope && !scope.edges.has(link.id)) forbidden();
    links.delete(link.id); removed.add(link.id); addedEdges.delete(link.id); scope?.edges.delete(link.id);
    changed.add(link.from); changed.add(link.to);
  }
  for (const op of request.operations) {
    counts.set(op.type, (counts.get(op.type) ?? 0) + 1);
    if (op.type === "add") {
      const node = op.node;
      if (scope && (!["note", "reference", "work"].includes(node.kind) || node.decisionAnswer !== undefined ||
          node.frameId && !visible(scope, node.frameId))) forbidden();
      if (nodes.has(node.id) || links.has(node.id)) conflict();
      validatePin(node);
      nodes.set(node.id, node); changed.add(node.id); addedNodes.add(node.id); scope?.owned.add(node.id);
    } else if (op.type === "update") {
      if (scope && (!visible(scope, op.id) || "decisionAnswer" in op.patch || (!scope.owned.has(op.id) &&
          Object.keys(op.patch).some(key => !["title", "body", "status", "next", "decisionOptions"].includes(key))) ||
          (op.patch.frameId && !visible(scope, op.patch.frameId)))) forbidden();
      const previous = nodes.get(op.id) ?? missing();
      if (scope && previous.decisionAnswer !== undefined && (op.patch.status === "decision" ||
          Object.keys(op.patch).some(key => !["status", "x", "y", "width", "height", "frameId", "collapsed"].includes(key)))) {
        throw new SpaceError(403, "The answered question is read-only. Add a new work item for another decision.");
      }
      if (scope && previous.status === "decision" && "status" in op.patch && op.patch.status !== "decision") {
        throw new SpaceError(403, "A decision requires a human to resolve it.");
      }
      const node = Object.fromEntries(Object.entries({ ...previous, ...op.patch }).filter(([, value]) => value != null)) as SpaceNode;
      if (!validSpaceDecision(node)) invalid("Only work cards can record decisions, and an answer must match an offered choice.");
      if ("sessionId" in op.patch || "generation" in op.patch) validatePin(node);
      nodes.set(node.id, node); changed.add(node.id);
    } else if (op.type === "remove") {
      if (scope && !scope.owned.has(op.id)) forbidden();
      const previous = nodes.get(op.id) ?? missing();
      if (scope && (previous.status === "decision" || previous.decisionAnswer !== undefined)) {
        throw new SpaceError(403, "Only a human can remove decisions or recorded answers.");
      }
      nodes.delete(op.id);
      removed.add(op.id); changed.add(op.id); addedNodes.delete(op.id); scope?.owned.delete(op.id);
      for (const link of links.values()) if (link.from === op.id || link.to === op.id) unlink(link);
      for (const child of nodes.values()) if (child.frameId === op.id) {
        if (scope) forbidden();
        const { frameId: _, ...unframed } = child;
        nodes.set(child.id, unframed); changed.add(child.id);
      }
    } else if (op.type === "link") {
      const link = op.link;
      if (scope && (!visible(scope, link.from) || !visible(scope, link.to))) forbidden();
      if (links.has(link.id) || nodes.has(link.id)) conflict();
      links.set(link.id, link); changed.add(link.from); changed.add(link.to); addedEdges.add(link.id); scope?.edges.add(link.id);
    } else {
      if (scope && !scope.edges.has(op.id)) forbidden();
      unlink(links.get(op.id) ?? missing());
    }
  }
  if (nodes.size > MAX_SPACE_NODES || links.size > MAX_SPACE_LINKS) throw new SpaceError(429, "Space element limit reached.");
  validateGraph(nodes, links);
  const change = {
    revision: doc.revision + 1, at: new Date().toISOString(), actor, nodeIds: [...changed],
    summary: [...counts].map(([type, count]) => `${type} ${count}`).join(", "),
  };
  return {
    doc: { ...doc, revision: change.revision, nodes: [...nodes.values()], links: [...links.values()],
      changes: [...doc.changes.slice(1 - MAX_SPACE_CHANGES), change] },
    removed, addedNodes, addedEdges,
  };
}
