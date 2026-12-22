import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import type { ProjectIssue } from "../../../../src/protocol/projects.ts";
import { issueAgentOpen, view } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { SearchSelectControl } from "../../components/select-control.tsx";
import { sessionChoice, SessionDot } from "../sessions/session-choice.tsx";
import { textHint } from "../../shared/text-hint.ts";
import { recordActivity, updateIssue } from "./issues-model.ts";
import type { PlanningProps } from "./plan.ts";

const timestamp = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function IssueSessions(props: { planning: PlanningProps; issue: ProjectIssue; dirty: boolean }) {
  const p = props.planning;
  const [manage, setManage] = createSignal(false);
  const sessions = createMemo(() => new Map(view.projectSessions.map(item => [item.id, item])));
  const linked = createMemo(() => new Set(props.issue.sessionIds));
  // The most recently assigned session is last; retain prior links for context.
  const assigned = () => props.issue.sessionIds.at(-1);
  const full = () => props.issue.sessionIds.length >= 64;
  const options = createMemo(() => view.projectSessions.filter(row => row.id !== assigned() && (!full() || linked().has(row.id)))
    .map(sessionChoice));
  const agent = () => issueAgentOpen() ? view.issueAgent : null;
  const pending = () => ["starting", "linking", "sending"].includes(agent()?.status ?? "");
  let disposed = false;
  onCleanup(() => { disposed = true; p.agent.close(); });
  let confirmed = "";
  createEffect(() => {
    const current = agent();
    if (!current) confirmed = "";
    else if (linked().has(current.id)) confirmed = current.id;
    else if (confirmed === current.id && !p.saving) p.agent.close();
  });
  createEffect(on(assigned, () => setManage(false)));
  async function link(id: string, add: boolean) {
    const { sessionIds } = props.issue;
    const session = sessions().get(id), generation = session?.generation;
    if (p.disabled || p.saving || pending() || add && (assigned() === id || full() && !linked().has(id) || !session)) return;
    const ids = sessionIds.filter(item => item !== id);
    if (add) ids.push(id);
    const title = session?.title ?? "Unavailable session";
    const next = recordActivity({ ...props.issue, sessionIds: ids }, `${add ? "Assigned" : "Unlinked"} session: ${title.slice(0, 256)}`);
    const current = agent();
    if (await p.save(updateIssue(p.plan, next)) && !disposed && current === agent() && add && generation && assigned() === id) {
      p.agent.open(props.issue.id, id, generation);
    }
  }
  return <section class="issue-sessions" aria-label="Issue agent">
    <span class="issue-session-label"><Icon name="messages" />Session</span>
    <For each={[...props.issue.sessionIds].reverse()}>{id => {
      const session = () => sessions().get(id);
      const title = () => session()?.title ?? "Unavailable session";
      const open = () => agent()?.id === id;
      return <div class="issue-link-row" data-session-id={id} hidden={id !== assigned() && !manage()}>
        <Button class="project-inline chip issue-session-pill" aria-label={`${open() ? "Collapse" : "Open"} session ${title()}`}
          aria-expanded={open()} aria-controls="sessions-page" aria-description={session()?.status ?? "Unavailable"}
          disabled={!session() || pending()} onClick={() => open() ? p.agent.close() : p.agent.open(props.issue.id, id, session()!.generation)}>
          <SessionDot session={session()} /><span ref={textHint}>{title()}</span>
        </Button>
        <Show when={id === assigned()}>
          <Button class="button icon-button issue-manage" aria-label="Manage sessions" title="Manage sessions" aria-expanded={manage()}
            onClick={() => setManage(value => !value)}><Icon name="chevron" /></Button>
        </Show>
        <Button class="button icon-button" aria-label={`Unlink session ${title()}`} title="Unlink session"
          hidden={!manage()} disabled={p.disabled || p.saving || pending()} onClick={() => void link(id, false)}><Icon name="close" /></Button>
      </div>;
    }}</For>
    <div class="issue-select-pair" hidden={!!assigned() && !manage()}>
      <Show when={options().length}>
        <div class="issue-assign">
          <Icon name="unassigned" />
          <SearchSelectControl id="issue-session" label="Assign session" placeholder="Assign" value={undefined} triggerMode="focus" sameWidth={false}
            options={options()} disabled={p.disabled || p.saving || pending()} onChange={id => void link(id, true)} />
        </div>
      </Show>
      <Button class="project-inline chip issue-add" aria-label="Start session"
        title={props.dirty ? "Save the issue first" : options().length ? "Start session" : undefined}
        disabled={p.disabled || p.saving || pending() || props.dirty || full()} onClick={() => p.startSession(props.issue)}>
        <Icon name="plus" /><Show when={!options().length}>New session</Show>
      </Button>
    </div>
    <Show when={agent()}>{current =>
      <Portal mount={document.getElementById("issue-agent-actions")!}>
        <Show when={current().status === "ready"} fallback={
          <span role="status" class="issue-agent-status">{current().status.replace("_", " ")}</span>
        }>
          <Show when={current().id !== assigned()}><span>Linked session</span></Show>
        </Show>
      </Portal>
    }</Show>
  </section>;
}

export function IssueDiscussion(props: {
  planning: PlanningProps; issue: ProjectIssue; comment: string; setComment(text: string): void;
}) {
  const p = props.planning;
  const [posting, setPosting] = createSignal(false);
  const commentsFull = createMemo(() => props.issue.activity.filter(entry => entry.kind === "comment").length >= 100);
  function showTime(entry: ProjectIssue["activity"][number], index: number) {
    const previous = props.issue.activity[index - 1];
    return entry.kind === "comment" || previous?.kind !== "change" || previous.at.slice(0, 16) !== entry.at.slice(0, 16);
  }
  let activity!: HTMLOListElement;
  onMount(() => { activity.scrollTop = activity.scrollHeight; });
  async function post() {
    const text = props.comment.trim();
    if (!text || p.disabled || posting() || commentsFull()) return;
    const next = recordActivity(props.issue, text, "comment");
    setPosting(true);
    try {
      if (await p.save(updateIssue(p.plan, next))) {
        props.setComment("");
        activity.scrollTop = activity.scrollHeight;
      }
    } finally { setPosting(false); }
  }
  return <section class="issue-activity" aria-label="Issue activity">
    <h3>Activity</h3>
    <ol id="issue-entries" ref={activity} hidden={!props.issue.activity.length}>
      <For each={props.issue.activity}>{(entry, index) =>
        <li data-kind={entry.kind}>
          <Show when={entry.kind === "comment"} fallback={<i aria-hidden="true" />}><Icon name="messages" /></Show>
          <span>{entry.text}</span>
          <Show when={showTime(entry, index())}>
            <time dateTime={entry.at} title={new Date(entry.at).toLocaleString()}>{timestamp.format(new Date(entry.at))}</time>
          </Show>
        </li>
      }</For>
    </ol>
    <Show when={!commentsFull()} fallback={<p class="muted">Comment limit reached.</p>}>
      <div class="issue-comment">
        <Icon name="messages" />
        <textarea id="issue-comment" rows={1} aria-label="Issue comment" autocomplete="off" placeholder="Leave a comment…"
          value={props.comment} readOnly={p.disabled || posting()} maxLength={4096} onInput={event => props.setComment(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
              event.preventDefault();
              void post();
            }
          }} />
        <Button class="button icon-button" aria-label="Comment" title="Comment"
          disabled={p.disabled || posting() || !props.comment.trim()} onClick={() => void post()}><Icon name="arrow-up" /></Button>
      </div>
    </Show>
  </section>;
}
