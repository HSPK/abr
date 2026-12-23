import { Show, createSignal, createUniqueId, onCleanup, onMount, type JSX } from "solid-js";
import { closeDialog, openDialog } from "../../app/state.ts";
import { Button, Icon, Modal } from "../../components/index.ts";
import { toggleInventorySection } from "../../components/inventory.tsx";

export function PlanDialog(props: {
  id: string; title: string; focus: string; close(): void; children: JSX.Element;
  drawer?: boolean; beforeTitle?: JSX.Element; actions?: JSX.Element; closeLabel?: string;
}) {
  onMount(() => openDialog(props.id));
  onCleanup(() => closeDialog(props.id));
  return <Modal id={props.id} class={`plan-dialog${props.drawer ? " plan-drawer" : ""}`} beforeTitle={props.beforeTitle}
    title={props.title} initialFocus={props.focus} actions={props.actions} closeLabel={props.closeLabel ?? `Close ${props.title}`}
    onRequestClose={props.close}>{props.children}</Modal>;
}

interface EditorActions {
  action: string; ariaLabel?: string; cancelDisabled?: boolean; confirmDisabled: boolean;
  cancel(): void;
}

export function PlanEditorActions(props: EditorActions & { confirm: "submit" | (() => void) }) {
  let cancel!: HTMLButtonElement;
  onMount(() => {
    if (props.confirm !== "submit") cancel.focus({ preventScroll: true });
  });
  return <>
    <Button ref={cancel} class="button text-button" type="button" disabled={props.cancelDisabled} onClick={props.cancel}>Cancel</Button>
    <Button class={props.confirm === "submit" ? "button primary" : "button plan-confirm-action"}
      type={props.confirm === "submit" ? "submit" : "button"} disabled={props.confirmDisabled}
      aria-label={props.ariaLabel} onClick={props.confirm === "submit" ? undefined : props.confirm}>
      {props.action}
    </Button>
  </>;
}

export function PlanConfirmation(props: EditorActions & { class: string; children: JSX.Element; confirm(): void }) {
  return <div class={`plan-inline-message ${props.class}`} role="alert">
    <span>{props.children}</span>
    <PlanEditorActions {...props} />
  </div>;
}

export function PlanSection(props: {
  title: string; actions?: JSX.Element; children: JSX.Element; collapsed?: boolean;
}) {
  const [expanded, setExpanded] = createSignal(!props.collapsed);
  const id = createUniqueId();
  let body!: HTMLDivElement;
  return <section class="plan-section" classList={{ "project-session-section": props.title === "Sessions" }}
    aria-label={`Project ${props.title.toLowerCase()}`}>
    <div class="project-section-title">
      <h2 aria-label={props.title}><Button class="plan-toggle" aria-label={`Toggle ${props.title.toLowerCase()}`} aria-expanded={expanded()} aria-controls={id}
        onClick={event => toggleInventorySection(body, event, () => setExpanded(value => !value))}>
        {props.title}<Icon name="caret" />
      </Button></h2>
      <Show when={props.actions}>{actions =>
        <div class="plan-actions" onClick={() => setExpanded(true)}>{actions()}</div>
      }</Show>
    </div>
    <div class="plan-section-body fold-body" ref={body} inert={!expanded()} id={id}>{props.children}</div>
  </section>;
}
