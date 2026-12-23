import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { issueKey, issueStatuses, type ProjectPlan, type ProjectUpdate } from "../../../../src/protocol/projects.ts";
import { view } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { commandId } from "../../shared/command-id.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { renderProjectMarkdown } from "./document-editor.tsx";
import { HealthIcon, HealthPicker, PlanEditor } from "./plan-facts.tsx";
import type { PlanningProps } from "./plan.ts";

const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function draftUpdate(props: PlanningProps) {
  const lines: string[] = [];
  const issues = props.plan.issues;
  function summarize(label: string, entries: string[]) {
    if (!entries.length) return;
    const more = entries.length > 4 ? `; +${entries.length - 4} more` : "";
    lines.push(`${label} (${entries.length}): ${entries.slice(0, 4).join("; ")}${more}`);
  }
  for (const status of issueStatuses) {
    summarize(status, issues.filter(issue => issue.status === status)
      .map(issue => `${issueKey(props.project, issue.id)} ${issue.title}`));
  }
  const linked = new Set(issues.flatMap(issue => issue.sessionIds));
  summarize("Linked sessions", view.projectSessions.filter(session => linked.has(session.id))
    .map(session => session.title.replace(/\s+/g, " ").slice(0, 160)));
  return lines.join("\n\n");
}

function UpdateEditor(props: PlanningProps & { id: string; item?: ProjectUpdate; close(): void }) {
  const saved = props.item;
  const [text, setText] = createSignal(saved?.text ?? "");
  const hasText = createMemo(() => /\S/.test(text()));
  const [chosenHealth, setHealth] = createSignal<ProjectPlan["health"] | null>(null);
  function health() {
    const chosen = chosenHealth();
    return chosen === null ? (saved ? saved.health : props.plan.health) : chosen;
  }
  let body!: HTMLTextAreaElement;
  function save() {
    const update = { id: props.id, at: saved?.at ?? new Date().toISOString(), text: text().trim(), health: health() };
    const updates = saved ? props.plan.updates.map(item => item.id === props.id ? update : item)
      : [update, ...props.plan.updates];
    return props.save({ ...props.plan, updates, health: saved ? props.plan.health : health() });
  }
  function remove() {
    return props.save({ ...props.plan, updates: props.plan.updates.filter(update => update.id !== props.id) });
  }
  return <PlanEditor kind="update" disabled={props.disabled} invalid={!hasText()} cancel={props.close}
    dirty={text() !== (saved?.text ?? "") || chosenHealth() !== null}
    changed={saved && (props.item?.text !== saved.text || props.item?.health !== saved.health)}
    save={save} remove={saved && remove}>
    <textarea ref={body} id="project-update-text" autocomplete="off" aria-label="Update text" placeholder="Write an update in Markdown…" rows={4} maxLength={8192}
      required value={text()} onInput={event => setText(event.currentTarget.value)} />
    <div class="plan-update-options chip-group">
      <HealthPicker id="update-health" label="Update health" value={health()} disabled={props.disabled} change={setHealth} />
      <Show when={!saved}>
        <Button type="button" class="button text-button" disabled={hasText() || !props.plan.issues.length}
          onClick={() => { setText(draftUpdate(props)); body.focus(); }}>
          <Icon name="skills" />Generate draft
        </Button>
      </Show>
    </div>
  </PlanEditor>;
}

function UpdateText(props: { text: string }) {
  let body!: HTMLDivElement;
  const source = createMemo(() => props.text);
  createEffect(() => renderProjectMarkdown(body, source()));
  return <div ref={body} class="project-markdown update-text" />;
}

function sameUpdate(a?: ProjectUpdate, b?: ProjectUpdate) {
  return a === b || !!a && !!b && a.id === b.id && a.at === b.at && a.health === b.health && a.text === b.text;
}

function sameUpdates(previous: ProjectUpdate[], next: ProjectUpdate[]) {
  return previous === next || previous.length === next.length && previous.every((item, index) => sameUpdate(item, next[index]));
}

export function Updates(props: PlanningProps & { latest?: boolean }) {
  const [editing, setEditing] = createSignal<string>();
  const updates = createMemo(() => props.plan.updates, [], { equals: sameUpdates });
  const items = createMemo(() => new Map(updates().map(update => [update.id, update])));
  const visible = createMemo(() => {
    const rows = updates().map(({ id, at }) => ({ id, time: Date.parse(at) }));
    // Keep the first item on ties, matching Activity's stable sort.
    if (props.latest && rows.length) return [rows.reduce((best, row) => row.time > best.time ? row : best).id];
    return rows.sort((a, b) => b.time - a.time).map(row => row.id);
  }, [], { equals: sameOrder });
  return <>
    <Show keyed when={editing()}>{id =>
      <UpdateEditor {...props} id={id} item={items().get(id)} close={() => setEditing(undefined)} />
    }</Show>
    <Show when={!props.latest || items().size}>
      <section class="project-updates" classList={{ "latest-update": props.latest }} aria-label={props.latest ? "Latest update" : "Project updates"}>
        <div class="project-section-title">
          <h2>{props.latest ? "Latest update" : "Updates"}</h2>
          <Button class="project-inline" aria-label="New update" disabled={props.disabled || !!editing() || items().size >= 128}
            onClick={() => setEditing(commandId())}><Icon name="edit" />Update</Button>
        </div>
        <For each={visible()} fallback={<p class="project-empty">No updates yet</p>}>{id => {
          const update = createMemo(() => items().get(id), undefined, { equals: sameUpdate });
          return <Show when={update()}>{item =>
            <article class="plan-update" data-update-id={id}>
              <header>
                <Show when={item().health}>{health =>
                  <span class="plan-update-health" data-health={health()}><HealthIcon value={health()} />{health()}</span>
                }</Show>
                <time dateTime={item().at} title={date.format(new Date(item().at))}>
                  {(props.latest ? day : date).format(new Date(item().at))}
                </time>
                <Button class="button icon-button text-button" aria-label="Edit update" disabled={props.disabled || !!editing()}
                  onClick={() => setEditing(id)}><Icon name="edit" /></Button>
              </header>
              <UpdateText text={item().text} />
            </article>
          }</Show>;
        }}</For>
      </section>
    </Show>
  </>;
}
