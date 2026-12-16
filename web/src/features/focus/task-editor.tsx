import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import type { FocusSessionLink, FocusStatus, FocusTask } from "../../../../src/protocol/focus-protocol.ts";
import { Icon } from "../../components/icon.tsx";
import type { FocusData } from "./document.ts";
import { FocusMarkdown } from "./markdown.tsx";
import { compareFocusSessions, FocusSessionDot, useSessionIndex } from "./sessions.tsx";
import { Collaboration } from "./collaboration.tsx";
import { StatusPill } from "./status.tsx";
import { WorkItemList } from "./work-items.tsx";

type EditableField = "title" | "progressNote" | "nextStep" | "context";

function shortDir(cwd: string) {
  const parts = cwd.replace(/\/+$/, "").split("/").filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

function shortTime(iso: string) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : "";
}

export function TaskEditor(props: {
  task: FocusTask;
  data: FocusData;
  confirmDeleteRevision?: number | undefined;
  clearConfirmDelete?: () => void;
  openLink(link: FocusSessionLink): void;
  openSession(id: string, ref?: string): void;
  selectTask(id: string): void;
  onNewSession(): void;
  onLinkSession(): void;
  removed(): void;
}) {
  const sessions = useSessionIndex();
  const [editing, setEditing] = createSignal<EditableField | null>(null);
  const [draft, setDraft] = createSignal("");
  const [initialValue, setInitialValue] = createSignal("");
  const [baseRevision, setBaseRevision] = createSignal(props.data.doc().revision);
  const [saving, setSaving] = createSignal(false);
  const [expandSummary, setExpandSummary] = createSignal(false);
  const [showAllSessions, setShowAllSessions] = createSignal(false);

  const dirty = createMemo(() => editing() !== null && draft() !== initialValue());
  const conflict = createMemo(() =>
    Boolean(editing() && dirty() && !saving() && props.data.doc().revision !== baseRevision())
  );

  const currentTaskId = createMemo(() => props.task.id);
  createEffect(on(currentTaskId, () => {
    setEditing(null);
    setDraft("");
    setInitialValue("");
    setBaseRevision(props.data.doc().revision);
    setExpandSummary(false);
    setShowAllSessions(false);
  }, { defer: true }));

  function startEdit(field: EditableField) {
    if (props.data.writing() || !props.data.loaded()) return;
    const current = props.task[field];
    setEditing(field);
    setDraft(current);
    setInitialValue(current);
    setBaseRevision(props.data.doc().revision);
  }

  function cancelEdit() {
    setEditing(null);
    setDraft("");
    setInitialValue("");
  }

  async function commitEdit(field: EditableField) {
    if (editing() !== field || saving()) return;
    if (conflict()) return;
    const next = field === "title" ? draft().trim() : draft();
    if (field === "title" && !next) { cancelEdit(); return; }
    if (next === props.task[field]) { cancelEdit(); return; }
    setSaving(true);
    try {
      const ok = await props.data.commit([{
        type: "update_task",
        taskId: props.task.id,
        patch: { [field]: next },
      }], baseRevision());
      if (ok) cancelEdit();
    } finally {
      setSaving(false);
    }
  }

  function updateMeta(patch: Partial<Pick<FocusTask, "status" | "pinned">>) {
    void props.data.commit([{ type: "update_task", taskId: props.task.id, patch }], props.data.doc().revision);
  }

  const links = createMemo(() => {
    const live = sessions();
    return props.data.doc().links
      .filter(l => l.taskId === props.task.id && live.has(l.sessionId))
      .sort((a, b) => compareFocusSessions(live.get(a.sessionId), live.get(b.sessionId), a.sessionId, b.sessionId));
  });

  const staleLinks = createMemo(() => {
    const live = sessions();
    return props.data.doc().links.filter(l => l.taskId === props.task.id && !live.has(l.sessionId));
  });

  const visibleLinks = createMemo(() => showAllSessions() ? links() : links().slice(0, 5));
  const summaryIsLong = createMemo(() =>
    props.task.progressNote.trim().length > 140 || props.task.nextStep.trim().length > 100
  );

  return <div class="focus-overview">
    <Show when={props.confirmDeleteRevision !== undefined}>
      <div class="focus-confirm-bar" role="alert">
        <span>Delete "{props.task.title}"?</span>
        <div class="focus-actions">
          <button type="button" class="button compact destructive" onClick={async () => {
            if (await props.data.commit([{ type: "remove_task", taskId: props.task.id }], props.confirmDeleteRevision)) props.removed();
          }}>Confirm delete</button>
          <button type="button" class="button compact focus-ghost-btn" onClick={() => props.clearConfirmDelete?.()}>Cancel</button>
        </div>
      </div>
    </Show>

    <Show when={conflict()}>
      <div class="focus-conflict-bar" role="status">
        <span>Focus changed while editing. Your draft is preserved.</span>
        <button type="button" class="button compact secondary"
          onMouseDown={e => e.preventDefault()}
          onClick={cancelEdit}>
          Discard edits
        </button>
      </div>
    </Show>

    <header class="focus-overview-head">
      <div class="focus-overview-title-row">
        <StatusPill
          status={props.task.status}
          disabled={props.data.writing() || !props.data.loaded()}
          ariaLabel={`Status for ${props.task.title}`}
          onChange={(status: FocusStatus) => updateMeta({ status })}
        />
        <Show when={editing() === "title"} fallback={
          <h1 class="focus-inline-title" tabindex="0" title="Click to edit title"
            onClick={() => startEdit("title")}
            onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); startEdit("title"); } }}>
            {props.task.title}
          </h1>
        }>
          <input class="focus-inline-title-input" aria-label="Task title" required maxLength={256}
            ref={el => queueMicrotask(() => { el.focus(); el.select(); })}
            value={draft()}
            onInput={e => setDraft(e.currentTarget.value)}
            onBlur={() => void commitEdit("title")}
            onKeyDown={e => {
              if (e.key === "Enter") { e.preventDefault(); void commitEdit("title"); }
              else if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
            }} />
        </Show>
      </div>

      <div class="focus-metadata">
        <button type="button" class="focus-meta-toggle" data-active={props.task.pinned}
          aria-pressed={props.task.pinned}
          onClick={() => updateMeta({ pinned: !props.task.pinned })}>
          <Icon name="pin" /><span>{props.task.pinned ? "Pinned" : "Pin"}</span>
        </button>
        <Show when={shortTime(props.task.updatedAt)}>
          <span class="focus-meta-updated">Updated {shortTime(props.task.updatedAt)}</span>
        </Show>
      </div>
    </header>

    <Collaboration taskId={props.task.id} data={props.data} open={props.openSession} section="decisions" hideComposer />

    <section class="focus-summary-callout" data-expanded={expandSummary() || undefined} aria-label="Task summary">
      <div class="focus-summary-line">
        <Show when={editing() === "progressNote"} fallback={
          <button type="button" class="focus-inline-value focus-summary-progress"
            data-empty={!props.task.progressNote.trim() || undefined}
            aria-label="Edit progress" onClick={() => startEdit("progressNote")}>
            {props.task.progressNote.trim() || "Add a 1-line summary…"}
          </button>
        }>
          <textarea class="focus-doc-input" aria-label="Progress" rows={2} maxLength={1024}
            placeholder="Brief 1-line current summary…"
            ref={el => queueMicrotask(() => el.focus())}
            value={draft()}
            onInput={e => setDraft(e.currentTarget.value)}
            onBlur={() => void commitEdit("progressNote")}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void commitEdit("progressNote"); }
              else if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
            }} />
        </Show>
      </div>

      <div class="focus-summary-next-row">
        <span class="focus-summary-next-tag" aria-hidden="true">→</span>
        <Show when={editing() === "nextStep"} fallback={
          <button type="button" class="focus-inline-value focus-summary-next"
            data-empty={!props.task.nextStep.trim() || undefined}
            aria-label="Edit next step" onClick={() => startEdit("nextStep")}>
            {props.task.nextStep.trim() || "Add next step…"}
          </button>
        }>
          <textarea class="focus-doc-input" aria-label="Next step" rows={1} maxLength={1024}
            placeholder="Short next step…"
            ref={el => queueMicrotask(() => el.focus())}
            value={draft()}
            onInput={e => setDraft(e.currentTarget.value)}
            onBlur={() => void commitEdit("nextStep")}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void commitEdit("nextStep"); }
              else if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
            }} />
        </Show>
      </div>

      <Show when={summaryIsLong() && editing() !== "progressNote" && editing() !== "nextStep"}>
        <button type="button" class="focus-summary-toggle" onClick={() => setExpandSummary(v => !v)}>
          {expandSummary() ? "Show less" : "Show full summary"}
        </button>
      </Show>
    </section>

    <WorkItemList
      task={props.task}
      data={props.data}
      omitSessionId={links().length <= 1 ? links()[0]?.sessionId : undefined}
      openSession={sid => props.openSession(sid)}
    />

    <section class="focus-context-block" aria-label="Plan and context">
      <div class="focus-context-head">
        <span class="focus-assigned-label">Plan &amp; Context</span>
        <Show when={editing() !== "context"}>
          <button type="button" class="button compact focus-ghost-btn" onClick={() => startEdit("context")}>Edit</button>
        </Show>
      </div>
      <Show when={editing() === "context"} fallback={
        <div class="focus-context-preview" tabindex="0" title="Click to edit notes"
          onClick={() => startEdit("context")}
          onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); startEdit("context"); } }}>
          <FocusMarkdown text={props.task.context} empty="Click to add plan, context, or constraints (Markdown)…" />
        </div>
      }>
        <div class="focus-context-edit">
          <textarea class="focus-context-editor" aria-label="Context Markdown" rows={5} maxLength={16384}
            placeholder="Write plan details, context, or constraints…"
            ref={el => queueMicrotask(() => el.focus())}
            value={draft()}
            onInput={e => setDraft(e.currentTarget.value)}
            onBlur={() => void commitEdit("context")}
            onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void commitEdit("context"); }
              else if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
            }} />
          <div class="focus-context-actions">
            <button type="button" class="button compact focus-ghost-btn"
              onMouseDown={e => e.preventDefault()}
              onClick={cancelEdit}>Cancel</button>
            <button type="button" class="button primary compact"
              disabled={conflict() || saving()}
              onMouseDown={e => e.preventDefault()}
              onClick={() => void commitEdit("context")}>Save</button>
          </div>
        </div>
      </Show>
    </section>

    <section class="focus-assigned-panel">
      <header class="focus-assigned-header">
        <span class="focus-assigned-label">Sessions<Show when={links().length > 0}> · {links().length}</Show></span>
        <div class="focus-assigned-header-actions">
          <button type="button" class="button compact focus-ghost-btn" onClick={props.onLinkSession}>
            <Icon name="plus" /><span>Link</span>
          </button>
          <button type="button" class="button compact focus-ghost-btn" onClick={props.onNewSession}>
            <span>New session</span>
          </button>
        </div>
      </header>

      <Show when={links().length > 0} fallback={
        <p class="focus-note">No active sessions linked yet.</p>
      }>
        <div class="focus-assigned-list">
          <For each={visibleLinks()}>{l => {
            const s = () => sessions().get(l.sessionId);
            return <div class="focus-assigned-row">
              <button type="button" class="focus-assigned-open" onClick={() => props.openLink(l)}>
                <FocusSessionDot sessionId={l.sessionId} />
                <span class="focus-assigned-title">{s()?.title || l.sessionId.split(":").at(-1)?.slice(0, 8)}</span>
                <small class="focus-assigned-meta">{s() ? `${s()!.machineName} · ${shortDir(s()!.cwd)}` : "Offline"}</small>
              </button>
              <div class="focus-assigned-controls">
                <button type="button" class="button icon-button focus-subtle-icon" aria-label="Unlink session" title="Unlink"
                  onClick={() => void props.data.commit([{ type: "unlink_session", linkId: l.id }])}>
                  <Icon name="close" />
                </button>
              </div>
            </div>;
          }}</For>
        </div>
        <Show when={links().length > 5}>
          <button type="button" class="focus-summary-toggle" onClick={() => setShowAllSessions(v => !v)}>
            {showAllSessions() ? "Show fewer sessions" : `Show all ${links().length} sessions`}
          </button>
        </Show>
      </Show>

      <Show when={staleLinks().length > 0}>
        <div class="focus-stale-links">
          <span>{staleLinks().length} archived {staleLinks().length === 1 ? "session" : "sessions"} hidden</span>
          <button type="button" class="button compact focus-ghost-btn"
            onClick={() => void props.data.commit(staleLinks().slice(0, 32).map(l => ({ type: "unlink_session", linkId: l.id })))}>
            Clean up
          </button>
        </div>
      </Show>
    </section>

    <Collaboration taskId={props.task.id} data={props.data} open={props.openSession} section="activity" hideComposer />
  </div>;
}
