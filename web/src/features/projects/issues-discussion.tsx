import { For, Show, createMemo, createSignal, onMount } from "solid-js";
import type { ProjectIssue } from "../../../../src/protocol/projects.ts";
import { view } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { SearchSelectControl } from "../../components/select-control.tsx";
import { recordActivity, updateIssue } from "./issues-model.ts";
import type { PlanningProps } from "./plan.ts";

const timestamp = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function IssueDiscussion(props: {
  planning: PlanningProps; issue: ProjectIssue; comment: string; dirty: boolean;
  setComment(text: string): void; leave(action: () => void): void;
}) {
  const p = props.planning;
  const [posting, setPosting] = createSignal(false);
  const sessions = createMemo(() => new Map(view.projectSessions.map(item => [item.id, item.title])));
  const linked = createMemo(() => new Set(props.issue.sessionIds));
  const options = createMemo(() => view.projectSessions.filter(row => !linked().has(row.id))
    .map(row => ({ value: row.id, label: row.title, detail: `${row.status} · ${row.id.slice(-8)}` })));
  const full = () => props.issue.sessionIds.length >= 64;
  const commentsFull = () => props.issue.activity.filter(entry => entry.kind === "comment").length >= 100;
  function showTime(entry: ProjectIssue["activity"][number], index: number) {
    const previous = props.issue.activity[index - 1];
    return entry.kind === "comment" || previous?.kind !== "change" || previous.at.slice(0, 16) !== entry.at.slice(0, 16);
  }
  let activity!: HTMLOListElement;
  onMount(() => { activity.scrollTop = activity.scrollHeight; });
  function link(id: string, add: boolean) {
    const { sessionIds } = props.issue;
    if (p.disabled || linked().has(id) === add || add && (full() || !sessions().has(id))) return;
    const next = { ...props.issue, sessionIds: add ? [...sessionIds, id] : sessionIds.filter(item => item !== id) };
    const title = sessions().get(id) ?? id;
    void p.save(updateIssue(p.plan, recordActivity(next, `${add ? "Linked" : "Unlinked"} session: ${title.slice(0, 256)}`)));
  }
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
  return <>
    <div class="issue-property">
      <span>Sessions</span>
      <div class="issue-sessions">
        <div class="issue-select-pair">
          <Button class="project-inline issue-add" aria-label="Start session" title={props.dirty ? "Save the issue first" : "Start session"}
            disabled={p.disabled || props.dirty || full()} onClick={() => p.startSession(props.issue)}>
            <Icon name="plus" />Start
          </Button>
          <Show when={options().length}>
            <SearchSelectControl id="issue-session" label="Link session" placeholder="Link session" value={undefined}
              options={options()} disabled={p.disabled || full()} onChange={id => link(id, true)} />
          </Show>
        </div>
        <For each={props.issue.sessionIds}>{id => {
          const title = () => sessions().get(id) ?? `Unavailable session · ${id.slice(-8)}`;
          return <div class="issue-link-row" data-session-id={id}>
            <Button class="project-inline issue-link" aria-label={`Open session ${title()}`} title={title()}
              disabled={!sessions().has(id)} onClick={() => props.leave(() => p.selectSession(id))}>
              <Icon name="messages" /><span>{title()}</span>
            </Button>
            <Button class="button icon-button" aria-label={`Unlink session ${title()}`} title="Unlink session"
              disabled={p.disabled} onClick={() => link(id, false)}><Icon name="close" /></Button>
          </div>;
        }}</For>
      </div>
    </div>
    <section class="issue-activity" aria-label="Issue activity">
      <h3>Activity</h3>
      <ol ref={activity}>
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
          <textarea id="issue-comment" rows={1} aria-label="Issue comment" autocomplete="off" placeholder="Add comment…"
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
    </section>
  </>;
}
