import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import { Button, LoadingPlaceholder, Modal } from "../../components/index.ts";
import { CompactNotice } from "../../components/compact-notice.tsx";
import { SearchSelectControl, SelectControl } from "../../components/select-control.tsx";
import { machineChoices, projectChoices } from "./project-choices.tsx";
import { activeDraft } from "./conversation-drafts.ts";
import { AgentSelect, type AgentChoice } from "./agent-choice.tsx";
import { closeDialog, openDialog, view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { commandId, supportsSecureIds } from "../../shared/command-id.ts";
import { normalizeAbsolutePath } from "../../shared/absolute-path.ts";
import { RequestFailure } from "../../shared/request.ts";
import { machineError } from "../machines/types.ts";
import { forkSessionTitle, launchProject, managerSessionName, pendingSessionTitle } from "../../../../src/protocol/session-names.ts";
import { sessionKey } from "../../../../src/protocol.ts";
import { tmuxTargetSchema, herdrTargetSchema, type ForkSource, type WorkspaceReply, type SessionLauncherKind, type TmuxTarget } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { TmuxTargetFields } from "./launch-settings.tsx";
import { HerdrTargetFields, type HerdrSelection } from "./herdr-target.tsx";
import "./create.css";

type Capabilities = Extract<WorkspaceReply, { operation: "session-capabilities" }>;
interface FailedLaunch {
  machine: string; cwd: string; launcher: SessionLauncherKind; tmux: TmuxTarget; herdr: HerdrSelection;
  customSpace: boolean; customHerdrSession: boolean; customTmux: boolean;
  message: string; unconfirmed: boolean; directoryError: boolean;
}
interface ForkTarget extends ForkSource { machineId: string; cwd: string; title: string }
const [forkTarget, setFixedTarget] = createSignal<ForkTarget>();
/** Clear previous fixed targets before opening a plain session form. */
export function openNewSessionDialog() {
  setFixedTarget(undefined);
  openDialog("new-session-dialog");
}
export function openForkDialog(source: ForkTarget) {
  setFixedTarget({ ...source });
  openDialog("new-session-dialog");
}
/** Start once, wait quietly and select only the exact registered session. */
export function NewSessionDialog(props: { actions: () => ApplicationActions }) {
  const [machine, setMachine] = createSignal("");
  const [native, setNative] = createSignal<AgentChoice>();
  const codex = () => native()?.agent === "codex";
  const [directory, setDirectory] = createSignal("");
  const [launcher, setLauncher] = createSignal<SessionLauncherKind>("tmux");
  const [tmux, setTmux] = createSignal<TmuxTarget>({ mode: "isolated" });
  const [launchId, setLaunchId] = createSignal("");
  const [herdr, setHerdr] = createSignal<HerdrSelection>({ session: "", space: { mode: "new", name: "" } });
  const [customSpace, setCustomSpace] = createSignal(false);
  const [customHerdrSession, setCustomHerdrSession] = createSignal(false);
  const [customTmux, setCustomTmux] = createSignal(false);
  const [herdrReady, setHerdrReady] = createSignal(false);
  const [capabilities, setCapabilities] = createSignal<Capabilities>();
  const [loading, setLoading] = createSignal(false);
  const [optionsError, setOptionsError] = createSignal("");
  const [refresh, setRefresh] = createSignal(0);
  const [directoryError, setDirectoryError] = createSignal("");
  function changeDirectory(path: string) {
    setDirectory(path);
    setDirectoryError("");
  }
  const [creating, setCreating] = createSignal(false);
  const [pendingHeight, setPendingHeight] = createSignal(0);
  const [attempted, setAttempted] = createSignal(false);
  const [error, setError] = createSignal<{ message: string; unconfirmed: boolean }>();
  const showError = (message: string, unconfirmed = false) => setError({ message, unconfirmed });
  const errorTitle = () => error()?.unconfirmed
    ? forkTarget() ? "Fork not confirmed" : "Session start not confirmed"
    : forkTarget() ? "Fork unavailable" : "Could not create session";
  const [launch, setLaunch] = createSignal<string>();
  let recovery: FailedLaunch | undefined;
  const [form, setForm] = createSignal<{ failed?: FailedLaunch; project?: { machineId: string; cwd: string } }>();
  const machines = createMemo(() => view.machine.all.filter(item => item.connected));
  const opened = () => view.signedIn && view.dialogs["new-session-dialog"];
  const projectPath = createMemo(() => {
    const cwd = directory().trim(), root = capabilities()?.root;
    return normalizeAbsolutePath(!cwd.startsWith("/") && root ? `${root}/${cwd}` : cwd) ?? cwd;
  });
  const projectName = createMemo(() => launchProject(projectPath(), opened() && projectPath()
    ? props.actions().aliases.name({ kind: "project", machineId: machine(), cwd: projectPath() }) : undefined));
  const initialTitle = createMemo(() => {
    const fork = forkTarget();
    if (fork) return forkSessionTitle(fork.title);
  });
  const herdrTarget = createMemo(() => herdrTargetSchema.safeParse({
    ...herdr(), tab: initialTitle() ?? pendingSessionTitle(launchId()),
  }).data);
  createEffect(on(projectName, project => {
    if (!customSpace()) setHerdr(value => ({ ...value, space: { mode: "new", name: project } }));
    if (!customTmux()) setTmux(value => value.mode === "shared" ? { ...value, session: managerSessionName(project) } : value);
  }));
  const projects = createMemo(() => opened() && !forkTarget()
    ? projectChoices(view.inventorySessions.filter(s => s.machineId === machine())) : []);
  const projectIdsByDirectory = createMemo(() => new Map(projects().map(p => [p.cwd, p.value])));
  const selectedProjectId = createMemo(() => projectIdsByDirectory().get(directory()));
  const launcherLabels = { tmux: "tmux", herdr: "Herdr" };
  const launchers = () => capabilities()?.launchers ?? [];
  const launcherAvailable = () => launchers().some(item => item.id === launcher() && item.available);
  const targetReady = () => launcher() !== "herdr" || Boolean(capabilities()?.herdrSessionSelection && herdrReady() && herdrTarget());
  const ready = () => capabilities()?.background && (codex() ||
    (native() || capabilities()?.available) && launcherAvailable() && targetReady());
  const forkAvailable = () => !forkTarget() || Boolean(capabilities()?.fork &&
    props.actions().sessionAvailable(forkTarget()!.sessionId, forkTarget()!.generation));
  let version = 0;
  createEffect(on(() => [opened(), view.signedIn] as const, ([isOpen, signedIn]) => {
    if (!isOpen) {
      version++; setForm(undefined);
      if (!signedIn) { setFixedTarget(undefined); recovery = undefined; }
      return;
    }
    const failed = recovery;
    recovery = undefined;
    const selected = !failed && !forkTarget() ? activeDraft() : undefined;
    const project = selected && { machineId: selected.machineId, cwd: selected.cwd };
    setMachine(failed?.machine ?? forkTarget()?.machineId ?? project?.machineId ?? machines().find(item => item.id === view.target.machineId)?.id ?? machines()[0]?.id ?? "");
    setCreating(false); setPendingHeight(0); setAttempted(failed?.unconfirmed ?? false); setLaunch(undefined); setLauncher("tmux"); setTmux({ mode: "isolated" }); setError(undefined);
    setLaunchId(supportsSecureIds() ? commandId() : "");
    setForm({ failed, project });
  }));
  createEffect(on([form, machine], ([current, id]) => {
    if (!current) return;
    setNative(!forkTarget() && current.project?.machineId === id ? activeDraft()?.native : undefined);
    const failed = current.failed?.machine === id ? current.failed : undefined;
    setCustomSpace(failed?.customSpace ?? false);
    setCustomHerdrSession(failed?.customHerdrSession ?? false);
    setHerdrReady(false);
    setError(failed && !failed.directoryError ? { message: failed.message, unconfirmed: failed.unconfirmed } : undefined);
    setDirectoryError(failed?.directoryError ? failed.message : "");
    setDirectory(failed?.cwd ?? forkTarget()?.cwd ?? (current.project?.machineId === id ? current.project.cwd : view.target.machineId === id ? view.target.path ?? "" : ""));
    setHerdr(failed?.herdr ?? { session: "", space: { mode: "new", name: projectName() } });
  }));
  createEffect(on([form, machine, refresh], ([current, id]) => {
    if (!current) return;
    const token = ++version;
    setCapabilities(undefined); setOptionsError(""); setLoading(Boolean(id));
    if (!id) return;
    const controller = new AbortController();
    const failed = current.failed?.machine === id ? current.failed : undefined;
    void props.actions().machineRequest(id, { operation: "session-capabilities" }, controller.signal).then(reply => {
      if (token !== version) return;
      if (reply.operation !== "session-capabilities") throw new RequestFailure("protocol");
      setCapabilities(reply);
      const preferred = failed?.launcher ?? (!forkTarget() && activeDraft()?.machineId === id ? activeDraft()?.launcher : undefined) ?? reply.settings?.defaultLauncher ?? "tmux";
      setLauncher(reply.launchers?.find(item => item.available && item.id === preferred)?.id
        ?? reply.launchers?.find(item => item.available)?.id ?? preferred);
      setTmux(failed?.tmux ?? reply.settings?.tmux ?? { mode: "isolated" });
      setCustomTmux(failed?.customTmux ?? (reply.settings?.tmux.mode === "shared"));
      const path = directory().trim(), root = reply.root;
      if (!forkTarget() && !path) setDirectory(root ?? "");
    }).catch(failure => {
      if (token !== version || controller.signal.aborted) return;
      setOptionsError(failure instanceof RequestFailure && failure.status === 404 && failure.code === "machine_workspace"
        ? "Launch options not found. Check the erga daemon installation on this machine."
        : `Could not load launch options. ${machineError(failure)}`);
    }).finally(() => {
      if (token !== version) return;
      setLoading(false);
      if (forkTarget() && opened() && document.activeElement === document.getElementById("new-session-dialog"))
        document.getElementById("new-session-launcher")?.focus({ preventScroll: true });
    });
    onCleanup(() => controller.abort());
  }));
  createEffect(() => {
    const pending = launch();
    view.inventoryRevision;
    if (!opened() || !pending || !props.actions().sessionAvailable(pending)) return;
    closeDialog("new-session-dialog");
    queueMicrotask(() => props.actions().selectSession(pending));
  });
  createEffect(on([opened, launch], ([open, pending]) => {
    if (!open || !pending || !native()) return;
    const timer = window.setTimeout(() => {
      setLaunch(undefined);
      showError("Session registration timed out. Check the selected agent on the machine.", true);
    }, 60000);
    onCleanup(() => clearTimeout(timer));
  }));
  /** Dismissal relinquishes selection, not the durable background launch. */
  async function create(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (!opened() || attempted() || launch() || !ready() || !machines().some(item => item.id === machine())) return;
    if (!forkAvailable()) { showError("The source session disconnected or changed, or this daemon does not support Fork. Reopen Fork."); return; }
    if (!supportsSecureIds()) { showError("Secure randomness is unavailable in this browser."); return; }
    const target = tmuxTargetSchema.safeParse(tmux());
    if (!codex() && launcher() === "tmux" && !target.success) { showError("Use 1–64 letters, digits, hyphens or underscores for the tmux socket and session names."); return; }
    const id = launchId(), machineId = machine(), cwd = directory().trim(), token = version, source = forkTarget();
    const choice = native();
    const agent = choice && { agent: choice.agent, revision: choice.revision };
    const selectedLauncher = launcher(), selectedHerdr = selectedLauncher === "herdr" ? herdrTarget() : undefined;
    const names = capabilities()?.launchNames ? { project: projectName(), title: initialTitle() } : undefined;
    const draft = { machine: machineId, cwd, launcher: selectedLauncher, tmux: tmux(), herdr: herdr(),
      customSpace: customSpace(), customHerdrSession: customHerdrSession(), customTmux: customTmux() };
    const pendingId = sessionKey(machineId, "extension", id);
    setAttempted(true); setError(undefined); setDirectoryError("");
    if (source || agent) {
      setPendingHeight(event.currentTarget.getBoundingClientRect().height);
      setCreating(true);
    } else {
      if (!props.actions().openWorkspace("sessions")) { setAttempted(false); return; }
      if (!props.actions().sessionCreations.begin(pendingId, machineId, projectPath())) {
        setAttempted(false); showError("Too many pending launches. Wait for a session to connect."); return;
      }
      closeDialog("new-session-dialog");
    }
    try {
      const reply = await props.actions().machineRequest(machineId, { ...(source
        ? { operation: "session-fork" as const, source: { sessionId: source.sessionId, generation: source.generation } }
        : { operation: "session-open" as const, cwd, native: agent }), id, launcher: codex() ? "tmux" : selectedLauncher,
        ...(names ? { names } : {}),
        ...(!codex() && selectedLauncher === "tmux" && target.success ? { tmux: target.data } : {}),
        ...(!codex() && selectedHerdr ? { herdr: selectedHerdr } : {}) });
      if (agent) {
        if (token !== version || !opened()) return;
        if (reply.operation !== "session-open" || reply.agent !== agent.agent || reply.id !== id ||
            (agent.agent === "claude" && reply.nativeSessionId !== id) ||
            reply.launcher !== (agent.agent === "codex" ? "app-server" : selectedLauncher))
          throw new RequestFailure("protocol");
        setLaunch(sessionKey(machineId, agent.agent, reply.nativeSessionId));
        return;
      }
      if (!source) {
        if (reply.operation !== "session-open" || reply.id !== id || reply.nativeSessionId !== id)
          throw new RequestFailure("protocol");
        props.actions().sessionCreations.confirm(pendingId, reply.cwd);
        return;
      }
      if (token !== version || !opened() || reply.operation !== "session-fork") return;
      setLaunch(sessionKey(machineId, "extension", reply.nativeSessionId));
    } catch (failure) {
      const rejected = failure instanceof RequestFailure &&
        (failure.kind === "auth" || failure.kind === "http" && [400, 403, 404, 413, 429].includes(failure.status));
      if (!source && !agent) {
        const message = machineError(failure);
        if (props.actions().sessionCreations.fail(pendingId)) {
          const directoryError = rejected && failure.code === "machine_workspace" && failure.status === 404 &&
            message === "File or directory no longer exists";
          recovery = { ...draft, message, unconfirmed: !rejected, directoryError };
          openNewSessionDialog();
        }
        return;
      }
      if (token !== version || !opened()) return;
      if (rejected) { setAttempted(false); setLaunchId(commandId()); }
      const message = machineError(failure);
      // A protocol mismatch prevents dispatch, but retrying the same fork cannot fix it.
      const notRequested = failure instanceof RequestFailure && failure.status === 409 &&
        failure.code === "machine_workspace" && message.includes("No fork was requested.");
      showError(message, !rejected && !notRequested);
    } finally { if (token === version) setCreating(false); }
  }
  return <Modal id="new-session-dialog" title={forkTarget() ? "Fork session" : "New session"} class="new-session-dialog form-dialog" closeId="new-session-close"
    initialFocus={forkTarget() ? "new-session-dialog" : "new-session-machine"}>
    <Show when={creating() || launch()} fallback={<form class="new-session-form modal-form" autocomplete="off" onSubmit={create}>
      <div class="new-session-grid">
        <div class="new-session-field"><label for="new-session-machine">Machine</label>
          <SelectControl id="new-session-machine" label="Machine" value={machine()} disabled={attempted() || Boolean(forkTarget())}
            options={machineChoices(machines())} onChange={setMachine} />
        </div>
        <Show when={!forkTarget()}><div class="new-session-field"><label for="new-session-agent">Agent</label>
          <AgentSelect id="new-session-agent" machine={machine()} request={props.actions().machineRequest}
            value={native()} change={setNative} disabled={attempted() || loading()} />
        </div></Show>
        <Show when={!codex()}><div class="new-session-field" classList={{ "new-session-wide": !forkTarget() }}><label for="new-session-launcher">Launch in</label>
          <SelectControl id="new-session-launcher" label="Launch in" value={launcher()} disabled={attempted() || !launchers().length}
            placeholder={loading() ? "Checking…" : "Unavailable"} describedBy={optionsError() ? "new-session-options-error" : undefined}
            options={launchers().map(item => ({ value: item.id, label: `${launcherLabels[item.id]}${item.available ? "" : " · Unavailable"}`, disabled: !item.available }))}
            onChange={value => { if (value === "tmux" || value === "herdr") setLauncher(value); }} />
        </div></Show>
        <Show when={optionsError()}>{message =>
          <div class="new-session-wide new-session-options-error" role="alert">
            <span id="new-session-options-error">{message()}</span>
            <Button class="button" type="button" onClick={() => setRefresh(value => value + 1)}>Retry</Button>
          </div>
        }</Show>
        <Show when={!forkTarget() && projects().length}><div class="new-session-field new-session-wide">
          <label for="new-session-project">Project</label>
          <SearchSelectControl id="new-session-project" label="Project" placeholder="Find a project by name or path…"
            options={projects()} value={selectedProjectId()} disabled={attempted() || loading()}
            onChange={id => { const project = projects().find(p => p.value === id); if (project) changeDirectory(project.cwd); }} />
        </div></Show>
        <div class="new-session-field new-session-wide"><label for="new-session-directory">Working directory</label>
          <input id="new-session-directory" value={directory()} placeholder={capabilities()?.root ?? "Directory on the selected machine"}
            spellcheck={false} aria-invalid={Boolean(directoryError())} aria-describedby={directoryError() ? "new-session-directory-error" : undefined}
            disabled={attempted() || loading() || Boolean(forkTarget())} onInput={event => changeDirectory(event.currentTarget.value)} />
          <Show when={directoryError()}>{message =>
            <p id="new-session-directory-error" class="field-help" role="alert">{message()}. Choose another directory.</p>
          }</Show>
        </div>
      </div>
      <Show when={!codex() && launcher() === "tmux" && capabilities()?.background}>
        <TmuxTargetFields value={tmux()} change={setTmux} disabled={attempted() || loading()}
          defaultSession={managerSessionName(projectName())} customSession={setCustomTmux} />
      </Show>
      <Show when={!codex() && launcher() === "herdr" && capabilities()?.herdrSessionSelection}>
        <HerdrTargetFields machineId={machine()} value={herdr()} change={setHerdr} actions={props.actions}
          project={projectName()} customSpace={customSpace()} setCustomSpace={setCustomSpace}
          customSession={customHerdrSession()} setCustomSession={setCustomHerdrSession}
          disabled={attempted() || loading()} ready={setHerdrReady} />
      </Show>
      <Show when={!codex() && launcher() === "herdr" && capabilities() && !capabilities()?.herdrSessionSelection}><p class="field-help">Update the daemon to choose an existing or new Herdr session.</p></Show>
      <Show when={!machines().length}><p class="field-help">Connect a machine first.</p></Show>
      <Show when={!native() && capabilities()?.reason}><p class="field-help">{capabilities()?.reason}</p></Show>
      <Show when={capabilities()?.available && !capabilities()?.background}><p class="field-help">Update the daemon for background sessions.</p></Show>
      <Show when={forkTarget() && capabilities() && !capabilities()?.fork}><p class="field-help">Update the owning daemon for independent session forks.</p></Show>
      <Show when={forkTarget() && capabilities()?.fork && !forkAvailable()}><p class="field-help">The source session disconnected or changed. Reopen Fork.</p></Show>
      <Show when={error()}>{notice => <div class="new-session-feedback" role="alert">
        <Show when={forkTarget()} fallback={<p>{errorTitle()}: {notice().message}</p>}>
          <CompactNotice kind="notification" label="Notification" title={errorTitle()} body={notice().message} />
        </Show>
        <Show when={notice().unconfirmed}><p class="field-help">Check the session list before trying again; no automatic retry.</p></Show>
      </div>}</Show>
      <Show when={!codex() && (native() || capabilities()?.available) && !launcherAvailable()}><p class="field-help">Choose an available launch method.</p></Show>
      <fieldset class="launch-actions" disabled={attempted() || loading() || !ready() || !forkAvailable() || !machines().some(item => item.id === machine())}>
        <Button class="button primary" type="submit">
          {forkTarget() ? "Fork session" : "Create session"}
        </Button>
      </fieldset>
    </form>}>
      <div class="new-session-startup" aria-busy="true" style={{ "min-height": `${pendingHeight()}px` }}>
        <LoadingPlaceholder variant="overlay" label={forkTarget() ? "Forking session" : "Creating session"} />
      </div>
    </Show>
  </Modal>;
}
