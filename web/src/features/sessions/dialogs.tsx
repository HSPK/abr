import { Button, DialogActions, Modal, Notice } from "../../components/index.ts";
import { view, setView } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { SessionUserSwitchDialog } from "./user-switch.tsx";
import { TeamsDialog } from "./teams.tsx";
import { SessionCloseDialog } from "./close-confirmation.tsx";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { sessionLaunchSchema, type WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { RequestFailure } from "../../shared/request.ts";
import { shortId } from "../../shared/short-id.ts";
import { machineError } from "../machines/types.ts";
import { MessageIssueDialog, SessionIssues } from "../projects/session-issues.tsx";

export interface SessionDialogsProps { actions: () => ApplicationActions }

/** Load launch metadata only while Info owns this exact session and cancel stale reads. */
function InspectorDialog(props: SessionDialogsProps) {
  const [launch, setLaunch] = createSignal<Extract<WorkspaceReply, { operation: "session-launch-info" }>["launch"]>();
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [revision, setRevision] = createSignal(0);
  createEffect(() => {
    const opened = view.signedIn && view.dialogs["inspector-dialog"], machineId = view.inspector.machineId, nativeSessionId = view.inspector.nativeSessionId;
    view.inspector.generation; revision();
    if (!opened && view.signedIn) return;
    setLaunch(undefined); setError(""); setLoading(false);
    setView("notices", "launch-copy-feedback", "");
    if (!opened || !machineId || !sessionLaunchSchema.shape.nativeSessionId.safeParse(nativeSessionId).success || !nativeSessionId) return;
    const controller = new AbortController();
    setLoading(true);
    void props.actions().machineRequest(machineId, { operation: "session-launch-info", nativeSessionId }, controller.signal).then(reply => {
      if (controller.signal.aborted) return;
      if (reply.operation !== "session-launch-info" || reply.nativeSessionId !== nativeSessionId) throw new RequestFailure("protocol");
      setLaunch(reply.launch);
    }).catch(failure => { if (!controller.signal.aborted) setError(machineError(failure)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    onCleanup(() => controller.abort());
  });
  return <Modal id="inspector-dialog" class="inspector-dialog" title="Session info" titleId="inspector-heading" closeId="inspector-close" closeLabel="Close session info">
    <section id="session-inspector" class="session-inspector" aria-label="Session information">
      <dl class="session-info-fields">
        <div><dt>Name</dt><dd id="inspector-session-title">{view.inspector.title}</dd></div>
        <div><dt>Status</dt><dd id="inspector-session-status">{view.inspector.status}</dd></div>
        <SessionIssues actions={props.actions} />
        <div><dt>User</dt><dd id="inspector-session-user">{view.inspector.user}</dd></div>
        <div><dt>Source</dt><dd id="target-source">{view.inspector.source}</dd></div>
        <div><dt>Extension</dt><dd id="inspector-extension-version">{view.inspector.extensionVersion}</dd></div>
        <div><dt>Machine</dt><dd id="target-machine">{view.inspector.machine}</dd></div>
        <div><dt>Workspace</dt><dd><div class="info-workspace"><span id="target-path">{view.inspector.path}</span>
          <Button id="copy-workspace" class="button text-button compact" aria-label="Copy workspace path" hidden={!view.inspector.hasPath} onClick={() => props.actions().copyInspectorField("workspace")}>Copy</Button>
        </div><Notice id="workspace-copy-feedback" class="field-help inspector-copy-feedback" /></dd></div>
        <div><dt>Process</dt><dd id="target-pid">{view.inspector.pid}</dd></div>
        <div><dt>Access</dt><dd id="target-capability">{view.inspector.capability}</dd></div>
        <div><dt>Session ID</dt><dd><div class="info-workspace"><span id="inspector-session-id">{view.inspector.id && shortId(view.inspector.id)}</span>
          <Button id="copy-session" class="button text-button compact" aria-label="Copy session ID" onClick={() => props.actions().copyInspectorField("session")}>Copy</Button>
        </div><Notice id="session-copy-feedback" class="field-help inspector-copy-feedback" /></dd></div>
        <div><dt>Generation</dt><dd id="target-generation">{view.inspector.generation}</dd></div>
        <div><dt>Launch</dt><dd class="info-launch-record"><div id="inspector-launch-method">
          <Show when={!loading()} fallback={<span role="status">Loading…</span>}>
            <Show when={!error()} fallback={<span role="alert">{error()} <Button class="button text-button compact" onClick={() => setRevision(value => value + 1)}>Retry</Button></span>}>
              {launch()?.launcher === "herdr" ? "Herdr" : launch()?.launcher ?? "Not recorded"}
            </Show>
          </Show>
        </div>
        <Show when={launch()}>{details => <>
          <div class="info-workspace"><span class="field-help">Attach command</span>
            <Button class="button text-button compact" aria-label="Copy attach command"
              onClick={() => props.actions().copyInspectorField("launch", details().attach)}>Copy</Button>
          </div>
          <pre class="session-attach-command"><code>{details().attach}</code></pre>
          <Notice id="launch-copy-feedback" class="field-help inspector-copy-feedback" />
        </>}</Show>
        </dd></div>
      </dl>
    </section>
  </Modal>;
}

function AnnotationDialog(props: SessionDialogsProps) {
  return <Modal id="annotation-dialog" class="confirmation-dialog" title={view.editor.mode === "name" ? "Rename session" : "Session tags"} initialFocus={view.editor.mode === "name" ? "session-name" : "session-tags"}>
    <form class="annotation-form" onSubmit={event => props.actions().saveAnnotations(event)}>
      <input id="session-name" aria-label="Session name" maxLength={128} autocomplete="off" hidden={view.editor.mode !== "name"} disabled={view.editor.busy} />
      <label for="session-tags" hidden={view.editor.mode !== "tags"}>Tags</label>
      <input id="session-tags" maxLength={270} autocomplete="off" hidden={view.editor.mode !== "tags"} placeholder="work, review" disabled={view.editor.busy} />
      {view.editor.mode === "tags" && <p class="field-help">Up to 8 tags, separated by commas.</p>}
      <Notice id="annotation-error" class="notice danger" alert />
      <DialogActions secondaryLabel="Reload latest" secondaryHidden={!view.editor.conflict}
        onSecondary={() => props.actions().reloadAnnotations()}
        primaryLabel="Save" primaryType="submit" primaryDisabled={view.editor.busy || view.editor.conflict} />
    </form>
  </Modal>;
}

export function SessionDialogs(props: SessionDialogsProps) {
  return <><InspectorDialog actions={props.actions} />
    <MessageIssueDialog actions={props.actions} />
    <AnnotationDialog actions={props.actions} />
    <SessionUserSwitchDialog controller={props.actions().sessionUserSwitch} />
    <SessionCloseDialog />
    <TeamsDialog controller={props.actions().teamsConnection} /></>;
}
