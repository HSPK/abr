import { For, Show, createMemo, createRenderEffect } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { textHint } from "../../shared/text-hint.ts";
import { EmptyState, Icon } from "../../components/index.ts";
import { layoutTodoGraph, type TodoGroup, type TodoNode, type TodoProgress, type TodoRowInput } from "./todo-graph.ts";
import "./todos.css";

export function TodoStatusIcon(props: { status: string; progress: TodoProgress }) {
  const label = () => props.status.replaceAll("_", " ");
  return <span class="todo-status-icon" data-progress={props.progress} role="img" aria-label={label()}>
    <Show when={props.progress === "completed"}>
      <svg viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="8.5" class="todo-icon-fill" />
        <path d="M5.5 9.2 7.9 11.6 12.7 6.5" class="todo-icon-mark" />
      </svg>
    </Show>
    <Show when={props.progress === "running"}>
      <svg viewBox="0 0 18 18" class="todo-icon-spinner" aria-hidden="true">
        <circle cx="9" cy="9" r="7.2" class="todo-icon-track" />
        <path d="M9 1.8A7.2 7.2 0 0 1 15.6 11.9" class="todo-icon-arc" />
      </svg>
    </Show>
    <Show when={props.progress === "failed"}>
      <svg viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="8.5" class="todo-icon-fill" />
        <path d="M9 5.3v4.4M9 12.4v.4" class="todo-icon-mark" />
      </svg>
    </Show>
    <Show when={props.progress === "pending"}>
      <svg viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="7.2" class="todo-icon-track" />
      </svg>
    </Show>
  </span>;
}

function TodoItem(props: { node: TodoNode }) {
  const hasDescription = () => Boolean(props.node.description?.trim());
  return <Show when={hasDescription()} fallback={
    <div class="session-tool-row todo-item" data-todo-id={props.node.id} data-tool-status={props.node.status} data-progress={props.node.progress}>
      <div class="todo-item-row">
        <TodoStatusIcon status={props.node.status} progress={props.node.progress} />
        <span class="session-tool-label todo-item-label"><strong ref={textHint}>{props.node.title}</strong></span>
      </div>
    </div>
  }>
    <details class="session-tool-row todo-item todo-item-expandable" data-todo-id={props.node.id} data-tool-status={props.node.status} data-progress={props.node.progress}>
      <summary class="todo-item-row">
        <TodoStatusIcon status={props.node.status} progress={props.node.progress} />
        <span class="session-tool-label todo-item-label"><strong ref={textHint}>{props.node.title}</strong></span>
        <span class="todo-item-chevron" aria-hidden="true"><Icon name="chevron" /></span>
      </summary>
      <pre class="todo-item-description">{props.node.description}</pre>
    </details>
  </Show>;
}

export function TodoGraphList(props: { rows: readonly TodoRowInput[]; query: string }) {
  const filtered = createMemo(() => {
    const search = props.query.trim().toLowerCase();
    if (!search) return props.rows;
    return props.rows.filter(row =>
      `${row.title ?? ""} ${row.id ?? ""} ${row.status ?? ""} ${row.description ?? ""}`.toLowerCase().includes(search));
  });
  const [groups, setGroups] = createStore<TodoGroup[]>([]);
  createRenderEffect(() => setGroups(reconcile(layoutTodoGraph(filtered()), { key: "key" })));

  return <Show when={groups.length} fallback={<EmptyState message={props.query.trim() ? "No matching items" : "No plan reported"} />}>
    <div class="todo-graph" role="list" aria-label="Tasks">
      <div class="todo-graph-heading">Tasks</div>
      <For each={groups}>{group =>
        <div class="todo-group" role="listitem">
          <For each={group.stages}>{stage =>
            stage.kind === "single" ? (
              <div class="todo-stage todo-single-stage"
                data-rail={stage.rail}
                data-connector-in={stage.connectorIn ?? undefined}
                data-connector-out={stage.connectorOut?.tone ?? undefined}
                data-connector-kind={stage.connectorOut?.kind ?? undefined}>
                <TodoItem node={stage.node} />
              </div>
            ) : (
              <div class="todo-stage todo-parallel-stage"
                data-rail={stage.rail}
                data-incoming={stage.incoming?.kind ?? undefined}
                data-connector-in={stage.incoming?.tone ?? undefined}
                data-connector-out={stage.connectorOut ?? undefined}>
                <Show when={stage.incoming?.kind === "branch"}>
                  <span class="todo-branch-elbow" data-tone={stage.incoming?.tone} aria-hidden="true" />
                </Show>
                <div class="todo-parallel-card" role="group" aria-label="Parallel tasks">
                  <For each={stage.nodes}>{node => <TodoItem node={node} />}</For>
                </div>
              </div>
            )
          }</For>
        </div>
      }</For>
    </div>
  </Show>;
}
