import { For, Show, createEffect, createMemo, createRenderEffect, createSignal, on, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import type { ProjectIssue } from "../../../../src/protocol/projects.ts";
import { issueAgentOpen, view, type SessionRow } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { createInventoryFold } from "../../components/inventory.tsx";
import { SearchSelectControl } from "../../components/select-control.tsx";
import { sessionChoice, SessionDot } from "../sessions/session-choice.tsx";
import { textHint } from "../../shared/text-hint.ts";
import { recordActivity, updateIssue } from "./issues-model.ts";
import type { PlanningProps } from "./plan.ts";

const timestamp = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const fullTimestamp = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
});

function activityTime(at: string) {
  const date = new Date(at);
  return <time dateTime={at} title={fullTimestamp.format(date)}>{timestamp.format(date)}</time>;
}

export function IssueAgentStatus(props: { planning: PlanningProps; id: number; issue: ProjectIssue | undefined }) {
  const p = props.planning;
  const projectId = view.projectId, issueId = props.id;
  const agent = () => issueAgentOpen() && view.issueAgent?.issueId === issueId && view.issueAgent.projectId === projectId
    ? view.issueAgent : null;
  onCleanup(() => {
    if (view.issueAgent?.projectId === projectId && view.issueAgent.issueId === issueId) p.agent.close();
  });
  let confirmed = "";
  createEffect(() => {
    const current = agent();
    if (!current) confirmed = "";
    else if (props.issue?.sessionIds.includes(current.id)) confirmed = current.id;
    else if (!props.issue || confirmed === current.id && !p.saving) p.agent.close();
  });
  return <Show when={agent()}>{current =>
    <Portal mount={document.getElementById("issue-agent-actions")!}>
      <Show when={current().status === "linking"}><span role="status" class="issue-agent-status">linking</span></Show>
      <Show when={current().status === "ready" && current().id !== props.issue?.sessionIds.at(-1)}><span>Linked session</span></Show>
    </Portal>
  }</Show>;
}

export function IssueSessions(props: { planning: PlanningProps; issue: ProjectIssue; dirty: boolean }) {
  const p = props.planning;
  const [manage, setManage] = createSignal(false);
  const linked = createMemo(() => new Set(props.issue.sessionIds));
  // The most recently assigned session is last; retain prior links for context.
  const assigned = createMemo(() => props.issue.sessionIds.at(-1));
  const management = createInventoryFold(() => !assigned() || manage(), setManage);
  const visibleIds = createMemo(() => {
    if (management.mounted()) return [...props.issue.sessionIds].reverse();
    const id = assigned();
    return id ? [id] : [];
  });
  const sessions = createMemo(() => {
    const wanted = new Set(visibleIds());
    const rows = new Map<string, SessionRow>();
    if (wanted.size) for (const row of view.projectSessions) {
      if (wanted.has(row.id)) rows.set(row.id, row);
      if (rows.size === wanted.size) break;
    }
    return rows;
  });
  const full = createMemo(() => props.issue.sessionIds.length >= 64);
  const canAssign = (row: SessionRow) => row.id !== assigned() && (!full() || linked().has(row.id));
  const hasOptions = createMemo(() => assigned() ? management.mounted() && view.projectSessions.some(canAssign) : view.projectSessions.length > 0);
  // SearchSelectControl reads its options only while open when there is no selected value.
  const options = () => view.projectSessions.filter(canAssign).map(sessionChoice);
  const agent = () => issueAgentOpen() ? view.issueAgent : null;
  const pending = () => ["starting", "linking"].includes(agent()?.status ?? "");
  let disposed = false;
  let cancelPreview: (() => boolean) | undefined;
  onCleanup(() => { disposed = true; cancelPreview?.(); });
  createEffect(on(assigned, () => setManage(false)));
  async function link(id: string, add: boolean) {
    const { sessionIds } = props.issue;
    const session = view.projectSessions.find(row => row.id === id), generation = session?.generation;
    if (p.disabled || p.saving || pending() || add && (assigned() === id || full() && !linked().has(id) || !session)) return;
    const ids = sessionIds.filter(item => item !== id);
    if (add) ids.push(id);
    const title = session?.title ?? "Unavailable session";
    const next = recordActivity({ ...props.issue, sessionIds: ids }, `${add ? "Assigned" : "Unlinked"} session: ${title.slice(0, 256)}`);
    const current = agent();
    if (add && generation && !current) {
      cancelPreview = p.agent.preview({ projectId: view.projectId, issueId: props.issue.id, id, generation, maximized: false });
    }
    const saved = await p.save(updateIssue(p.plan, next));
    const dismissed = cancelPreview && !cancelPreview();
    cancelPreview = undefined;
    if (saved && !dismissed && !disposed && current === agent() && add && generation && assigned() === id) {
      p.agent.open(props.issue.id, id, generation);
    }
  }
  function SessionLink(id: string) {
    const session = () => sessions().get(id);
    const title = () => session()?.title ?? "Unavailable session";
    const open = () => agent()?.id === id;
    return <div class="issue-link-row" data-session-id={id}>
      <Button class="project-inline chip issue-session-pill" aria-label={`${open() ? "Collapse" : "Open"} session ${title()}`}
        aria-expanded={open()} aria-controls="sessions-page" aria-description={session()?.status ?? "Unavailable"}
        disabled={!session() || pending()} onClick={() => open() ? p.agent.close() : p.agent.open(props.issue.id, id, session()!.generation)}>
        <SessionDot session={session()} /><span ref={textHint}>{title()}</span>
      </Button>
      <Show when={id === assigned()}>
        <Button class="button chip icon-button issue-manage" aria-label="Manage sessions" title="Manage sessions" aria-expanded={manage()}
          onClick={management.toggle}><Icon name="caret" /></Button>
      </Show>
      <Button class="button chip icon-button" aria-label={`Unlink session ${title()}`} title="Unlink session"
        hidden={!manage()} disabled={p.disabled || p.saving || pending()} onClick={() => void link(id, false)}><Icon name="close" /></Button>
    </div>;
  }
  return <section class="issue-sessions" aria-label="Issue agent">
    <span class="issue-session-label"><Icon name="messages" />Session</span>
    <Show keyed when={assigned()}>{SessionLink}</Show>
    <div ref={management.ref} class="issue-session-options fold-body" inert={!!assigned() && !manage()}>
      <For each={visibleIds().slice(1)}>{SessionLink}</For>
      <div class="issue-select-pair">
        <Show when={hasOptions()}>
          <div class="issue-assign">
            <Icon name="unassigned" />
            <SearchSelectControl id="issue-session" label="Assign session" placeholder="Assign" value={undefined} triggerMode="focus" sameWidth={false}
              options={options()} disabled={p.disabled || p.saving || pending()} onChange={id => void link(id, true)} />
          </div>
        </Show>
        <Button class="button chip issue-add" aria-label="Start session"
          title={props.dirty ? "Save the issue first" : hasOptions() ? "Start session" : undefined}
          disabled={p.disabled || p.saving || pending() || props.dirty || full()} onClick={() => p.startSession(props.issue)}>
          <Icon name="plus" />{hasOptions() ? "New" : "New session"}
        </Button>
      </div>
    </div>
  </section>;
}

type Activity = ProjectIssue["activity"][number];
type ActivityRow = Activity & { showTime: boolean };

function sameEntry(a: Activity | undefined, b: Activity) {
  return a?.kind === b.kind && a.at === b.at && a.text === b.text;
}

export function IssueDiscussion(props: {
  planning: PlanningProps; issue: ProjectIssue; comment: string; setComment(text: string): void;
}) {
  const p = props.planning;
  const [posting, setPosting] = createSignal(false);
  const history = createMemo(() => props.issue.activity);
  // Saves return fresh objects. Keep the unchanged prefix, including its time
  // groups, so appends don't invalidate a list/index subscription on every row.
  const entries = createMemo<ActivityRow[]>(previous => {
    const next = history();
    let index = 0;
    while (index < next.length && sameEntry(previous[index], next[index])) index++;
    if (index === next.length && index === previous.length) return previous;
    const rows = previous.slice(0, index);
    // At the activity limit, recordActivity drops the oldest change, not a comment.
    let offset = 0;
    for (; index < next.length; index++) {
      const entry = next[index];
      if (!offset && previous[index]?.kind === "change" && !sameEntry(previous[index], entry) &&
          sameEntry(previous[index + 1], entry)) offset = 1;
      const prior = previous[index + offset];
      const before = next[index - 1];
      const showTime = entry.kind === "comment" || before?.kind !== "change" || before.at.slice(0, 16) !== entry.at.slice(0, 16);
      rows.push(sameEntry(prior, entry) && prior.showTime === showTime ? prior : { ...entry, showTime });
    }
    return rows;
  }, []);
  const commentsFull = createMemo(() => entries().length >= 100 && entries().every(entry => entry.kind === "comment"));
  const hasComment = createMemo(() => /\S/.test(props.comment));
  function bindComment(input: HTMLTextAreaElement) {
    createRenderEffect(() => {
      const text = props.comment;
      if (input.value !== text) input.value = text;
    });
  }
  let composer!: HTMLDivElement;
  async function post() {
    const text = props.comment.trim();
    if (!text || p.disabled || posting() || commentsFull()) return;
    const next = recordActivity(props.issue, text, "comment");
    setPosting(true);
    try {
      const saved = p.save(updateIssue(p.plan, next));
      // Follow the optimistic append, not a late response after the reader has moved.
      composer.scrollIntoView({ block: "nearest" });
      if (await saved) props.setComment("");
    } finally { setPosting(false); }
  }
  return <section class="issue-activity" aria-label="Issue activity">
    <header>
      <h3>Activity</h3>
      <Show when={entries().length > 10 && !commentsFull()}>
        <Button class="button chip icon-button" aria-label="Jump to comment" title="Jump to comment" onClick={() => {
          composer.querySelector("textarea")?.focus({ preventScroll: true });
          composer.scrollIntoView({ block: "nearest" });
        }}><Icon name="arrow-down" /></Button>
      </Show>
    </header>
    <ol id="issue-entries" hidden={!entries().length}>
      <For each={entries()}>{({ kind, text, at, showTime }) =>
        <li data-kind={kind}>
          <div class="issue-activity-marker" aria-hidden="true">{kind === "comment" && <Icon name="messages" />}</div>
          {kind === "comment"
            ? <div class="activity-comment">{activityTime(at)}<span>{text}</span></div>
            : <div><span>{text}</span>{showTime && activityTime(at)}</div>}
        </li>
      }</For>
    </ol>
    <div class="issue-reply" ref={composer}>
      <Show when={!commentsFull()} fallback={<p class="muted">Comment limit reached.</p>}>
        <div class="issue-comment">
          <label>
            <span aria-hidden="true"><Icon name="user" /></span>
            <textarea id="issue-comment" rows={1} aria-label="Issue comment" autocomplete="off" placeholder="Leave a comment…"
              ref={bindComment} readOnly={p.disabled || posting()} maxLength={4096} onInput={event => props.setComment(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
                  event.preventDefault();
                  void post();
                }
              }} />
          </label>
          <Button class="button chip icon-button" aria-label="Comment" aria-keyshortcuts="Control+Enter Meta+Enter"
            disabled={p.disabled || posting() || !hasComment()} onClick={() => void post()}><Icon name="arrow-up" /></Button>
        </div>
      </Show>
    </div>
  </section>;
}
