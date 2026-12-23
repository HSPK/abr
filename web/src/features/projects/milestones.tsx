import { For, Show, batch, createEffect, createMemo, createSelector, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { removeMilestone, type ProjectMilestone, type ProjectPlan } from "../../../../src/protocol/projects.ts";
import { guardHistory, view } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { InventoryRow } from "../../components/inventory.tsx";
import { commandId } from "../../shared/command-id.ts";
import { sameOrder, startMilestoneDrag } from "../../shared/inventory-reorder.ts";
import { FormattedBody } from "./document-editor.tsx";
import { issueProgress } from "./issues-model.ts";
import { TargetDate } from "./plan-facts.tsx";
import { PlanSection } from "./plan-section.tsx";
import type { PlanningProps } from "./plan.ts";

function same(a?: ProjectMilestone, b?: ProjectMilestone) {
  return a?.title === b?.title && a?.description === b?.description && a?.targetDate === b?.targetDate;
}

function sameMilestones(previous: ProjectMilestone[], next: ProjectMilestone[]) {
  return previous === next || previous.length === next.length && previous.every((item, index) =>
    item.id === next[index].id && same(item, next[index]));
}

export function MilestoneMark(props: { percent?: number }) {
  const diamond = "M8 1.5 13 8 8 14.5 3 8Z";
  const percent = createMemo(() => props.percent);
  return <svg class="milestone-mark" viewBox="0 0 16 16" aria-hidden="true" data-complete={percent() === 100}>
    <Show when={percent() !== undefined} fallback={<path d={diamond} stroke="var(--muted)" stroke-dasharray="2 2" opacity=".65" />}>
      <path d={diamond} opacity=".28" />
      <path d={diamond} pathLength="100" stroke-dasharray={`${percent()} 100`} />
    </Show>
  </svg>;
}

export function milestoneChoices(plan: ProjectPlan) {
  return plan.milestones.map(item => ({
    value: item.id, label: item.title, icon: () => <MilestoneMark percent={issueProgress(plan, item.id).percent} />,
  }));
}

type MilestoneSummary = Pick<ReturnType<typeof issueProgress>, "total" | "percent">;

export function createMilestoneSummary(props: PlanningProps, id: string) {
  return createMemo<MilestoneSummary>(previous => {
    const { total, percent } = issueProgress(props.plan, id);
    return previous?.total === total && previous.percent === percent ? previous : { total, percent };
  });
}

export function MilestoneStats(props: { progress: MilestoneSummary }) {
  return <span class="milestone-stats">
    <span>{props.progress.total}</span> <span>{props.progress.total === 1 ? "issue" : "issues"}</span>
    {" · "}<span>{props.progress.percent}%</span>
  </span>;
}

export function MilestoneDate(props: {
  item: ProjectMilestone; disabled: boolean; compact?: boolean; change(date: string | undefined): void;
}) {
  return <TargetDate label={`Target date for ${props.item.title}`} placeholder="Set target date"
    value={props.item.targetDate} column={props.compact ? "compact" : "full"} disabled={props.disabled}
    change={date => props.change(date || undefined)} />;
}

export function createMilestoneOrder(props: PlanningProps) {
  const milestones = createMemo(() => props.plan.milestones, [], { equals: sameMilestones });
  const items = createMemo(() => new Map(milestones().map(item => [item.id, item])));
  const saved = createMemo(() => [...items().keys()], undefined, { equals: sameOrder });
  const [preview, setPreview] = createSignal<string[]>();
  const [dragging, setDragging] = createSignal<string | null>(null);
  const isDragging = createSelector(dragging);
  const ids = () => preview() ?? saved();
  let cancel: (() => void) | undefined;
  let suppressClick = false;
  createEffect(on(saved, () => cancel?.(), { defer: true }));
  onCleanup(() => cancel?.());

  function save(next: string[]) {
    if (props.disabled || sameOrder(next, saved())) return;
    void props.save({ ...props.plan, milestones: next.map(id => items().get(id)!) });
  }
  function row(id: string) {
    return {
      "data-milestone-id": id,
      get "data-dragging"() { return isDragging(id) || undefined; },
      onPointerDown(event: PointerEvent) {
        if (event.target instanceof HTMLInputElement || event.button !== 0 || !event.isPrimary) return;
        suppressClick = false;
        if (props.disabled || !items().has(id) || saved().length < 2) return;
        cancel?.();
        cancel = startMilestoneDrag({
          event, id, list: (event.currentTarget as HTMLElement).parentElement!,
          getVisibleIds: ids, getSavedOrder: ids, onOrderChange: setPreview,
          onDraggingChange: setDragging,
          onSuppressClick: () => { suppressClick = true; },
          onComplete: changed => batch(() => {
            cancel = undefined;
            if (changed) save(ids());
            setPreview(undefined);
          }),
        });
      },
      onKeyDown(event: KeyboardEvent) {
        if (event.target instanceof HTMLInputElement || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key) || dragging() || props.disabled) return;
        event.preventDefault();
        const next = [...saved()];
        const index = next.indexOf(id);
        const target = index + (event.key === "ArrowUp" ? -1 : 1);
        if (index < 0 || !next[target]) return;
        next.splice(index, 1);
        next.splice(target, 0, id);
        const trigger = event.target as HTMLElement;
        save(next);
        trigger.focus();
      },
    };
  }
  return { ids, items, row, suppress: (event: MouseEvent) => event.detail > 0 && suppressClick };
}

function MilestoneRow(props: PlanningProps & {
  order: ReturnType<typeof createMilestoneOrder>;
  id: string; item?: ProjectMilestone; selected: boolean; retain(): void; release(): void; focusAdd(): void;
}) {
  const empty = { id: props.id, title: "" };
  const [draft, setDraft] = createSignal<ProjectMilestone>();
  const value = (): ProjectMilestone => draft() ?? props.item ?? empty;
  const [writing, setWriting] = createSignal<ProjectMilestone>();
  const [queued, setQueued] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [creating, setCreating] = createSignal(!props.item);
  const editing = createMemo(() => creating() || props.selected);
  function setEditing(open: boolean) {
    props.editMilestone(open ? props.id : undefined);
    setCreating(false);
    if (!open) queueMicrotask(() => trigger?.focus({ preventScroll: true }));
  }
  const [confirm, setConfirm] = createSignal<"delete" | "discard">();
  const [removing, setRemoving] = createSignal(false);
  const progress = createMilestoneSummary(props, props.id);
  let base = props.item;
  // A later queued edit may still be displaying our optimistic value when a write fails.
  const problem = () => !failed() ? undefined : same(base, props.item) ? "failed" : "changed";
  const tooLong = createMemo(() => (value().description?.trim().length ?? 0) > 4096);
  let title!: HTMLTextAreaElement, description!: HTMLElement, trigger: HTMLButtonElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  if (creating()) createEffect(on(() => creating() && view.projectRoute, route => {
    if (!route || props.selected) return;
    if (!value().title.trim()) discard();
    else if (draft() && !problem()) queue(0);
    setCreating(false);
  }, { defer: true }));
  onCleanup(() => {
    disposed = true;
    clearTimeout(timer);
    if (view.signedIn && draft() && !problem()) void commit();
  });

  function discard() {
    clearTimeout(timer);
    setQueued(false);
    setFailed(false);
    setDraft(undefined);
    setConfirm(undefined);
    props.release();
  }
  function close() {
    if (removing()) return;
    if (confirm()) { setConfirm(undefined); return; }
    if (!value().title.trim() || tooLong()) {
      if (props.item || value().description || value().targetDate || writing()) {
        setConfirm("discard");
        return;
      }
      discard();
      props.focusAdd();
    } else if (draft() && !problem()) queue(0);
    setEditing(false);
  }
  function queue(delay = 500) {
    clearTimeout(timer);
    timer = setTimeout(() => setQueued(true), delay);
  }
  function edit(patch: Partial<ProjectMilestone>, composing = false) {
    setConfirm(undefined);
    if (!draft()) { base = props.item; props.retain(); }
    setDraft({ ...value(), ...patch });
    setQueued(false);
    if ("targetDate" in patch) queue(0);
    else if (composing || problem()) clearTimeout(timer);
    else queue();
  }
  async function commit() {
    setQueued(false);
    const snapshot = draft();
    if (!snapshot?.title.trim() || tooLong()) return;
    // On navigation the last keystrokes can follow an optimistic write still in flight.
    const expected = writing() ?? base;
    const current = props.plan.milestones.find(item => item.id === props.id);
    if (!same(expected, current)) { setFailed(true); return; }
    const next = { ...snapshot, title: snapshot.title.trim(), description: snapshot.description?.trim() || undefined };
    function finish() {
      // Don't trim a trailing space under the caret or replace newer typing.
      if (disposed || draft() !== snapshot || (!same(snapshot, next) && editing() && (title.matches(":focus") || description.matches(":focus")))) return;
      setDraft(undefined);
      props.release();
    }
    if (same(expected, next)) { finish(); return; }
    const milestones = current ? props.plan.milestones.map(item => item.id === props.id ? next : item)
      : [...props.plan.milestones, next];
    setWriting(next);
    const ok = await props.save({ ...props.plan, milestones });
    if (disposed) return;
    if (ok) {
      base = next;
      if (creating()) setEditing(true);
      finish();
    } else {
      clearTimeout(timer);
      setQueued(false);
      setFailed(true);
    }
    setWriting(undefined);
  }
  createEffect(() => {
    if (queued() && !writing() && !props.disabled && !problem()) untrack(() => void commit());
  });
  async function remove() {
    if (props.disabled || writing() || draft()) return;
    setRemoving(true);
    props.retain();
    const saved = await props.save(removeMilestone(props.plan, props.id));
    setRemoving(false);
    props.release();
    if (saved) { props.editMilestone(); props.focusAdd(); }
  }

  const recovery = () => <Show when={problem()}>
    <div class="project-problem" role="alert">
      {problem() === "changed" ? "Milestone changed elsewhere. Copy your edits before discarding." : "Milestone not saved."}
      <Show when={problem() === "failed"}>
        <Button class="button" onClick={() => { setFailed(false); queue(0); }}>Retry</Button>
      </Show>
      <Button class="button" onClick={discard}>Discard</Button>
    </div>
  </Show>;
  return <>
    <Show when={!editing() && (props.item || draft())}>
      <div class="plan-milestone" {...props.order.row(props.id)} aria-busy={!!writing()}>
        <InventoryRow ref={el => { trigger = el; }} class="milestone-open" title={value().title || "Untitled milestone"} aria-label={`Edit milestone ${value().title}`}
          onClick={event => { if (!props.order.suppress(event)) setEditing(true); }} meta={<Icon name="chevron" />}
          leading={<MilestoneMark percent={progress().percent} />} />
        <MilestoneDate item={value()} compact={view.compact} disabled={props.disabled || !props.item || !!problem()}
          change={targetDate => edit({ targetDate })} />
        <Button class="inventory-row plan-milestone-progress" aria-label={`View issues for ${value().title}`} disabled={!props.item}
          onClick={event => { if (!props.order.suppress(event)) props.filterMilestone(props.id); }}>
          <MilestoneStats progress={progress()} />
        </Button>
      </div>
      {recovery()}
    </Show>
    <Show when={editing()}><Editor /></Show>
  </>;

  function Editor() {
    let editor!: HTMLElement;
    const titleValue = createMemo(() => value().title);
    const descriptionValue = createMemo(() => value().description ?? "");
    onCleanup(guardHistory(() => {
      if (removing()) return false;
      if (!draft() || value().title.trim() && !tooLong() && !problem()) return true;
      return window.confirm("Leave this milestone with unsaved changes?");
    }));
    onMount(() => {
      const viewport = editor.closest<HTMLElement>(".project-scroll")!;
      title.focus({ preventScroll: true });
      // A phone keyboard can shrink the scrollport after the initial focus.
      const resize = new ResizeObserver(() => {
        const active = document.activeElement;
        if (active && editor.contains(active)) {
          (editor.offsetHeight <= viewport.clientHeight ? editor : active).scrollIntoView({ block: "nearest" });
        }
      });
      resize.observe(viewport);
      onCleanup(() => resize.disconnect());
    });
    return (
      <section ref={editor} class="plan-milestone milestone-editor" id="project-milestone-dialog" aria-label="Edit milestone"
        data-milestone-id={props.id} aria-busy={!!writing()} onKeyDown={event => {
          if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}>
        <MilestoneMark percent={progress().percent} />
        <div id="milestone-editor">
          <Show when={confirm()}>
            <div class="milestone-confirm" role="alert">
              <span>{confirm() === "delete" ? "Delete milestone? Issues will stay." : "Discard unsaved edits?"}</span>
              <Button class="button text-button" disabled={removing()} onClick={() => setConfirm(undefined)}>Cancel</Button>
              <Button class="button text-button" disabled={removing() || !!writing()}
                aria-label={confirm() === "delete" ? "Confirm delete milestone" : "Discard milestone"}
                onClick={() => {
                  if (confirm() === "delete") void remove();
                  else { discard(); setEditing(false); }
                }}>{confirm() === "delete" ? "Delete" : "Discard"}</Button>
            </div>
          </Show>
          <div inert={!!confirm()}>
            <textarea class="editor-title" rows={1} id="milestone-title" aria-label="Milestone title" placeholder="Untitled milestone"
              ref={title} maxLength={160} autocomplete="off" enterkeyhint="next" value={titleValue()}
              onInput={event => {
                const input = event.currentTarget;
                const text = input.value.replace(/\n/g, " ");
                if (input.value !== text) input.value = text;
                edit({ title: text }, event.isComposing);
              }}
              onCompositionEnd={() => queue()} onKeyDown={event => {
                if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                if (draft() && !problem()) queue(0);
                description.focus();
              }} />
            <FormattedBody label="Milestone description" placeholder="Describe the outcome…" locked={false}
              value={descriptionValue()} editorRef={view => { description = view.dom; }}
              change={(description, composing) => edit({ description }, composing)} />
            <Show when={tooLong()}><p class="project-problem" role="alert">Shorten the description to 4,096 Markdown characters.</p></Show>
            <div class="milestone-actions plan-actions">
              <TargetDate label="Milestone target date" value={value().targetDate}
                change={date => edit({ targetDate: date || undefined })} />
              <Show when={props.item}>
                <Button class="button icon-button" aria-label="Delete milestone" disabled={props.disabled || !!draft() || !!writing()}
                  onClick={() => setConfirm("delete")}><Icon name="trash" /></Button>
              </Show>
            </div>
            {recovery()}
          </div>
        </div>
        <Button class="button icon-button" aria-label="Close Milestone" disabled={removing()} onClick={close}><Icon name="chevron" /></Button>
      </section>
    );
  }
}

export function Milestones(props: PlanningProps) {
  const [creating, setCreating] = createSignal<string>();
  const [retained, setRetained] = createSignal<string[]>([]);
  const order = createMilestoneOrder(props);
  const selected = createSelector(() => props.editingMilestone);
  const items = order.items;
  const ids = createMemo(() => {
    const ordered = order.ids();
    const pending = retained();
    return pending.length ? [...new Set([...ordered, ...pending])] : ordered;
  }, undefined, { equals: sameOrder });
  let add!: HTMLButtonElement;
  const focusAdd = () => queueMicrotask(() => add.focus({ preventScroll: true }));
  createEffect(() => {
    if (!props.disabled && props.milestoneId && !items().has(props.milestoneId)) props.filterMilestone();
  });
  return <PlanSection title="Milestones">
    <div class="inventory-list milestone-list">
      <For each={ids()}>{id => {
        const item = createMemo(() => items().get(id), undefined, { equals: same });
        return <MilestoneRow {...props} order={order} id={id} item={item()} selected={selected(id)} focusAdd={focusAdd}
          retain={() => setRetained(ids => ids.includes(id) ? ids : [...ids, id])}
          release={() => {
            if (creating() === id) setCreating(undefined);
            setRetained(ids => ids.filter(key => key !== id));
          }} />;
      }}</For>
      <InventoryRow ref={add} class="plan-add" aria-label="New milestone" title="Milestone" leading={<Icon name="plus" />}
        disabled={props.disabled || !!creating() || items().size >= 64} onClick={() => {
          if (props.editingMilestone) props.editMilestone();
          const id = commandId();
          setCreating(id);
          setRetained(ids => [...ids, id]);
        }} />
    </div>
  </PlanSection>;
}
