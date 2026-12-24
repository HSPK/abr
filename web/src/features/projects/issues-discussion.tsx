import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { changeIssueSession, issueLead, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { issueAgentOpen, view, type SessionRow } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { createInventoryFold } from "../../components/inventory.tsx";
import { Picker } from "../../components/select-control.tsx";
import { SessionIndicator } from "../../components/session-indicator.tsx";
import { sortByHistory } from "../../domain/session-recency.ts";
import { issueLaunchDraft } from "../sessions/conversation-drafts.ts";
import { sessionChoice, SessionDot } from "../sessions/session-choice.tsx";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { textHint } from "../../shared/text-hint.ts";
import { FormattedBody, renderProjectMarkdown } from "./document-editor.tsx";
import { issueTask } from "./issue-launch.ts";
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

export function watchIssueAgent(p: PlanningProps, issueId: number, issue: () => ProjectIssue | undefined) {
  const projectId = view.projectId;
  const agent = () => issueAgentOpen() && view.issueAgent?.issueId === issueId && view.issueAgent.projectId === projectId
    ? view.issueAgent : null;
  onCleanup(() => {
    if (view.issueAgent?.projectId === projectId && view.issueAgent.issueId === issueId) p.agent.close();
  });
  let confirmed = "";
  createEffect(() => {
    const current = agent();
    if (!current) confirmed = "";
    else if (issue()?.sessionIds.includes(current.id)) confirmed = current.id;
    else if (!issue() || confirmed === current.id && !p.saving) p.agent.close();
  });
}

export function IssueSessions(props: { planning: PlanningProps; issue: ProjectIssue; dirty: boolean }) {
  const p = props.planning;
  const [manage, setManage] = createSignal(false);
  const linked = createMemo(() => new Set(props.issue.sessionIds));
  const assigned = createMemo(() => issueLead(props.issue));
  const management = createInventoryFold(() => !assigned() || manage(), setManage);
  const visibleIds = createMemo(() => {
    const id = assigned();
    if (!id) return [];
    return management.mounted() ? [id, ...props.issue.sessionIds.filter(item => item !== id)] : [id];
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
  const canAssign = (row: SessionRow) => !full() && !linked().has(row.id);
  const hasOptions = createMemo(() => assigned() ? management.mounted() && view.projectSessions.some(canAssign) : view.projectSessions.length > 0);
  const options = () => sortByHistory(view.projectSessions.filter(canAssign)).map(sessionChoice);
  const agent = () => issueAgentOpen() ? view.issueAgent : null;
  const background = createMemo(() => {
    const draft = issueLaunchDraft(p.project, props.issue.id);
    return draft?.id === agent()?.id ? undefined : draft;
  });
  const creating = () => background()?.busy;
  const failed = () => !!background()?.error;
  const pending = () => ["starting", "linking"].includes(agent()?.status ?? "");
  const launchDisabled = () => p.disabled || p.saving || pending() || props.dirty || full();
  function launch(action: "send" | "edit") {
    if (!launchDisabled()) p.startSession(issueTask(p.project, props.issue), action);
  }
  let disposed = false;
  let cancelPreview: (() => boolean) | undefined;
  onCleanup(() => { disposed = true; cancelPreview?.(); });
  createEffect(on(assigned, (id, previous) => { if (!id || !previous) setManage(false); }));
  async function link(id: string, action: "link" | "lead" | "unlink") {
    const add = action === "link";
    const session = view.projectSessions.find(row => row.id === id), generation = session?.generation;
    if (p.disabled || p.saving || pending() || (add ? !session || !canAssign(session) : !linked().has(id))) return;
    if (action === "unlink" && assigned() === id && linked().size > 1) return;
    const title = session?.title ?? "Unavailable session";
    const note = add ? (assigned() ? "Added collaborator" : "Assigned lead") : action === "lead" ? "Transferred lead to" : "Unlinked session";
    const next = recordActivity(changeIssueSession(props.issue, action, id), `${note}: ${title.slice(0, 256)}`);
    const current = agent();
    if (add && generation && !current) {
      cancelPreview = p.agent.preview({ projectId: view.projectId, issueId: props.issue.id, id, generation, maximized: false });
    }
    const saved = await p.save(updateIssue(p.plan, next));
    const dismissed = cancelPreview && !cancelPreview();
    cancelPreview = undefined;
    if (saved && !dismissed && !disposed && current === agent() && add && generation && linked().has(id)) {
      p.agent.open(props.issue.id, id, generation);
    }
  }
  function SessionLink(id: string) {
    const session = () => sessions().get(id);
    const title = () => session()?.title ?? "Unavailable session";
    const open = () => agent()?.id === id;
    const lead = () => id === assigned();
    const locked = () => p.disabled || p.saving || pending();
    return <div class="issue-link-row" data-session-id={id} data-role={lead() ? "lead" : "collaborator"}>
      <Button class="project-inline chip issue-session-pill" aria-label={`${open() ? "Collapse" : "Open"} session ${title()}`}
        aria-expanded={open()} aria-controls="sessions-page" aria-description={session()?.status ?? "Unavailable"}
        disabled={!session() || pending()} onClick={() => open() ? p.agent.close() : p.agent.open(props.issue.id, id, session()!.generation)}>
        <SessionDot session={session()} /><span ref={textHint}>{title()}</span>
      </Button>
      <Show when={lead()} fallback={
        <Button class="button chip" aria-label={`Make ${title()} lead`} disabled={locked() || !session()}
          onClick={() => void link(id, "lead")}>Make lead</Button>
      }>
        <Button class="button chip icon-button issue-manage" aria-label="Manage sessions" aria-expanded={manage()}
          onClick={management.toggle}><Icon name="caret" /></Button>
      </Show>
      <Button class="button chip icon-button" aria-label={`Unlink session ${title()}`}
        hidden={!manage() || lead() && linked().size > 1} disabled={locked()} onClick={() => void link(id, "unlink")}><Icon name="close" /></Button>
    </div>;
  }
  return <section class="issue-sessions" aria-label="Issue agent">
    <h3>Agent</h3>
    <Show keyed when={assigned()}>{SessionLink}</Show>
    <div ref={management.ref} class="issue-session-options fold-body" inert={!!assigned() && !manage()}>
      <Show when={assigned()}><h3>Collaborators</h3></Show>
      <For each={visibleIds().slice(1)}>{SessionLink}</For>
      <div class="issue-select-pair">
        <Show when={hasOptions()}>
          <Picker id="issue-session" label="Assign session" placeholder="Assign" icon="unassigned" search="Search sessions"
            options={options()} disabled={p.disabled || p.saving || pending() || creating()} onChange={id => { if (id) void link(id, "link"); }} />
        </Show>
        <Button class="button chip issue-add" aria-label={creating() ? "View starting session" : failed() ? "Review session launch" : "Start session"}
          data-pending-session={creating() ? background()?.launchSessionId : undefined}
          title={props.dirty ? "Save the issue first" : background()?.error || undefined}
          disabled={launchDisabled()} onClick={() => launch("send")}>
          <Show when={creating()} fallback={<>
            <Icon name={failed() ? "edit" : "plus"} />{failed() ? "Review" : hasOptions() ? "New" : "New session"}
          </>}>
            <SessionIndicator state="creating" decorative />Creating…
          </Show>
        </Button>
        <DropdownMenu placement="bottom-end" gutter={6} modal={false}>
          <DropdownMenu.Trigger class="button chip icon-button" aria-label="New session options" disabled={launchDisabled() || creating()}>
            <Icon name="chevron" />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content class="context-menu" ref={stabilizeMenuPointer} aria-label="New session options"
              onCloseAutoFocus={event => { if (agent()?.status === "draft") event.preventDefault(); }}>
              <DropdownMenu.Item class="context-item" onSelect={() => launch("edit")}>
                <Icon name="edit" />Edit before sending
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu>
      </div>
    </div>
  </section>;
}

type Activity = ProjectIssue["activity"][number];
type ActivityRow = Activity & { showTime: boolean };

function sameEntry(a: Activity | undefined, b: Activity) {
  return a?.kind === b.kind && a.at === b.at && a.text === b.text;
}

function startsTimeGroup(entry: Activity, before?: Activity) {
  return entry.kind === "comment" || before?.kind !== "change" || before.at.slice(0, 16) !== entry.at.slice(0, 16);
}

export function IssueDiscussion(props: {
  planning: PlanningProps; issue: ProjectIssue; comment: string; setComment(text: string): void;
}) {
  const p = props.planning;
  const [posting, setPosting] = createSignal(false);
  const [newestFirst, setNewestFirst] = createSignal(false);
  const history = createMemo(() => [...props.issue.activity].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)));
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
      const showTime = startsTimeGroup(entry, next[index - 1]);
      rows.push(sameEntry(prior, entry) && prior.showTime === showTime ? prior : { ...entry, showTime });
    }
    return rows;
  }, []);
  const displayed = createMemo(() => {
    if (!newestFirst()) return entries();
    return [...entries()].reverse().map((row, index, rows) => {
      const showTime = startsTimeGroup(row, rows[index - 1]);
      return row.showTime === showTime ? row : { ...row, showTime };
    });
  });
  const commentsFull = createMemo(() => entries().length >= 100 && entries().every(entry => entry.kind === "comment"));
  const tooLong = createMemo(() => props.comment.trim().length > 4096);
  const canPost = createMemo(() => !p.disabled && !posting() && !commentsFull() && !tooLong() && /\S/.test(props.comment));
  let composer!: HTMLDivElement;
  let input!: HTMLElement;
  async function post() {
    if (!canPost()) return;
    const next = recordActivity(props.issue, props.comment.trim(), "comment");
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
        <Button class="button chip icon-button" aria-label="Jump to comment" onClick={() => {
          input.focus({ preventScroll: true });
          composer.scrollIntoView({ block: "nearest" });
        }}><Icon name="arrow-down" /></Button>
      </Show>
      <Button class="button chip icon-button" aria-label="Newest activity first" aria-pressed={newestFirst()}
        aria-controls="issue-entries"
        onClick={() => setNewestFirst(value => !value)}><Icon name="sort-groups" /></Button>
    </header>
    <ol id="issue-entries" hidden={!entries().length}>
      <For each={displayed()}>{({ kind, text, at, showTime }) =>
        <li data-kind={kind}>
          <div class="issue-activity-marker" aria-hidden="true">{kind === "comment" && <Icon name="messages" />}</div>
          {kind === "comment"
            ? <div class="activity-comment">
                {activityTime(at)}
                <div class="project-markdown" ref={body => renderProjectMarkdown(body, text)} />
              </div>
            : <div><span>{text}</span>{showTime && activityTime(at)}</div>}
        </li>
      }</For>
    </ol>
    <div class="issue-reply" ref={composer}>
      <Show when={!commentsFull()} fallback={<p class="muted">Comment limit reached.</p>}>
        <div class="issue-comment">
          <div class="issue-comment-input" onClick={event => {
            if (!input.contains(event.target)) input.focus();
          }}>
            <span aria-hidden="true"><Icon name="user" /></span>
            <FormattedBody id="issue-comment" label="Issue comment" placeholder="Leave a comment…"
              value={props.comment} locked={p.disabled || posting()} change={props.setComment}
              editorRef={editor => { input = editor.dom; }} submit={post} />
          </div>
          <Button class="button chip icon-button" aria-label="Comment" aria-keyshortcuts="Control+Enter Meta+Enter"
            disabled={!canPost()} onClick={() => void post()}><Icon name="arrow-up" /></Button>
        </div>
        <Show when={tooLong()}><p class="project-problem" role="alert">Shorten the comment to 4,096 Markdown characters.</p></Show>
      </Show>
    </div>
  </section>;
}
