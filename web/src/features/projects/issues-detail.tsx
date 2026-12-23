import { For, Show, batch, createMemo, createRenderEffect, createSignal, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { issueKey, issueRelations, recordIssueUpdate, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { createInventoryFold } from "../../components/inventory.tsx";
import { closeDialog, dialogOpen, guardHistory, issueAgentOpen, openDialog, pendingIssueWindow, setView, view, type SessionRow } from "../../app/state.ts";
import { projectFolderName } from "../../domain/project-groups.ts";
import { projectAppearance } from "../sessions/project-colors.ts";
import { copyText } from "../../shared/clipboard.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { Picker, SearchSelectControl, SelectControl } from "../../components/select-control.tsx";
import { SessionDot } from "../sessions/session-choice.tsx";
import { issueChoice, IssueDescription, IssueLabelInput, IssueMenus, IssueMilestone, IssueStatusIcon, parentChoices, QuickIssueStatus } from "./issues-fields.tsx";
import { IssueAgentStatus, IssueDiscussion, IssueSessions } from "./issues-discussion.tsx";
import { CreateIssue, IssueConfirmation } from "./issue-create.tsx";
import { countSubIssue, dependents, issueIndex, recordActivity, removeIssue, updateIssue } from "./issues-model.ts";
import { TargetDate } from "./plan-facts.tsx";
import { ProjectMark } from "./identity.tsx";
import type { PlanningProps } from "./plan.ts";

interface DetailProps {
  planning: PlanningProps;
  id: number;
  full: boolean;
  mount: HTMLElement;
  childrenOpen: boolean;
  setChildrenOpen(open: boolean): void;
  close(): void;
}

const fields = {
  title: "title", description: "description", images: "images", labels: "labels", priority: "priority",
  parentId: "parent", milestoneId: "milestone", dueDate: "due date", relations: "relations",
};
type IssueEdit = Partial<Pick<ProjectIssue, Exclude<keyof typeof fields, "title">>>;
const names = Object.keys(fields) as (keyof typeof fields)[];

function different(a: IssueEdit[keyof IssueEdit], b: IssueEdit[keyof IssueEdit]) {
  if (a === b) return false;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return true;
  return a.some((item, index) => {
    const other = b[index];
    if (item === other) return false;
    if (typeof item === "string" || typeof other === "string") return true;
    if ("issueId" in item) return !("issueId" in other) || item.issueId !== other.issueId || item.type !== other.type;
    return "issueId" in other || item.mimeType !== other.mimeType || item.name !== other.name || item.data !== other.data;
  });
}

export function IssueDetail(props: DetailProps) {
  const byId = createMemo(() => issueIndex(props.planning.plan.issues).byId);
  const issue = createMemo(() => byId().get(props.id));
  // Never tear down an existing editor (or its unsaved draft) on maximize.
  const visited = createMemo<boolean>(seen => seen || !(issueAgentOpen() ? view.issueAgent : pendingIssueWindow()?.target)?.maximized, false);
  return <>
    <IssueAgentStatus planning={props.planning} id={props.id} issue={issue()} />
    <Show when={visited()} fallback={
      <Show when={issueAgentOpen() && issue()}>{item =>
        <IssueHeader planning={props.planning} issue={item()} parent={byId().get(item().parentId ?? 0)}
          openParent={props.planning.openIssue} close={props.close} />
      }</Show>
    }><IssueContent {...props} issue={issue()} /></Show>
  </>;
}

function IssueLayout(props: { inert: boolean; heading: JSX.Element; properties: JSX.Element; children: JSX.Element }) {
  // Paint the issue title and restored conversation before the pickers, editor and activity log.
  const [ready, setReady] = createSignal(!issueAgentOpen() && !pendingIssueWindow());
  if (!ready()) {
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setReady(true)); });
    onCleanup(() => cancelAnimationFrame(frame));
  }
  return <div class="issue-layout" inert={props.inert}>
    <div class="issue-main">
      {props.heading}
      <Show when={ready()}>{props.children}</Show>
    </div>
    <Show when={ready()}>{props.properties}</Show>
  </div>;
}

function IssueContent(props: DetailProps & { issue: ProjectIssue | undefined }) {
  // An external selection can arrive before the cached project contains the issue.
  const seed = createMemo<ProjectIssue | undefined>(previous => previous ?? props.issue);
  return <Show keyed when={seed()} fallback={
    <IssueSurface mount={props.mount} close={props.close}>
      <p id="missing-issue" tabIndex={-1} class="project-empty">This issue is no longer available.</p>
    </IssueSurface>
  }>
    {initial => <IssueEditor {...props} initial={initial} />}
  </Show>;
}

function IssueProject(props: { cwd: string }) {
  const appearance = () => projectAppearance(view.projectId);
  return <span class="issue-project-name" data-folder-color={appearance().color} title={props.cwd}>
    <ProjectMark icon={appearance().icon} /><span>{view.projectSessions[0]?.projectAlias || projectFolderName(props.cwd)}</span>
  </span>;
}

function IssueCrumb(props: {
  title: string; copyId?: string; status?: JSX.Element; parent?: boolean; sessionIssue?: number; disabled?: boolean; open?(): void;
}) {
  const [result, setResult] = createSignal("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  async function copy() {
    const id = props.copyId;
    if (!id) return;
    try {
      await copyText(id);
      setResult("Issue ID copied");
    } catch { setResult("Could not copy issue ID"); }
    clearTimeout(timer);
    timer = setTimeout(() => setResult(""), 1500);
  }
  const title = <Show when={props.open} fallback={
    <span class="project-crumb" aria-current="page"><span>{props.title}</span></span>
  }>{open =>
    <Button class="project-crumb" classList={{ "issue-session-crumb": !!props.sessionIssue }} data-number={props.sessionIssue}
      disabled={props.disabled} onClick={open()} aria-description={props.parent ? "Open parent issue" :
        props.sessionIssue ? "Return to issue" : "Back to issues"}><span>{props.title}</span></Button>
  }</Show>;
  return <div class="issue-crumb" classList={{ "issue-parent-crumb": props.parent }}>
    {props.status}
    <div class="issue-crumb-title">
      {props.parent ? title : <h2 id="project-issue-dialog-title">{title}</h2>}
      <Show when={props.copyId}>
        <Button class="button icon-button issue-copy-id" aria-description={props.copyId} onClick={copy}
          aria-label={result() || (props.parent ? "Copy parent issue ID" : "Copy issue ID")}>
          <Icon name={!result() ? "copy" : result() === "Issue ID copied" ? "check" : "close"} />
        </Button>
      </Show>
    </div>
  </div>;
}

function changeIssueStatus(p: PlanningProps, id: number, status: ProjectIssue["status"], note?: string) {
  const item = issueIndex(p.plan.issues).byId.get(id);
  if (!item || p.disabled) return;
  const next = { ...item, status };
  void p.save(updateIssue(p.plan, note ? recordActivity(next, note) : recordIssueUpdate(next, ["status"])));
}

function IssueHeader(props: {
  planning: PlanningProps; issue: Pick<ProjectIssue, "id" | "title" | "status">; parent?: ProjectIssue;
  disabled?: boolean; openParent(id: number): void; close(): void; actions?: JSX.Element;
}) {
  const p = props.planning;
  const expanded = () => issueAgentOpen() && view.issueAgent?.maximized;
  const disabled = () => !!props.disabled || p.disabled;
  function restore() {
    setView("issueAgent", "maximized", false);
    document.getElementById("issue-detail")?.focus({ preventScroll: true });
  }
  return <Portal mount={document.getElementById(expanded() ? "session-issue-header" : "project-issue-header")!}>
    <Icon name="forward" />
    <Show when={props.parent}>{parent => <>
      <IssueCrumb parent title={parent().title} copyId={issueKey(p.project, parent().id)} disabled={props.disabled}
        open={() => {
          const id = parent().id;
          if (expanded()) restore();
          props.openParent(id);
        }}
        status={<QuickIssueStatus issue={parent()} disabled={disabled()}
          change={(status, note) => changeIssueStatus(p, parent().id, status, note)} />} />
      <Icon name="forward" />
    </>}</Show>
    <IssueCrumb title={props.issue.title || "Issue"} copyId={issueKey(p.project, props.issue.id)}
      sessionIssue={expanded() ? props.issue.id : undefined} open={expanded() ? restore : props.parent ? undefined : props.close}
      status={<QuickIssueStatus issue={props.issue} disabled={disabled()}
        change={status => changeIssueStatus(p, props.issue.id, status)} />} />
    <Show when={!expanded() && props.actions}>{actions =>
      <Portal mount={document.getElementById("project-issue-actions")!}>{actions()}</Portal>
    }</Show>
  </Portal>;
}

export function IssueSurface(props: {
  mount: HTMLElement; header?: JSX.Element; close(): void; children: JSX.Element;
}) {
  return <>
    {props.header ?? <Portal mount={document.getElementById("project-issue-header")!}>
      <Icon name="forward" />
      <IssueCrumb title="Issue" open={props.close} />
    </Portal>}
    <Portal mount={props.mount}>
      <section class="modal plan-dialog plan-drawer issue-page" id="project-issue-dialog" aria-labelledby="project-issue-dialog-title"
        ref={el => queueMicrotask(() => el.querySelector<HTMLElement>("#issue-detail, #missing-issue")?.focus({ preventScroll: true }))}
        onKeyDown={event => {
          if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing &&
              event.currentTarget.contains(event.target) && !event.target.closest("[aria-expanded=true]")) {
            event.preventDefault();
            props.close();
          }
        }}>
        {props.children}
      </section>
    </Portal>
  </>;
}

type Progress = { total: number; done: number };

function SubIssueProgress(props: { progress: Progress }) {
  const total = createMemo(() => props.progress.total);
  const done = createMemo(() => props.progress.done);
  return <span class="sub-issue-progress">
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6.5" stroke="var(--line)" />
      <circle cx="8" cy="8" r="6.5" stroke="var(--plan-completed)" pathLength="100"
        stroke-dasharray={`${100 * done() / (total() || 1)} 100`} transform="rotate(-90 8 8)" />
    </svg>
    {done()}/{total()}
  </span>;
}

function IssueEditor(props: DetailProps & { initial: ProjectIssue }) {
  const p = props.planning;
  const index = createMemo(() => issueIndex(p.plan.issues));
  const saved = createMemo(() => index().byId.get(props.id));
  const initial = props.initial;
  const [draftTitle, setDraftTitle] = createSignal<string>();
  const [draft, setDraft] = createSignal<IssueEdit>({});
  const [labelText, setLabelText] = createSignal("");
  const [comment, setComment] = createSignal("");
  const [discard, setDiscard] = createSignal<() => void>();
  const deleteDialog = "project-issue-delete";
  const confirming = () => !!discard() || dialogOpen(deleteDialog);
  let actions!: HTMLButtonElement;
  const [saving, setSaving] = createSignal(false);
  const [removing, setRemoving] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [preparing, setPreparing] = createSignal(false);
  const [linking, setLinking] = createSignal(false);
  const [addingChild, setAddingChild] = createSignal(false);
  let canLeaveChild: (() => boolean) | undefined;
  let menuAction: "link" | "delete" | undefined;
  let addChild!: HTMLButtonElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<boolean> | undefined;
  let composing = false;
  let title!: HTMLTextAreaElement;
  let imagePicker!: HTMLInputElement;
  let base = initial;
  let disposed = false;
  onCleanup(() => { disposed = true; clearTimeout(timer); });
  const source = () => saved() ?? initial;
  const titleText = createMemo(() => draftTitle() ?? source().title);
  const trimmedTitle = createMemo(() => titleText().trim());
  const description = createMemo(() => draft().description ?? source().description);
  // Preserve the editor's own attachment array when a save returns equivalent images.
  const images = createMemo<ProjectIssue["images"]>(previous => {
    if ("images" in draft()) return draft().images;
    return different(previous, source().images) ? source().images : previous;
  });
  const key = (id: number) => issueKey(p.project, id);
  const parentId = createMemo(() => "parentId" in draft() ? draft().parentId : source().parentId);
  // Collect the family and reverse links in one pass when a save replaces the issue list.
  const related = createMemo(() => {
    const id = initial.id;
    const hasChildren = index().hasChildren.has(id);
    const parent = parentId();
    const children: ProjectIssue[] = [];
    const childProgress = { total: 0, done: 0 }, siblingProgress = { total: 0, done: 0 };
    const incoming = new Map<number, string>();
    for (const issue of p.plan.issues) {
      if (hasChildren && issue.parentId === id) {
        children.push(issue);
        countSubIssue(childProgress, issue);
      }
      if (parent && (issue.id === id || issue.parentId === parent)) countSubIssue(siblingProgress, issue);
      if (!issue.relations.length) continue;
      const link = issue.relations.find(item => item.issueId === id);
      if (link) incoming.set(issue.id, link.type === "Blocked by" ? "Blocks" : link.type);
    }
    return { children, childProgress, siblingProgress, incoming };
  });
  const children = createMemo(() => related().children, undefined, { equals: sameOrder });
  const childFold = createInventoryFold(() => props.childrenOpen, open => props.setChildrenOpen(open));
  const childIds = createMemo(() => childFold.mounted() ? children().map(item => item.id) : [], undefined, { equals: sameOrder });
  const childSessionIds = createMemo(() => {
    const ids: string[] = [];
    if (childFold.mounted()) for (const item of children()) {
      const id = item.sessionIds.at(-1);
      if (id) ids.push(id);
    }
    return ids;
  }, undefined, { equals: sameOrder });
  const childSessions = createMemo(() => {
    const ids = childSessionIds();
    if (!ids.length) return;
    const wanted = new Set(ids);
    const rows = new Map<string, SessionRow>();
    for (const row of view.projectSessions) {
      if (wanted.has(row.id)) rows.set(row.id, row);
      if (rows.size === wanted.size) break;
    }
    return rows;
  });
  const milestoneId = createMemo(() => "milestoneId" in draft() ? draft().milestoneId : source().milestoneId);
  const parent = createMemo(() => {
    const id = parentId();
    return id ? index().byId.get(id) : undefined;
  });
  const showParent = createMemo(() => !children().length &&
    p.plan.issues.some(item => !item.parentId && item.id !== initial.id));
  const [parentOpen, setParentOpen] = createSignal(false);
  const parents = createMemo(() => {
    if (!showParent()) return [];
    const current = parent();
    if (!parentOpen()) return current ? [issueChoice(p.project, current)] : [];
    return parentChoices(p.project, p.plan.issues, initial.id);
  });
  const changeParent = (id?: string) => edit({ parentId: id ? Number(id) : undefined });
  const committedLabels = createMemo(() => draft().labels ?? source().labels, undefined, { equals: sameOrder });
  const labels = createMemo(() => [...new Set([...committedLabels(), ...labelText().split(",").map(s => s.trim()).filter(Boolean)])]);
  const labelError = createMemo(() => labels().length > 20 ? "Use at most 20 labels." :
    labels().some(label => label.length > 40) ? "Labels must be 40 characters or shorter." : "");
  const current = {
    status: createMemo(() => source().status),
    priority: createMemo(() => draft().priority ?? source().priority),
    dueDate: createMemo(() => "dueDate" in draft() ? draft().dueDate : source().dueDate),
    relations: createMemo(() => draft().relations ?? source().relations, undefined, { equals: (a, b) => !different(a, b) }),
  };
  const menus = {
    id: initial.id,
    get title() { return titleText(); },
    get status() { return current.status(); },
    get priority() { return current.priority(); },
  };
  // Typing another character in a modified title shouldn't invalidate the other fields.
  const titleChanged = createMemo(() => trimmedTitle() !== source().title);
  const changed = createMemo(() => {
    const edits = draft();
    return names.filter(name => name === "title" ? titleChanged() : name in edits && different(edits[name], source()[name]));
  }, undefined, { equals: sameOrder });
  const dirty = () => !!changed().length || !!labelText().trim() || !!comment().trim() || preparing();
  const stale = createMemo(() => !saving() && (!saved() || changed().some(name =>
    name === "description" || name === "images"
      ? base.description !== source().description || different(base.images, source().images)
      : different(base[name], source()[name]))));
  const disabled = () => removing() || p.disabled;
  const valid = () => !disabled() && !preparing() && !composing && !stale() && !labelError() && !!trimmedTitle() &&
    description().length <= 32768;
  onCleanup(guardHistory(() => {
    if (removing() || saving()) return false;
    if (dirty() && (comment().trim() || failed() || !valid() || confirming())) return window.confirm("Discard unsaved issue changes?");
    commitLabels();
    if (changed().length) void save();
    return true;
  }));
  function queue() {
    clearTimeout(timer);
    if (!composing) timer = setTimeout(() => void save(), 500);
  }
  function beginEdit() {
    if (!saving() && !changed().length) base = source();
  }
  function edit(patch: IssueEdit) {
    beginEdit();
    setDraft(current => ({ ...current, ...patch }));
    if ("description" in patch) queue();
    else void save();
  }
  function commitLabels() {
    if (!labelText().trim() || labelError() || composing) return;
    const next = labels();
    setLabelText("");
    edit({ labels: next });
  }
  function reset() {
    clearTimeout(timer);
    base = source();
    batch(() => {
      setFailed(false);
      setDraftTitle(undefined);
      setDraft({});
      setLabelText("");
    });
  }
  async function leave(action: () => void) {
    if (removing() || canLeaveChild && !canLeaveChild()) return;
    commitLabels();
    if (dirty() && (!valid() || failed() || comment().trim())) { setDiscard(() => action); return; }
    if (await save() && !disposed && !dirty() && !confirming()) action();
  }
  const open = (id: number) => leave(() => p.openIssue(id));
  function back() {
    if (discard()) { setDiscard(undefined); queue(); }
    else leave(props.close);
  }
  function cancelDelete() {
    closeDialog(deleteDialog);
    actions.focus({ preventScroll: true });
    queue();
  }

  async function save(): Promise<boolean> {
    clearTimeout(timer);
    while (writing) {
      if (!await writing) return false;
    }
    if (disposed || removing() || confirming()) return false;
    if (!changed().length) return true;
    if (failed() || !valid()) return false;
    const snapshot = draft(), titleSnapshot = draftTitle();
    const next = { ...source(), ...snapshot, title: trimmedTitle() };
    const issue = recordIssueUpdate(next, changed(), fields);
    setSaving(true);
    writing = p.save(updateIssue(p.plan, issue));
    const ok = await writing;
    writing = undefined;
    if (disposed) return ok;
    batch(() => {
      if (ok) {
        base = issue;
        // Only release fields confirmed by this write, never later typing or a newer selection.
        if (titleSnapshot !== undefined && draftTitle() === titleSnapshot &&
            (titleSnapshot === issue.title || !title.matches(":focus"))) setDraftTitle(undefined);
        const written = Object.keys(snapshot) as (keyof IssueEdit)[];
        if (written.length) {
          const remaining = { ...draft() };
          for (const name of written) if (remaining[name] === snapshot[name]) delete remaining[name];
          setDraft(remaining);
        }
      } else {
        clearTimeout(timer);
        setFailed(true);
      }
      setSaving(false);
    });
    return ok;
  }
  async function deleteIssue() {
    if (!dialogOpen(deleteDialog) || removing() || saving() || p.disabled || !saved()) return;
    setRemoving(true);
    const ok = await p.save(removeIssue(p.plan, initial.id, key(initial.id)));
    if (disposed) return;
    setRemoving(false);
    if (ok) props.close();
  }

  function changeRelatedStatus(id: number, status: ProjectIssue["status"], note: string) {
    const item = index().byId.get(id);
    if (!item || disabled() || confirming() || item.parentId !== initial.id) return;
    changeIssueStatus(p, id, status, note);
  }

  return <IssueSurface mount={props.mount} close={back} header={<IssueHeader planning={p} issue={menus} parent={parent()}
    disabled={confirming() || removing() || !saved()} openParent={open} close={back}
    actions={
      <DropdownMenu modal={false} placement="bottom-end" gutter={4}>
        <DropdownMenu.Trigger ref={actions} class="button icon-button issue-actions" aria-label="Issue actions" disabled={confirming()}>
          <Icon name="ellipsis" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content class="context-menu" data-kb-top-layer="" ref={stabilizeMenuPointer}
            onCloseAutoFocus={event => {
              const action = menuAction;
              menuAction = undefined;
              if (action === "delete") {
                event.preventDefault();
                // Let the menu release focus and finish the touch click before opening the dialog.
                if (!disposed && saved()) openDialog(deleteDialog);
              } else if (action === "link") {
                event.preventDefault();
                // The menu can finish closing after the user has already started typing.
                if (document.activeElement === document.body || event.target instanceof Element && event.target.contains(document.activeElement)) {
                  document.getElementById("issue-relation-type")?.focus();
                }
              }
            }}>
            <Show when={p.plan.issues.length > 1}>
              <DropdownMenu.Item class="context-item" disabled={disabled()} onSelect={() => { if (setLinking(value => !value)) menuAction = "link"; }}>
                <Icon name="link" />{linking() ? "Hide link controls" : "Link issue"}
              </DropdownMenu.Item>
              <DropdownMenu.Separator class="context-separator" />
            </Show>
            <DropdownMenu.Item class="context-item issue-danger" disabled={disabled() || !saved() || addingChild()}
              onSelect={() => { menuAction = "delete"; }}><Icon name="trash" />Delete issue</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    } />}>
    <div class="issue-detail" id="issue-detail" tabIndex={-1} data-issue-id={initial.id} aria-busy={saving()}
      onCompositionStart={() => { composing = true; clearTimeout(timer); }}
      onCompositionEnd={() => { composing = false; queue(); }}
      onKeyDown={event => {
        if (event.defaultPrevented || event.isComposing || !event.currentTarget.contains(event.target) ||
            event.target.closest("[aria-expanded=true]")) return;
        if (event.key === "Escape" && issueAgentOpen() && !confirming()) {
          event.preventDefault();
          p.agent.close();
          return;
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && !confirming()) {
          event.preventDefault();
          commitLabels();
          void save();
        }
      }}>
      <IssueConfirmation id={deleteDialog} title={`Delete ${key(initial.id)}?`} action="Delete"
        description={children().length ? "Sub-issues will be kept. This can't be undone." : "This can't be undone."}
        busy={removing()} disabled={saving() || p.disabled || !saved()} confirm={deleteIssue} cancel={cancelDelete} />
      <Show when={discard()}>{action =>
        <div class="issue-confirm" role="alert">
          <span>Discard unsaved edits?</span>
          <Button class="button text-button" ref={el => queueMicrotask(() => el.focus())}
            onClick={back}>Cancel</Button>
          <Button class="button issue-danger" disabled={saving()} onClick={() => action()()}>Discard</Button>
        </div>
      }</Show>
      <IssueLayout inert={confirming()} heading={
        <div class="issue-heading">
          <textarea class="editor-title" id="issue-title" aria-label="Issue title" placeholder="Issue title"
            rows={1} autocomplete="off" maxLength={160} readOnly={disabled()}
            ref={el => {
              title = el;
              createRenderEffect(() => {
                const text = titleText();
                if (el.value !== text) el.value = text;
              });
            }}
            onInput={event => {
              const field = event.currentTarget;
              if (field.value.includes("\n")) field.value = field.value.replace(/\n/g, " ");
              beginEdit();
              setDraftTitle(field.value);
              queue();
            }}
            onBlur={() => { if (!composing) void save(); }}
            onKeyDown={event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void save(); } }} />
          <Show when={parent()}>{item =>
            <div class="issue-parent-line">
              <span class="issue-parent-label">Sub-issue of</span>
              <Button class="project-inline issue-parent-link" aria-label="Open parent issue" aria-description={item().title}
                onClick={() => open(item().id)}>
                <IssueStatusIcon status={item().status} /><span class="issue-key">{key(item().id)}</span>
                <span class="issue-parent-title">{item().title}</span>
              </Button>
              <SubIssueProgress progress={related().siblingProgress} />
            </div>
          }</Show>
          <Show when={!trimmedTitle()}><p class="project-problem" role="alert">Give this issue a title.</p></Show>
          <Show when={failed() && !stale()}>
            <div class="project-problem" role="alert">Issue not saved.
              <Button class="button text-button" onClick={() => { setFailed(false); void save(); }}>Retry</Button>
              <Button class="button text-button" onClick={reset}>Discard</Button>
            </div>
          </Show>
          <Show when={stale()}>
            <div class="project-problem" role="alert">
              {saved() ? "This issue changed. Copy your edits before reloading." : "This issue was deleted."}
              <Show when={saved()}><Button class="button text-button" onClick={reset}>Reload issue</Button></Show>
            </div>
          </Show>
        </div>
      } properties={
        <aside class="issue-properties chip-group" aria-label="Issue properties">
          <Show when={saved()}>{item =>
            <IssueSessions planning={p} issue={item()} dirty={dirty()} />
          }</Show>
          <h3>Properties</h3>
          <IssueMenus issue={menus} disabled={disabled()} change={patch => patch.status ? changeIssueStatus(p, initial.id, patch.status) : edit(patch)}
            priorityPlaceholder="Set priority" />
          <div id="issue-more-properties">
            <TargetDate id="issue-due-date" label="Due date" placeholder="Set due date" value={current.dueDate()} disabled={disabled()}
              change={date => edit({ dueDate: date || undefined })} />
            <Show when={showParent()}>
              <div class="issue-reference">
                <Picker id="issue-parent" label="Parent issue" search="Search parent issues" icon="fork" placeholder="Set parent"
                  value={parentId()?.toString()} clearable disabled={disabled() || addingChild()} options={parents()}
                  onOpenChange={setParentOpen} onChange={changeParent} />
              </div>
            </Show>
            <section classList={{ "issue-labels-row": showParent() !== (p.plan.milestones.length > 0) }}>
              <h3>Labels</h3>
              <div class="issue-labels">
                <For each={committedLabels()}>{label =>
                  <Button class="project-inline chip" disabled={disabled()} aria-label={`Remove label ${label}`}
                    onClick={() => edit({ labels: committedLabels().filter(item => item !== label) })}>{label}<Icon name="close" /></Button>
                }</For>
                <IssueLabelInput id="issue-labels" issues={p.plan.issues} labels={committedLabels()} value={labelText()}
                  disabled={disabled()} invalid={!!labelError()} input={setLabelText} commit={commitLabels} />
              </div>
            </section>
            <section>
              <h3>Project</h3>
              <IssueProject cwd={p.project.cwd} />
              <Show when={p.plan.milestones.length}>
                <div class="issue-milestone" data-empty={!milestoneId() && !parent()?.milestoneId}>
                  <IssueMilestone plan={p.plan} disabled={disabled()} placeholder="Set milestone"
                    parentMilestoneId={parent()?.milestoneId} value={milestoneId()} change={milestoneId => edit({ milestoneId })} />
                </div>
              </Show>
            </section>
          </div>
          <Show when={labelError()}><p class="project-problem" role="alert">{labelError()}</p></Show>
        </aside>
      }>
        <div class="issue-content">
          <IssueDescription pickerRef={el => { imagePicker = el; }} value={description()} disabled={disabled()} change={edit}
            images={images()} preparing={preparing()} setPreparing={busy => {
              setPreparing(busy);
              if (!busy && changed().length) queue();
            }} />
          <div class="issue-content-tools">
            <Button class="button chip icon-button" aria-label="Add issue images"
              disabled={disabled() || preparing()} onClick={() => imagePicker.click()}><Icon name="paperclip" /></Button>
          </div>
          <IssueRelations planning={p} id={initial.id} relations={current.relations()} incoming={related().incoming} disabled={disabled()}
            open={open} change={edit} linking={linking()} />
          <Show when={!parentId() || addingChild()}>
            <div class="issue-children">
              <Show when={children().length}>
                <Button class="project-inline sub-issue-toggle" aria-expanded={props.childrenOpen} onClick={childFold.toggle}>
                  Sub-issues<Icon name="caret" /><SubIssueProgress progress={related().childProgress} />
                </Button>
              </Show>
              <Button ref={addChild} class="button chip sub-issue-add" classList={{ "icon-button": !!children().length }}
                aria-label="Add sub-issue" aria-expanded={addingChild()}
                disabled={disabled() || props.full || !saved() || !!saved()?.parentId}
                onClick={() => {
                  props.setChildrenOpen(true);
                  if (addingChild()) document.getElementById("sub-issue-title")?.focus();
                  else setAddingChild(true);
                }}>
                <Icon name="plus" /><Show when={!children().length}>Add sub-issues</Show>
              </Button>
              <div ref={childFold.ref} class="sub-issue-list fold-body" inert={!props.childrenOpen}>
                <For each={childIds()}>{id => {
                  const item = createMemo<ProjectIssue>(previous => index().byId.get(id) ?? previous!);
                  return <div class="sub-issue-row">
                    <QuickIssueStatus issue={item()} disabled={disabled()} change={(status, note) => changeRelatedStatus(id, status, note)} />
                    <Button class="project-inline issue-link sub-issue-link" aria-label={`Open issue ${item().title}`} onClick={() => open(id)}>
                      <span>{item().title}</span>
                      <Show when={item().sessionIds.at(-1)} fallback={<Icon name="unassigned" />}>{sessionId =>
                        <SessionDot session={childSessions()?.get(sessionId())} />
                      }</Show>
                    </Button>
                  </div>;
                }}</For>
              </div>
              <Show when={addingChild()}>
                <CreateIssue planning={p} request={p.request} target={p.project} initial={{ parentId: initial.id }}
                  inline={check => { canLeaveChild = check; }}
                  close={() => { canLeaveChild = undefined; setAddingChild(false); addChild.focus({ preventScroll: true }); }} />
              </Show>
            </div>
          </Show>
          <Show when={saved()}>{item =>
            <IssueDiscussion planning={p} issue={item()} comment={comment()} setComment={setComment} />
          }</Show>
        </div>
      </IssueLayout>
    </div>
  </IssueSurface>;
}

function IssueRelations(props: {
  planning: Pick<PlanningProps, "plan" | "project">; id: number; relations: ProjectIssue["relations"];
  incoming: ReadonlyMap<number, string>;
  disabled: boolean; open?(id: number): void; change(patch: IssueEdit): void;
  linking: boolean;
}) {
  const p = props.planning;
  const [kind, setKind] = createSignal<typeof issueRelations[number]>("Blocked by");
  const title = (id: number) => `${issueKey(p.project, id)} · ${issueIndex(p.plan.issues).byId.get(id)?.title ?? ""}`;
  const mounted = createMemo<boolean>(seen => seen || props.linking, false);
  const targets = createMemo(() => {
    if (!props.linking) return [];
    const excluded = kind() === "Blocked by" ? dependents(p.plan.issues, props.id) : new Set([props.id]);
    for (const link of props.relations) excluded.add(link.issueId);
    return p.plan.issues.filter(issue => !excluded.has(issue.id));
  }, undefined, { equals: sameOrder });
  const sources = createMemo(() => [...props.incoming.keys()], undefined, { equals: sameOrder });
  return <Show when={p.plan.issues.some(item => item.id !== props.id)}>
    <div class="issue-relations" id="issue-links">
      <Show when={mounted()}>
        <div class="issue-select-pair chip-group" hidden={!props.linking}>
          <SelectControl id="issue-relation-type" label="Relation type" value={kind()} disabled={props.disabled}
            options={issueRelations.map(type => ({ value: type, label: type }))}
            onChange={value => setKind(issueRelations.find(type => type === value) ?? kind())} />
          <SearchSelectControl id="issue-relation" label="Related issue" placeholder="Link issue…" value={undefined}
            disabled={props.disabled || !targets().length || props.relations.length >= 64}
            options={targets().map(item => issueChoice(p.project, item))}
            onChange={id => props.change({ relations: [...props.relations, { type: kind(), issueId: Number(id) }] })} />
        </div>
      </Show>
      <For each={props.relations}>{link =>
        <div class="issue-link-row">
          <Button class="project-inline issue-link" disabled={!props.open} onClick={() => props.open?.(link.issueId)}>
            <span class="muted">{link.type}</span><span>{title(link.issueId)}</span>
          </Button>
          <Button class="button chip icon-button" aria-label={`Remove relation to ${issueKey(p.project, link.issueId)}`}
            disabled={props.disabled} onClick={() => props.change({ relations: props.relations.filter(item => item !== link) })}>
            <Icon name="close" />
          </Button>
        </div>
      }</For>
      <For each={sources()}>{source =>
        <Button class="project-inline issue-link" onClick={() => props.open?.(source)}>
          <span class="muted">{props.incoming.get(source)}</span><span>{title(source)}</span>
        </Button>
      }</For>
    </div>
  </Show>;
}
