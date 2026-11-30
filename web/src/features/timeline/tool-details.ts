import { projectTimeline, type TimelineEntry, type TimelineItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { ToolDetailResponse } from "./types.ts";
import { cancelled } from "./history-validation.ts";

const encode = encodeURIComponent;

export function openTool(this: TimelineController, item: TimelineItem, force = false, load = false) {
  if (!this.visible && !this.panelActive) { this.render.closeToolDialog(false); return; }
  if (!this.session || item.event.sessionId !== this.session.id) {
    this.render.closeToolDialog(false);
    this.onError(new Error("This task belongs to a different session."));
    return;
  }
  this.detailAgentKey = item.agentTask?.key ?? null;
  if (!item.tool) {
    this.detailKey = null;
    this.detailBase = item;
    this.detailEvents.clear();
    this.refreshToolDialog();
    return;
  }
  const key = this.callKey(item.event);
  if (key !== this.detailKey) {
    this.detailKey = key;
    this.detailBase = { ...item, toolRevision: item.toolRevision ?? item.sourceRevision ?? item.revision };
    this.detailEvents.replace([...this.window.entries, ...this.toolUpdates.values()].filter((entry) =>
      ["tool.execution_start", "tool.execution_complete"].includes(entry.event.type) && this.callKey(entry.event) === key));
  }
  const source = this.refreshToolDialog();
  if (source && load) this.loadTool(source, force || this.toolDetails.peek(key)?.tool?.detailsCaptured === false);
}

export function closeTool(this: TimelineController) {
  this.detailKey = null;
  this.detailBase = null;
  this.detailAgentKey = null;
  this.detailEvents.clear();
}

export function observeSubagentToolEvents(this: TimelineController, entries: readonly TimelineEntry[]) {
  if (!this.detailKey || !entries.length) return;
  const updates = entries.filter(item =>
    ["tool.execution_start", "tool.execution_complete"].includes(item.event.type) && this.callKey(item.event) === this.detailKey);
  if (!updates.length) return;
  this.detailEvents.merge(updates);
  const detail = this.refreshToolDialog();
  if (detail) this.loadTool(detail);
}

export function refreshToolDialog(this: TimelineController) {
  if ((!this.visible && !this.panelActive) || !this.detailBase || !this.render.selectedTool()) return null;
  const agentTask = this.detailAgentKey ? this.agents.records.get(this.detailAgentKey) ?? this.detailBase.agentTask : undefined;
  if (!this.detailBase.tool) {
    const source = { ...this.detailBase, agentTask, revision: `agent:${agentTask?.key}:${agentTask?.version}` };
    this.render.updateToolDialog(source);
    return source;
  }
  const current = projectTimeline(this.detailEvents.entries, {
    mergeConnectionGenerations: this.session?.adapter === "extension",
    agents: this.agents,
    collapseSubagentChildren: false,
  }).find((item) => item.tool && this.callKey(item.event) === this.detailKey) ?? this.detailBase;
  const spawnedAgents = this.detailBase.spawnedAgents?.map((agent) => this.agents.records.get(agent.key) ?? agent);
  const source = {
    ...current, agentTask, spawnedAgents,
    revision: `${current.revision}:tasks-${agentTask?.version ?? spawnedAgents?.map((agent) => agent.version).join(",") ?? ""}`,
  };
  this.detailBase = source;
  this.render.updateToolDialog(this.decorate(source, true));
  return source;
}

export function loadTool(this: TimelineController, item: TimelineItem, force = false) {
  if ((!this.visible && !this.panelActive) || !this.session || !item.tool || !this.render.toolDataVisible() || this.render.selectedTool()?.key !== item.key) return;
  if (this.sourcePending) { this.notify("Native history is refreshing. Retry details when the reading window is ready."); return; }
  const key = this.callKey(item.event);
  const tool = item.tool;
  const revision = item.toolRevision ?? item.sourceRevision ?? item.revision;
  const cached = this.toolDetails.get(key);
  if (!force && cached?.revision === revision) return;
  if (this.pendingDetails.has(`tool:${key}`)) { this.toolRefresh.set(`tool:${key}`, item); return; }
  const stamp = ++this.viewRevision;
  this.toolDetails.set(key, { revision, loading: true, version: stamp });
  this.queueDetail(`tool:${key}`, async () => {
    if (!this.render.toolDataVisible() || this.render.selectedTool()?.key !== item.key) { this.toolDetails.delete(key); return; }
    const version = this.version;
    try {
      const agent = tool.agentId ? `&agentId=${encode(tool.agentId)}` : "";
      const anchor = this.rangedHistory && ["tool.execution_start", "tool.execution_complete"].includes(item.event.type)
        ? `&eventId=${encode(item.event.id)}` : "";
      const result = await this.request<ToolDetailResponse>(this.path(`tool-calls/${encode(tool.toolCallId!)}?detail=true${agent}${anchor}${this.scope()}`), { signal: this.signal() });
      if (!this.active(version)) return;
      if (!result) throw new Error("Invalid tool detail response");
      this.acceptSource(result);
      if (!["found", "missing", "unavailable"].includes(result.status) || (result.tool && result.tool.toolCallId !== tool.toolCallId)) throw new Error("Invalid tool detail response");
      this.toolDetails.set(key, { revision, tool: result.tool ?? {}, error: result.status === "found" && result.tool ? undefined : result.error ?? "No recorded tool details are available.", loading: false, version: ++this.viewRevision });
    } catch (error) {
      if (!this.active(version) || cancelled(error)) return;
      this.toolDetails.set(key, { revision, tool: {}, error: "Could not load tool details. Use Retry details to try again.", loading: false, version: ++this.viewRevision });
      this.onError(error, { handledLocally: true });
    } finally {
      if (this.active(version)) this.refreshToolDialog();
    }
  });
  this.refreshToolDialog();
}

export function queueDetail(this: TimelineController, key: string, run: () => Promise<void>) {
  if (this.pendingDetails.has(key)) return;
  this.pendingDetails.set(key, true);
  this.detailQueue.push({ key, run, version: this.version });
  this.drainDetails();
}

export function drainDetails(this: TimelineController) {
  if (!this.visible && !this.panelActive) return;
  while (this.detailActive < 4 && this.detailQueue.length) {
    const task = this.detailQueue.shift()!;
    if (task.version !== this.version) { this.pendingDetails.delete(task.key); continue; }
    this.detailActive++;
    void task.run().catch((error) => { if (this.active(task.version) && !cancelled(error)) this.onError(error); }).finally(() => {
      this.detailActive--;
      if (task.version === this.version) this.pendingDetails.delete(task.key);
      if (task.version === this.version && this.toolRefresh.has(task.key)) {
        const item = this.toolRefresh.get(task.key)!;
        this.toolRefresh.delete(task.key);
        this.loadTool(item);
      }
      if (task.version === this.version) this.messageRecovery.refresh();
      this.drainDetails();
    });
  }
}
