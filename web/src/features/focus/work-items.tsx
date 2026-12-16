import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import type { FocusStatus, FocusTask, FocusWorkItem, FocusWorkItemInput } from "../../../../src/protocol/focus-protocol.ts";
import { Icon } from "../../components/icon.tsx";
import { commandId } from "../../shared/command-id.ts";
import type { FocusData } from "./document.ts";
import { SessionMention, useSessionIndex } from "./sessions.tsx";
import { StatusPill } from "./status.tsx";

function toInput(item: FocusWorkItem): FocusWorkItemInput {
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    note: item.note,
    ...(item.sessionId ? { sessionId: item.sessionId } : {}),
  };
}

export function WorkItemList(props: {
  task: FocusTask;
  data: FocusData;
  compact?: boolean;
  hideNotes?: boolean;
  hideAdd?: boolean;
  collapseDone?: boolean;
  omitSessionId?: string;
  openSession(sessionId: string): void;
}) {
  const sessions = useSessionIndex();
  const [editing, setEditing] = createSignal<{ id: string; field: "title" | "note" } | null>(null);
  const [draft, setDraft] = createSignal("");
  const [adding, setAdding] = createSignal(false);
  const [newTitle, setNewTitle] = createSignal("");
  const [newStatus, setNewStatus] = createSignal<FocusStatus>("todo");
  const [showDone, setShowDone] = createSignal(false);

  const currentTaskId = createMemo(() => props.task.id);
  createEffect(on(currentTaskId, () => {
    setEditing(null);
    setDraft("");
    setAdding(false);
    setNewTitle("");
    setNewStatus("todo");
    setShowDone(false);
  }, { defer: true }));

  const itemById = createMemo(() => new Map(props.task.items.map(i => [i.id, i])));
  const activeIds = createMemo(() => props.task.items.filter(i => i.status !== "done").map(i => i.id));
  const doneIds = createMemo(() => props.task.items.filter(i => i.status === "done").map(i => i.id));
  const visibleIds = createMemo(() => props.collapseDone ? activeIds() : [...activeIds(), ...doneIds()]);

  const counts = createMemo(() => {
    const items = props.task.items;
    let done = 0, doing = 0, planning = 0, blocked = 0;
    for (const i of items) {
      if (i.status === "done") done++;
      else if (i.status === "doing") doing++;
      else if (i.status === "planning") planning++;
      else if (i.status === "blocked" || i.status === "decision") blocked++;
    }
    return { total: items.length, done, doing, planning, blocked };
  });

  function commitItems(next: FocusWorkItemInput[]) {
    return props.data.commit([{ type: "update_task", taskId: props.task.id, patch: { items: next } }], props.data.doc().revision);
  }

  function updateItem(id: string, patch: Partial<Pick<FocusWorkItemInput, "title" | "status" | "note">>) {
    const next = props.task.items.map(item => item.id === id ? { ...toInput(item), ...patch } : toInput(item));
    void commitItems(next);
  }

  function removeItem(id: string) {
    const next = props.task.items.filter(item => item.id !== id).map(toInput);
    void commitItems(next);
  }

  function startEdit(item: FocusWorkItem, field: "title" | "note") {
    if (props.data.writing() || !props.data.loaded()) return;
    setEditing({ id: item.id, field });
    setDraft(field === "title" ? item.title : item.note);
  }

  async function saveEdit(item: FocusWorkItem, field: "title" | "note") {
    const active = editing();
    if (!active || active.id !== item.id || active.field !== field) return;
    setEditing(null);
    const value = draft().trim();
    if (field === "title") {
      if (!value || value === item.title) return;
      await commitItems(props.task.items.map(i => i.id === item.id ? { ...toInput(i), title: value } : toInput(i)));
    } else {
      if (value === item.note) return;
      await commitItems(props.task.items.map(i => i.id === item.id ? { ...toInput(i), note: value } : toInput(i)));
    }
  }

  async function addItem(e: Event) {
    e.preventDefault();
    const title = newTitle().trim();
    if (!title || props.data.writing()) return;
    const ok = await commitItems([
      ...props.task.items.map(toInput),
      { id: commandId(), title, status: newStatus(), note: "" },
    ]);
    if (ok) {
      setNewTitle("");
      if (props.compact) setAdding(false);
    }
  }

  return <section class="focus-work-items" data-compact={props.compact || undefined} aria-label="Task checklist">
    <Show when={!props.compact}>
      <header class="focus-assigned-header">
        <div class="focus-work-items-heading">
          <span class="focus-assigned-label">
            TODO<Show when={counts().total > 0}> · {counts().done}/{counts().total} done</Show>
          </span>
          <Show when={counts().doing > 0 || counts().planning > 0 || counts().blocked > 0}>
            <span class="focus-work-items-summary">
              <Show when={counts().doing > 0}><span>{counts().doing} doing</span></Show>
              <Show when={counts().planning > 0}><span>{counts().planning} plan</span></Show>
              <Show when={counts().blocked > 0}><span>{counts().blocked} attention</span></Show>
            </span>
          </Show>
        </div>
        <Show when={!adding()}>
          <button type="button" class="button compact focus-ghost-btn" onClick={() => setAdding(true)}>
            <Icon name="plus" /><span>Add item</span>
          </button>
        </Show>
      </header>
    </Show>

    <Show when={props.task.items.length > 0} fallback={
      <Show when={!props.compact && !adding()}>
        <p class="focus-note">No high-level tasks extracted yet. Add an item or let the Coordinator extract progress from linked conversations.</p>
      </Show>
    }>
      <div class="focus-work-item-list" role="list">
        <For each={visibleIds()}>{id => {
          const item = () => itemById().get(id);
          return <Show when={item()}>{current =>
            <div class="focus-work-item" role="listitem" data-status={current().status}>
              <StatusPill
                status={current().status}
                compact
                disabled={props.data.writing() || !props.data.loaded()}
                ariaLabel={`Status for ${current().title}`}
                onChange={status => updateItem(id, { status })}
              />
              <div class="focus-work-item-main">
                <Show when={editing()?.id === id && editing()?.field === "title"} fallback={
                  <div class="focus-work-item-title-row">
                    <button type="button" class="focus-work-item-title"
                      data-done={current().status === "done" || undefined}
                      onClick={() => startEdit(current(), "title")}>
                      {current().title}
                    </button>
                    <Show when={current().sessionId && current().sessionId !== props.omitSessionId ? current().sessionId : undefined}>{sid =>
                      <Show when={sessions().has(sid())}>
                        <SessionMention sessionId={sid()} onClick={() => props.openSession(sid())} />
                      </Show>
                    }</Show>
                  </div>
                }>
                  <input class="focus-work-item-input" aria-label="Edit task item title" maxLength={256}
                    ref={el => queueMicrotask(() => { el.focus(); el.select(); })}
                    value={draft()}
                    onInput={e => setDraft(e.currentTarget.value)}
                    onBlur={() => void saveEdit(current(), "title")}
                    onKeyDown={e => {
                      if (e.key === "Enter") { e.preventDefault(); void saveEdit(current(), "title"); }
                      else if (e.key === "Escape") { e.preventDefault(); setEditing(null); }
                    }} />
                </Show>

                <Show when={!props.hideNotes}>
                  <Show when={editing()?.id === id && editing()?.field === "note"} fallback={
                    <Show when={current().note.trim()}>
                      <div class="focus-work-item-meta">
                        <button type="button" class="focus-work-item-note" onClick={() => startEdit(current(), "note")}>
                          {current().note}
                        </button>
                      </div>
                    </Show>
                  }>
                    <input class="focus-work-item-note-input" aria-label="Edit task item note" maxLength={512}
                      placeholder="Add concise progress note…"
                      ref={el => queueMicrotask(() => el.focus())}
                      value={draft()}
                      onInput={e => setDraft(e.currentTarget.value)}
                      onBlur={() => void saveEdit(current(), "note")}
                      onKeyDown={e => {
                        if (e.key === "Enter") { e.preventDefault(); void saveEdit(current(), "note"); }
                        else if (e.key === "Escape") { e.preventDefault(); setEditing(null); }
                      }} />
                  </Show>
                </Show>
              </div>
              <div class="focus-work-item-actions">
                <Show when={!current().note.trim() && !props.compact}>
                  <button type="button" class="button icon-button focus-subtle-icon" aria-label={`Add note to ${current().title}`} title="Add note"
                    onClick={() => startEdit(current(), "note")}>
                    <Icon name="edit" />
                  </button>
                </Show>
                <button type="button" class="button icon-button focus-subtle-icon" aria-label={`Remove ${current().title}`} title="Remove item"
                  onClick={() => removeItem(id)}>
                  <Icon name="close" />
                </button>
              </div>
            </div>
          }</Show>;
        }}</For>
      </div>
      <Show when={props.collapseDone && doneIds().length > 0}>
        <button type="button" class="focus-work-done-toggle" aria-expanded={showDone()} onClick={() => setShowDone(v => !v)}>
          <span class="focus-toggle-chevron" data-expanded={showDone()} aria-hidden="true"><Icon name="chevron" /></span>
          <span>{doneIds().length} done</span>
        </button>
        <Show when={showDone()}>
          <div class="focus-work-item-list" role="list">
            <For each={doneIds()}>{id => {
              const item = () => itemById().get(id);
              return <Show when={item()}>{current =>
                <div class="focus-work-item" role="listitem" data-status={current().status}>
                  <StatusPill
                    status={current().status}
                    compact
                    disabled={props.data.writing() || !props.data.loaded()}
                    ariaLabel={`Status for ${current().title}`}
                    onChange={status => updateItem(id, { status })}
                  />
                  <div class="focus-work-item-main">
                    <div class="focus-work-item-title-row">
                      <button type="button" class="focus-work-item-title" data-done="true" onClick={() => startEdit(current(), "title")}>
                        {current().title}
                      </button>
                      <Show when={current().sessionId && current().sessionId !== props.omitSessionId ? current().sessionId : undefined}>{sid =>
                        <Show when={sessions().has(sid())}>
                          <SessionMention sessionId={sid()} onClick={() => props.openSession(sid())} />
                        </Show>
                      }</Show>
                    </div>
                  </div>
                  <div class="focus-work-item-actions">
                    <button type="button" class="button icon-button focus-subtle-icon" aria-label={`Remove ${current().title}`} title="Remove item"
                      onClick={() => removeItem(id)}>
                      <Icon name="close" />
                    </button>
                  </div>
                </div>
              }</Show>;
            }}</For>
          </div>
        </Show>
      </Show>
    </Show>

    <Show when={adding()}>
      <form class="focus-work-item-add" onSubmit={e => void addItem(e)}>
        <StatusPill status={newStatus()} compact ariaLabel="New item status" onChange={setNewStatus} />
        <input class="focus-work-item-add-input" aria-label="New task item" maxLength={256}
          placeholder="Add a high-level task item…"
          ref={el => queueMicrotask(() => el.focus())}
          value={newTitle()}
          onInput={e => setNewTitle(e.currentTarget.value)}
          onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); setAdding(false); setNewTitle(""); } }} />
        <button type="submit" class="button primary compact" disabled={!newTitle().trim() || props.data.writing()}>Add</button>
        <button type="button" class="button compact focus-ghost-btn" onClick={() => { setAdding(false); setNewTitle(""); }}>Cancel</button>
      </form>
    </Show>

    <Show when={props.compact && !props.hideAdd && !adding()}>
      <button type="button" class="focus-work-item-inline-add" onClick={() => setAdding(true)}>
        <Icon name="plus" /><span>Add item</span>
      </button>
    </Show>
  </section>;
}
