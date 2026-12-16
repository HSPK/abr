import { For, Show, createSignal } from "solid-js";
import type { FocusProposal, FocusTask } from "../../../../src/protocol/focus-protocol.ts";
import { Icon } from "../../components/icon.tsx";
import { commandId } from "../../shared/command-id.ts";
import type { FocusData } from "./document.ts";
import { formatSessionName, SessionChip, useSessionIndex } from "./sessions.tsx";

const fieldLabel: Record<string, string> = {
  nextStep: "Next step", context: "Context", progressNote: "Progress",
  title: "Title", parentId: "Parent", pinned: "Pinned", order: "Order",
  status: "Status", options: "Choices", evidenceRef: "Evidence", sessionId: "Session", role: "Role",
};

const sessionIdPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[a-z]+:[0-9a-f-]{8,}/gi;

export function Collaboration(props: {
  data: FocusData;
  taskId: string;
  open(id: string, ref?: string): void;
  section?: "all" | "decisions" | "activity";
  hideComposer?: boolean;
}) {
  const [resolved, showResolved] = createSignal(false);
  const [body, setBody] = createSignal("");
  const [ask, setAsk] = createSignal(false);
  const sessions = useSessionIndex();
  const mode = () => props.section ?? "all";
  const showDecisions = () => mode() === "all" || mode() === "decisions";
  const showActivity = () => mode() === "all" || mode() === "activity";
  const autoApply = () => props.data.doc().preferences.autoApply;
  const allForScope = () => props.data.doc().proposals.filter(p => (p.taskId ?? "") === props.taskId);
  const proposals = () => allForScope().filter(p => p.state === "pending" || resolved()).slice().reverse();
  const pendingCount = () => allForScope().filter(p => p.state === "pending").length;
  const resolvedCount = () => allForScope().length - pendingCount();
  const task = () => props.data.doc().tasks.find(t => t.id === props.taskId);
  const comments = () => props.data.doc().comments.filter(c => (c.taskId ?? "") === props.taskId);
  const resolve = (p: FocusProposal, action: "accept" | "reject", decisionAnswer?: string) =>
    props.data.commit([{ type: "resolve_proposal", proposalId: p.id, action, decisionAnswer }]);

  function humanizeText(text: string): string {
    return text.replace(sessionIdPattern, match => formatSessionName(sessions(), match));
  }

  function display(field: string, value: unknown): string {
    if (field === "sessionId" && typeof value === "string") return formatSessionName(sessions(), value);
    if (field === "parentId" && typeof value === "string") return props.data.doc().tasks.find(t => t.id === value)?.title ?? value;
    if (field === "evidenceRef" && value && typeof value === "object" && "summary" in value) {
      return String((value as { summary?: unknown }).summary ?? "—");
    }
    if (Array.isArray(value)) return value.join(" · ");
    if (value == null || value === "") return "—";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  }

  function badgeLabel(p: FocusProposal) {
    return p.autoApplied ? "Auto-applied" : p.state;
  }

  return <>
    <Show when={showDecisions() && (pendingCount() > 0 || resolved())}>
      <section class="focus-section">
        <header class="focus-section-header">
          <h3>
            {autoApply() ? "Decisions" : "Proposals"}
            <Show when={pendingCount() > 0}><span class="count">{pendingCount()}</span></Show>
          </h3>
          <Show when={resolvedCount() > 0}>
            <label class="focus-meta-toggle" data-active={resolved()}>
              <input class="focus-toggle-input" type="checkbox" checked={resolved()} onChange={e => showResolved(e.currentTarget.checked)} />
              <span>Show resolved</span>
            </label>
          </Show>
        </header>

        <For each={proposals()}>{p =>
        <article class="focus-card" data-state={p.state}>
          <header class="focus-card-header">
            <span class="focus-dot" data-tone={p.state === "pending" ? "decision" : p.state === "accepted" ? "done" : "paused"} />
            <strong>{p.title}</strong>
            <span class="focus-state-badge" data-state={p.state}>{badgeLabel(p)}</span>
          </header>
          <p class="focus-card-reason">{humanizeText(p.reason)}</p>
          <Show when={Object.entries(p.patch).some(([k]) => k !== "id")}>
            <dl class="focus-diff">
              <For each={Object.entries(p.patch).filter(([k]) => k !== "id")}>{([field, value]) =>
                <><dt>{fieldLabel[field] ?? field}</dt><dd>
                  <Show when={p.kind === "update_task" && p.state === "pending"}><del>{display(field, task()?.[field as keyof FocusTask])}</del></Show>
                  <span>{display(field, value)}</span>
                </dd></>
              }</For>
            </dl>
          </Show>
          <Show when={p.evidenceRefs.length > 0}>
            <div class="focus-evidence-list">
              <For each={p.evidenceRefs}>{e =>
                <div class="focus-evidence-item">
                  <SessionChip sessionId={e.sessionId} open={() => props.open(e.sessionId, e.eventId ?? e.messageId)} />
                  <Show when={e.excerpt}><blockquote>{e.excerpt}</blockquote></Show>
                </div>
              }</For>
            </div>
          </Show>
          <Show when={p.decisionAnswer}><p class="focus-decision-answer">Answer: {p.decisionAnswer}</p></Show>
          <Show when={p.state === "pending"}>
            <div class="focus-actions">
              {p.kind === "decision"
                ? <For each={p.patch.options}>{o =>
                    <button type="button" class="button secondary compact" onClick={() => void resolve(p, "accept", o)}>{o}</button>
                  }</For>
                : <button type="button" class="button primary compact" onClick={() => void resolve(p, "accept")}>Accept</button>}
              <button type="button" class="button compact focus-ghost-btn" onClick={() => void resolve(p, "reject")}>Reject</button>
            </div>
          </Show>
        </article>
      }</For>
      </section>
    </Show>

    <Show when={showActivity() && (comments().length > 0 || !props.hideComposer || (pendingCount() === 0 && resolvedCount() > 0 && !resolved()))}>
      <section class="focus-section focus-discussion">
        <header class="focus-section-header">
          <h3>Activity <Show when={comments().length > 0}><span class="count">{comments().length}</span></Show></h3>
          <Show when={showDecisions() && pendingCount() === 0 && resolvedCount() > 0 && !resolved()}>
            <label class="focus-meta-toggle" data-active={false}>
              <input class="focus-toggle-input" type="checkbox" checked={resolved()} onChange={e => showResolved(e.currentTarget.checked)} />
              <span>Show resolved ({resolvedCount()})</span>
            </label>
          </Show>
        </header>
        <Show when={comments().length > 0}>
          <div class="focus-comment-list">
            <For each={comments()}>{c =>
              <article class="focus-comment" data-actor={c.actor}>
                <header>
                  <span class="focus-comment-author">
                    <span class="focus-dot" data-tone={c.actor === "coordinator" ? "doing" : "done"} />
                    <strong>{c.actor === "owner" ? "You" : "Coordinator"}</strong>
                  </span>
                  <time dateTime={c.createdAt}>{new Date(c.createdAt).toLocaleString()}</time>
                </header>
                <p>{humanizeText(c.body)}</p>
              </article>
            }</For>
          </div>
        </Show>
        <Show when={!props.hideComposer}>
          <form class="focus-composer" onSubmit={async e => {
            e.preventDefault(); const text = body().trim(); if (!text) return;
            if (await props.data.commit([{ type: "add_comment", comment: { id: commandId(), taskId: props.taskId || undefined,
              body: text, mentionsCoordinator: ask() } }])) { setBody(""); setAsk(false); }
          }}>
            <input aria-label="Comment" placeholder="Add a note or @agent…" maxLength={4096} required value={body()}
              onInput={e => setBody(e.currentTarget.value)} />
            <label class="focus-composer-ask" data-active={ask()} title="Notify Coordinator">
              <input class="focus-toggle-input" type="checkbox" checked={ask()} onChange={e => setAsk(e.currentTarget.checked)} />
              <Icon name="agents" />
            </label>
            <button class="button compact focus-composer-send" disabled={!body().trim()}>Post</button>
          </form>
        </Show>
      </section>
    </Show>
  </>;
}
