import type { InspectionSnapshot } from "../../../../src/protocol/session-inspection-protocol.ts";

export type TodoRowInput = Extract<InspectionSnapshot, { kind: "todos" }>["rows"][number];
export type TodoProgress = "completed" | "running" | "failed" | "pending";
export type TodoConnectorTone = "completed" | "pending";
export type TodoRail = 0 | 1 | 2;

export interface TodoNode {
  key: string;
  id: string;
  title: string;
  status: string;
  progress: TodoProgress;
  description?: string | undefined;
  dependsOn: string[];
  order: number;
}

export interface TodoConnector {
  kind: "straight" | "branch";
  tone: TodoConnectorTone;
}

export interface TodoSingleStage {
  kind: "single";
  key: string;
  node: TodoNode;
  rail: TodoRail;
  connectorIn: TodoConnectorTone | null;
  connectorOut: TodoConnector | null;
}

export interface TodoParallelStage {
  kind: "parallel";
  key: string;
  nodes: TodoNode[];
  rail: TodoRail;
  incoming: TodoConnector | null;
  connectorOut: TodoConnectorTone | null;
}

export type TodoStage = TodoSingleStage | TodoParallelStage;

export interface TodoGroup {
  key: string;
  stages: TodoStage[];
}

export function todoProgress(status?: string): TodoProgress {
  const value = (status ?? "unknown").toLowerCase().replaceAll(/[\s-]+/g, "_");
  if (["done", "completed", "complete", "succeeded", "success"].includes(value)) return "completed";
  if (["running", "in_progress", "starting"].includes(value)) return "running";
  if (["failed", "error", "blocked"].includes(value)) return "failed";
  return "pending";
}

function allCompleted(nodes: readonly TodoNode[]): boolean {
  return nodes.length > 0 && nodes.every(node => node.progress === "completed");
}

function edgeTone(upper: readonly TodoNode[], lower: readonly TodoNode[]): TodoConnectorTone {
  return allCompleted(upper) && allCompleted(lower) ? "completed" : "pending";
}

export function layoutTodoGraph(rows: readonly TodoRowInput[]): TodoGroup[] {
  if (!rows.length) return [];
  const nodes: TodoNode[] = rows.map((row, order) => {
    const id = row.id?.trim() || `row-${order}`;
    return {
      key: `todo:${id}`,
      id,
      title: row.title?.trim() || row.id?.trim() || "Untitled TODO",
      status: row.status ?? "unknown",
      progress: todoProgress(row.status),
      description: row.description,
      dependsOn: [],
      order,
    };
  });

  const byId = new Map<string, TodoNode>();
  for (const node of nodes) {
    if (!byId.has(node.id)) byId.set(node.id, node);
  }

  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const neighbors = new Map<string, Set<string>>();
  for (const node of nodes) {
    parents.set(node.id, []);
    children.set(node.id, []);
    neighbors.set(node.id, new Set());
  }

  for (let index = 0; index < rows.length; index++) {
    const node = nodes[index]!;
    if (byId.get(node.id) !== node) continue;
    const rawDeps = rows[index]?.dependsOn ?? [];
    const seen = new Set<string>();
    for (const raw of rawDeps) {
      const dep = raw.trim();
      if (!dep || dep === node.id || seen.has(dep) || !byId.has(dep)) continue;
      seen.add(dep);
      node.dependsOn.push(dep);
      parents.get(node.id)!.push(dep);
      children.get(dep)!.push(node.id);
      neighbors.get(node.id)!.add(dep);
      neighbors.get(dep)!.add(node.id);
    }
  }

  // Group into weakly connected components while keeping original creation order.
  const visited = new Set<string>();
  const components: TodoNode[][] = [];
  for (const node of nodes) {
    if (byId.get(node.id) !== node) {
      components.push([node]);
      continue;
    }
    if (visited.has(node.id)) continue;
    const component: TodoNode[] = [];
    const queue = [node.id];
    visited.add(node.id);
    while (queue.length) {
      const current = queue.shift()!;
      component.push(byId.get(current)!);
      for (const next of neighbors.get(current) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    component.sort((left, right) => left.order - right.order);
    components.push(component);
  }
  components.sort((left, right) => left[0]!.order - right[0]!.order);

  return components.map(component => {
    if (component.length === 1) {
      const only = component[0]!;
      return {
        key: `group:${only.key}`,
        stages: [{ kind: "single", key: only.key, node: only, rail: 0, connectorIn: null, connectorOut: null }],
      };
    }

    // Compute longest-path topological layers (Kahn's algorithm with safe cycle fallback).
    const inDegree = new Map<string, number>();
    const depth = new Map<string, number>();
    for (const node of component) {
      inDegree.set(node.id, parents.get(node.id)?.length ?? 0);
      depth.set(node.id, 0);
    }
    const ready = component.filter(node => (inDegree.get(node.id) ?? 0) === 0);
    const ordered: TodoNode[] = [];
    while (ready.length) {
      ready.sort((left, right) => left.order - right.order);
      const current = ready.shift()!;
      ordered.push(current);
      const currentDepth = depth.get(current.id) ?? 0;
      for (const childId of children.get(current.id) ?? []) {
        depth.set(childId, Math.max(depth.get(childId) ?? 0, currentDepth + 1));
        const remaining = (inDegree.get(childId) ?? 1) - 1;
        inDegree.set(childId, remaining);
        if (remaining === 0) ready.push(byId.get(childId)!);
      }
    }
    if (ordered.length < component.length) {
      const placed = new Set(ordered.map(node => node.id));
      const fallbackDepth = ordered.reduce((max, node) => Math.max(max, depth.get(node.id) ?? 0), -1) + 1;
      for (const node of component) {
        if (!placed.has(node.id)) depth.set(node.id, fallbackDepth);
      }
    }

    const layerMap = new Map<number, TodoNode[]>();
    for (const node of component) {
      const level = depth.get(node.id) ?? 0;
      let bucket = layerMap.get(level);
      if (!bucket) { bucket = []; layerMap.set(level, bucket); }
      bucket.push(node);
    }
    const layers = [...layerMap.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, items]) => items.sort((left, right) => left.order - right.order));

    let currentRail = 0 as TodoRail;
    const stages: TodoStage[] = [];
    for (let index = 0; index < layers.length; index++) {
      const layer = layers[index]!;
      const prevLayer = index > 0 ? layers[index - 1] : undefined;
      const nextLayer = index + 1 < layers.length ? layers[index + 1] : undefined;
      const inTone = prevLayer ? edgeTone(prevLayer, layer) : null;
      const outTone = nextLayer ? edgeTone(layer, nextLayer) : null;
      const rail: TodoRail = currentRail;

      if (layer.length === 1) {
        const node = layer[0]!;
        const connectorOut: TodoConnector | null = outTone
          ? { kind: nextLayer!.length > 1 && rail === 0 ? "branch" : "straight", tone: outTone }
          : null;
        stages.push({
          kind: "single",
          key: node.key,
          node,
          rail,
          connectorIn: inTone,
          connectorOut,
        });
      } else {
        const branched: boolean = Boolean(prevLayer) && rail === 0;
        const incoming: TodoConnector | null = inTone
          ? { kind: branched ? "branch" : "straight", tone: inTone }
          : null;
        const cardRail: TodoRail = branched ? 2 : rail === 0 ? 1 : rail;
        stages.push({
          kind: "parallel",
          key: `parallel:${layer.map(item => item.id).join(",")}`,
          nodes: layer,
          rail: cardRail,
          incoming,
          connectorOut: outTone,
        });
        currentRail = cardRail;
      }
    }

    return { key: `group:${component[0]!.key}`, stages };
  });
}
