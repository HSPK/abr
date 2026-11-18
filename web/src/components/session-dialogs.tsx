import { Button, Modal, Notice } from "./index.tsx";
import { view } from "../app/state.ts";
import type { ApplicationActions } from "../app/contracts.ts";
import { SessionRestartDialog } from "../features/sessions/restart.tsx";
import { TeamsDialog } from "../features/sessions/teams.tsx";
import { InventoryAliasDialog } from "../features/sessions/inventory-aliases.tsx";

export interface SessionDialogsProps { actions: () => ApplicationActions }

function InspectorDialog(props: SessionDialogsProps) {
  return <Modal id="inspector-dialog" class="inspector-dialog" title="Session info" titleId="inspector-heading" closeId="inspector-close" closeLabel="Close session info">
    <section id="session-inspector" class="session-inspector" aria-label="Session information">
      <dl class="session-info-fields">
        <div><dt>Name</dt><dd id="inspector-session-title">{view.inspector.title}</dd></div>
        <div><dt>Status</dt><dd id="inspector-session-status">{view.inspector.status}</dd></div>
        <div><dt>Source</dt><dd id="target-source">{view.inspector.source}</dd></div>
        <div><dt>Extension</dt><dd id="inspector-extension-version">{view.inspector.extensionVersion}</dd></div>
        <div><dt>Machine</dt><dd id="target-machine">{view.inspector.machine}</dd></div>
        <div><dt>Workspace</dt><dd><div class="info-workspace"><span id="target-path">{view.inspector.path}</span>
          <Button id="copy-workspace" class="button text-button compact" aria-label="Copy workspace path" hidden={!view.inspector.hasPath} onClick={() => props.actions().copyInspectorField("workspace")}>Copy</Button>
        </div><Notice id="workspace-copy-feedback" /></dd></div>
        <div><dt>Process</dt><dd id="target-pid">{view.inspector.pid}</dd></div>
        <div><dt>Access</dt><dd id="target-capability">{view.inspector.capability}</dd></div>
        <div><dt>Session ID</dt><dd><div class="info-workspace"><span id="inspector-session-id">{view.inspector.id}</span>
          <Button id="copy-session" class="button text-button compact" aria-label="Copy session ID" onClick={() => props.actions().copyInspectorField("session")}>Copy</Button>
        </div><Notice id="session-copy-feedback" /></dd></div>
        <div><dt>Generation</dt><dd id="target-generation">{view.inspector.generation}</dd></div>
      </dl>
    </section>
  </Modal>;
}

function InterruptDialog(props: SessionDialogsProps) {
  return <Modal id="interrupt-dialog" class="confirmation-dialog" title="Interrupt this session?" titleId="interrupt-title" initialFocus="cancel-interrupt">
    <p id="interrupt-description">The current operation may stop before its work is complete. This does not roll back changes already made.</p><div id="interrupt-target" class="dialog-target">{view.target.interruptTarget}</div><Notice id="interrupt-error" class="notice danger" alert />
    <div class="dialog-actions"><Button id="cancel-interrupt" class="button secondary" onClick={() => props.actions().cancelInterrupt()}>Keep running</Button><Button id="confirm-interrupt" class="button destructive" disabled={!view.controls.canInterrupt} onClick={() => props.actions().confirmInterrupt()}>Interrupt session</Button></div>
  </Modal>;
}

function AnnotationDialog(props: SessionDialogsProps) {
  return <Modal id="annotation-dialog" class="confirmation-dialog" title={view.editor.mode === "name" ? "Rename session" : "Session tags"} initialFocus={view.editor.mode === "name" ? "session-name" : "session-tags"}>
    <form class="annotation-form" onSubmit={event => props.actions().saveAnnotations(event)}>
      <input id="session-name" aria-label="Session name" maxLength={128} autocomplete="off" hidden={view.editor.mode !== "name"} placeholder={view.editor.title} disabled={view.editor.busy} />
      <label for="session-tags" hidden={view.editor.mode !== "tags"}>Tags</label>
      <input id="session-tags" maxLength={270} autocomplete="off" hidden={view.editor.mode !== "tags"} placeholder="work, review" disabled={view.editor.busy} />
      {view.editor.mode === "tags" && <p class="field-help">Up to 8 tags, separated by commas.</p>}
      <Notice id="annotation-error" class="notice danger" alert />
      <div class="dialog-actions"><Button class="button secondary" hidden={!view.editor.conflict} onClick={() => props.actions().reloadAnnotations()}>Reload latest</Button><Button class="button primary" type="submit" disabled={view.editor.busy || view.editor.conflict}>{view.editor.busy ? "Saving…" : "Save"}</Button></div>
    </form>
  </Modal>;
}

export function SessionDialogs(props: SessionDialogsProps) {
  return <><InspectorDialog actions={props.actions} /><InterruptDialog actions={props.actions} />
    <AnnotationDialog actions={props.actions} /><InventoryAliasDialog controller={props.actions().aliases} />
    <SessionRestartDialog controller={props.actions().sessionRestart} /><TeamsDialog controller={props.actions().teamsConnection} /></>;
}
