import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { For, Index, Show, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { projectHealth, type ProjectDocument, type ProjectPlan } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { DeferredSelect } from "../../components/select-control.tsx";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { PlanDialog } from "./plan-section.tsx";
import type { PlanningProps } from "./plan.ts";
import "./plan-facts.css";

type Health = ProjectPlan["health"];

const trends = {
  "On track": "M4 10l3-4 2 3 3-4",
  "At risk": "M4 8h8",
  "Off track": "M4 6l3 4 2-3 3 4",
};

export function HealthIcon(props: { value: NonNullable<Health> }) {
  return <svg class="project-health-icon" data-health={props.value} viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="7.5" fill="currentColor" opacity=".16" />
    <path d={trends[props.value]} fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
  </svg>;
}

const healthOptions = projectHealth.map(value => ({ value, label: value, icon: () => <HealthIcon value={value} /> }));
const assignedHealthOptions = [...healthOptions, { value: "unset", label: "Not set", icon: () => <Icon name="pulse" /> }];

export function HealthPicker(props: {
  id: string; label: string; value: Health; placeholder?: string; disabled: boolean; change(value: Health): void;
}) {
  const health = createMemo(() => props.value);
  return <div class="project-status project-health">
    <Show when={!health()}><Icon name="pulse" /></Show>
    <DeferredSelect showLabel id={props.id} label={props.label} value={health()} options={health() ? assignedHealthOptions : healthOptions}
      placeholder={props.placeholder ?? "Health"} disabled={props.disabled} sameWidth={false} contentClass="project-health-options"
      onChange={value => props.change(projectHealth.find(option => option === value))} />
  </div>;
}

export function PlanEditor(props: {
  kind: "link" | "update"; children: JSX.Element; disabled: boolean; invalid: boolean;
  changed?: boolean; dirty?: boolean; save(): Promise<boolean>; cancel(): void; remove?: () => Promise<boolean>;
}) {
  const [saving, setSaving] = createSignal(false);
  const [confirm, setConfirm] = createSignal<"delete" | "discard">();
  const changed = createMemo(() => props.changed);
  const locked = () => saving() || props.disabled || changed();
  async function commit() {
    if (confirm() === "discard") { props.cancel(); return; }
    if (locked() || (!confirm() && props.invalid)) return;
    setSaving(true);
    try {
      if (await (confirm() && props.remove ? props.remove() : props.save())) props.cancel();
    } finally { setSaving(false); }
  }
  function cancel() {
    if (saving()) return;
    if (confirm()) setConfirm(undefined);
    else if (props.dirty) setConfirm("discard");
    else props.cancel();
  }
  const action = () => confirm() === "discard" ? "Discard" : confirm() ? "Delete" : "Save";
  const editor = () => <form class="plan-editor" autocomplete="off" aria-busy={saving()}
    onSubmit={event => { event.preventDefault(); void commit(); }}>
    <fieldset disabled={saving() || !!confirm()}>{props.children}</fieldset>
    <Show when={changed() && !saving()}>
      <p class="project-problem" role="alert">This {props.kind} changed elsewhere. Copy your edits before canceling.</p>
    </Show>
    <div class="plan-editor-actions">
      <Show when={confirm()} fallback={
        <Show when={props.remove}>
          <Button class="button icon-button text-button" type="button" aria-label={`Delete ${props.kind}`}
            disabled={locked()} onClick={() => setConfirm("delete")}><Icon name="trash" /></Button>
        </Show>
      }>
        <span role="alert">{confirm() === "discard" ? "Discard unsaved edits?" : `Delete ${props.kind}?`}</span>
      </Show>
      <Button class="button text-button" type="button" disabled={saving()} onClick={cancel}>Cancel</Button>
      <Button class="button primary"
        type="submit" disabled={confirm() !== "discard" && (locked() || !confirm() && props.invalid)}
        aria-label={`${confirm() === "delete" ? "Confirm delete" : action()} ${props.kind}`}>
        {action()}
      </Button>
    </div>
  </form>;
  return <PlanDialog id={`project-${props.kind}-dialog`} title={`${props.remove ? "Edit" : "New"} ${props.kind}`}
    focus={props.kind === "link" ? "project-link-title" : "project-update-text"} close={cancel}>
    {editor()}
  </PlanDialog>;
}

function webLink(value: string) {
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch { /* Incomplete URL. */ }
}

type Link = ProjectPlan["resources"][number];

function sameLink(previous: Link | undefined, next: Link) {
  return previous?.title === next.title && previous.url === next.url;
}

function LinkEditor(props: PlanningProps & { index: number; close(): void }) {
  const saved = props.plan.resources[props.index];
  const [title, setTitle] = createSignal(saved?.title ?? "");
  const [url, setUrl] = createSignal(saved?.url ?? "");
  function save(remove = false) {
    const resources = [...props.plan.resources];
    const link = { title: title().trim(), url: url().trim() };
    if (!saved) resources.push(link);
    else if (remove) resources.splice(props.index, 1);
    else resources[props.index] = link;
    return props.save({ ...props.plan, resources });
  }
  return <PlanEditor kind="link" disabled={props.disabled} cancel={props.close} invalid={!title().trim() || !url().trim()}
    dirty={title() !== (saved?.title ?? "") || url() !== (saved?.url ?? "")}
    changed={saved && !sameLink(props.plan.resources[props.index], saved)}
    save={() => save()} remove={saved && (() => save(true))}>
    <input id="project-link-title" aria-label="Link title" placeholder="Link title" value={title()} required maxLength={160}
      onInput={event => setTitle(event.currentTarget.value)} />
    <input aria-label="Link URL" type="url" placeholder="https://" value={url()} required maxLength={2048}
      onInput={event => {
        setUrl(event.currentTarget.value);
        event.currentTarget.setCustomValidity(webLink(url()) ? "" : "Enter an HTTP or HTTPS URL without credentials.");
      }} />
  </PlanEditor>;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

function targetDateText(value: string, column?: "full" | "compact") {
  const date = new Date(value);
  if (!column) return dateFormat.format(date);
  return (column === "compact" ? shortDate : dateFormat).formatToParts(date)
    .map(({ type, value }) => (type === "month" || type === "day") && /^\d$/.test(value) ? `0${value}` : value).join("");
}

export function TargetDate(props: {
  id?: string; label: string; placeholder?: string; value?: string; disabled?: boolean; menuItem?: boolean;
  column?: "full" | "compact"; change(value: string): void;
}) {
  const date = createMemo(() => props.value);
  // Chromium dismisses the native picker before pointerdown, then reopens it on click.
  // Remember the last frame's state only while the picker is open (Escape emits no input event).
  let pickerFrame: number | undefined;
  let dismissing = false;
  function watchPicker(input: HTMLInputElement) {
    if (pickerFrame !== undefined || !CSS.supports("selector(:open)")) return;
    const check = () => {
      pickerFrame = input.matches(":open") ? requestAnimationFrame(check) : undefined;
    };
    pickerFrame = requestAnimationFrame(check);
  }
  onCleanup(() => { if (pickerFrame !== undefined) cancelAnimationFrame(pickerFrame); });

  return <label class={`project-due ${props.menuItem ? "context-item" : "project-inline"}`} data-empty={!date()} title={date()}>
    <Icon name="calendar" /><span>{date()
      ? <time dateTime={date()}>{targetDateText(date()!, props.column)}</time>
      : props.placeholder ?? "Target date"}</span>
    <input id={props.id} type="date" aria-label={props.label} autocomplete="off" disabled={props.disabled}
      value={date() ?? ""} max="9999-12-31"
      onPointerDown={() => { dismissing = pickerFrame !== undefined; }}
      onClick={event => {
        if (dismissing && event.detail) event.preventDefault();
        else watchPicker(event.currentTarget);
      }}
      onKeyDown={event => {
        if ((event.key === "Enter" || event.key === " ") && event.currentTarget.showPicker) {
          event.preventDefault();
          event.currentTarget.showPicker();
          watchPicker(event.currentTarget);
        }
      }} onChange={event => {
        if (event.currentTarget.validity.valid) props.change(event.currentTarget.value);
      }} />
  </label>;
}

export function PlanTiming(props: PlanningProps & { labeled?: boolean }) {
  const prefix = props.labeled ? "insights" : "project";
  return <>
    <Show when={props.labeled}><span>Health</span></Show>
    <HealthPicker id={`${prefix}-health`} label="Project health" placeholder={props.labeled ? "Not set" : "Health"} value={props.plan.health} disabled={props.disabled}
      change={health => void props.save({ ...props.plan, health })} />
    <Show when={props.labeled}><span>Target date</span></Show>
    <TargetDate id={`${prefix}-target-date`} label={props.labeled ? "Insights target date" : "Project target date"} value={props.plan.targetDate} disabled={props.disabled}
      placeholder={props.labeled ? "Set date" : undefined}
      change={date => void props.save({ ...props.plan, targetDate: date || undefined })} />
  </>;
}

export function PlanResources(props: PlanningProps & {
  children: JSX.Element; documents: ProjectDocument[];
  openDocument(doc: ProjectDocument | undefined, trigger: HTMLElement): void;
}) {
  const [editing, setEditing] = createSignal<number>();
  const links = createMemo<Link[]>(previous => {
    const next = props.plan.resources;
    if (!previous || previous === next) return next;
    if (previous.length === next.length && next.every((link, index) => sameLink(previous[index], link))) return previous;
    return next.map((link, index) => sameLink(previous[index], link) ? previous[index] : link);
  });
  const documents = createMemo<{ ids: string[]; titles: Map<string, string> }>(previous => {
    const docs = props.documents;
    if (previous?.ids.length === docs.length && docs.every((doc, index) =>
      doc.id === previous.ids[index] && doc.title === previous.titles.get(doc.id))) return previous;
    return { ids: docs.map(doc => doc.id), titles: new Map(docs.map(doc => [doc.id, doc.title])) };
  });
  function openDocument(id: string, trigger: HTMLElement) {
    const doc = props.documents.find(doc => doc.id === id);
    if (doc) props.openDocument(doc, trigger);
  }
  let trigger!: HTMLButtonElement;
  return <>
    <div class="project-plan-timing chip-group" role="group" aria-label="Project properties">
      <div class="project-chips">{props.children}</div>
      <div class="project-chips">
        <PlanTiming {...props} />
        <DropdownMenu modal={false} placement="bottom-start" gutter={5} overflowPadding={8}>
          <DropdownMenu.Trigger ref={trigger} class="button chip icon-button project-add-resource" aria-label="Add resource"
            title="Add resource" disabled={props.disabled}><Icon name="plus" /></DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content class="context-menu project-resource-menu" ref={stabilizeMenuPointer} aria-label="Add resource"
              onCloseAutoFocus={event => {
                if (editing() !== undefined || trigger.closest("[hidden]")) event.preventDefault();
              }}>
              <DropdownMenu.Item class="context-item" disabled={documents().ids.length >= 32}
                onSelect={() => props.openDocument(undefined, trigger)}><Icon name="file" />Document</DropdownMenu.Item>
              <DropdownMenu.Item class="context-item" disabled={links().length >= 32}
                onSelect={() => { trigger.focus({ preventScroll: true }); setEditing(-1); }}><Icon name="link" />Link…</DropdownMenu.Item>
              <Show when={documents().ids.length}>
                <DropdownMenu.Separator class="context-separator" />
                <div class="resource-menu-label">Existing documents</div>
                <For each={documents().ids}>{id =>
                  <DropdownMenu.Item class="context-item" onSelect={() => openDocument(id, trigger)}>
                    <Icon name="file" /><span>{documents().titles.get(id)}</span>
                  </DropdownMenu.Item>
                }</For>
              </Show>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu>
      </div>
    </div>
    <Show when={documents().ids.length || links().length}>
      <section class="project-resources project-values" aria-label="Resources">
        <section class="project-documents" aria-label="Project documents">
          <For each={documents().ids}>{id =>
            <Button class="project-inline project-document-row" disabled={props.disabled}
              onClick={event => openDocument(id, event.currentTarget)}>
              <Icon name="file" /><span>{documents().titles.get(id)}</span>
            </Button>
          }</For>
        </section>
        <section class="project-links" aria-label="Project links">
          <Index each={links()}>{(link, index) =>
            <span class="project-web-link">
              <a class="project-inline" href={webLink(link().url)} title={link().url} target="_blank" rel="noopener noreferrer">
                <Icon name="link" /><span>{link().title}</span>
              </a>
              <Button class="project-inline" aria-label={`Edit link ${link().title}`}
                disabled={props.disabled || editing() !== undefined} onClick={() => setEditing(index)}><Icon name="edit" /></Button>
            </span>
          }</Index>
        </section>
      </section>
    </Show>
    <Show when={editing() !== undefined}>
      <LinkEditor {...props} index={editing()!} close={() => setEditing(undefined)} />
    </Show>
  </>;
}
