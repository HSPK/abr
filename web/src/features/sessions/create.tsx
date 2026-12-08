import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import { Button, LoadingPlaceholder, Modal } from "../../components/index.ts";
import { CompactNotice } from "../../components/compact-notice.tsx";
import { SearchSelectControl, SelectControl } from "../../components/select-control.tsx";
import { projectChoices } from "../../domain/project-groups.ts";
import { closeDialog, openDialog, view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { commandId, supportsSecureIds } from "../../shared/command-id.ts";
import { normalizeAbsolutePath } from "../../shared/absolute-path.ts";
import { RequestFailure } from "../../shared/request.ts";
import { machineError } from "../machines/types.ts";
import { sessionKey } from "../../../../src/protocol.ts";
import { tmuxTargetSchema, herdrTargetSchema, type HerdrTarget, type ForkSource, type WorkspaceReply, type SessionLauncherKind, type TmuxTarget } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { TmuxTargetFields } from "./launch-settings.tsx";
import { HerdrTargetFields } from "./herdr-target.tsx";
import "./create.css";

type Capabilities = Extract<WorkspaceReply, { operation: "session-capabilities" }>;
interface FailedLaunch { machine: string; cwd: string; launcher: SessionLauncherKind; tmux: TmuxTarget; herdr: HerdrTarget; message: string; unconfirmed: boolean }
interface ForkTarget extends ForkSource { machineId: string; cwd: string; title: string }
const [forkTarget, setForkTarget] = createSignal<ForkTarget>();
/** Clear previous fixed targets before opening a plain session form. */
export function openNewSessionDialog() {
  setForkTarget(undefined);
  openDialog("new-session-dialog");
}
export function openForkDialog(source: ForkTarget) {
  setForkTarget({ ...source });
  openDialog("new-session-dialog");
}
/** Start once, wait quietly and select only the exact registered session. */
export function NewSessionDialog(props: { actions: () => ApplicationActions }) {
  const [machine, setMachine] = createSignal("");
  const [directory, setDirectory] = createSignal("");
  const [launcher, setLauncher] = createSignal<SessionLauncherKind>("tmux");
  const [tmux, setTmux] = createSignal<TmuxTarget>({ mode: "isolated" });
  const [herdr, setHerdr] = createSignal<HerdrTarget>({ session: "", space: { mode: "new", name: "Copilot" }, tab: "Copilot" });
  const [herdrReady, setHerdrReady] = createSignal(false);
  const [capabilities, setCapabilities] = createSignal<Capabilities>();
  const [loading, setLoading] = createSignal(false);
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
  const [form, setForm] = createSignal<{ failed?: FailedLaunch }>();
  const machines = createMemo(() => view.machine.all.filter(item => item.connected));
  const opened = () => view.signedIn && view.dialogs["new-session-dialog"];
  const projects = createMemo(() => opened() && !forkTarget()
    ? projectChoices(view.spaces.sessions.filter(s => s.machineId === machine())) : []);
  const launcherLabels = { tmux: "tmux", herdr: "Herdr" };
  const launchers = () => capabilities()?.launchers ?? [];
  const launcherAvailable = () => launchers().some(item => item.id === launcher() && item.available);
  const targetReady = () => launcher() !== "herdr" || Boolean(capabilities()?.herdrSessionSelection && herdrReady() && herdrTargetSchema.safeParse(herdr()).success);
  const forkAvailable = () => !forkTarget() || Boolean(capabilities()?.fork &&
    props.actions().sessionAvailable(forkTarget()!.sessionId, forkTarget()!.generation));
  const fixedTarget = () => forkTarget();
  let version = 0;
  createEffect(on(() => [opened(), view.signedIn] as const, ([isOpen, signedIn]) => {
    if (!isOpen) { version++; setForm(undefined); if (!signedIn) setForkTarget(undefined); return; }
    const failed = recovery;
    recovery = undefined;
    setMachine(failed?.machine ?? fixedTarget()?.machineId ?? machines().find(item => item.id === view.target.machineId)?.id ?? machines()[0]?.id ?? "");
    setCreating(false); setPendingHeight(0); setAttempted(failed?.unconfirmed ?? false); setLaunch(undefined); setLauncher("tmux"); setTmux({ mode: "isolated" }); setError(undefined);
    setHerdr({ session: "", space: { mode: "new", name: "Copilot" }, tab: "Copilot" }); setHerdrReady(false);
    setForm({ failed });
  }));
  createEffect(on([form, machine], ([current, id]) => {
    if (!current || !id) return;
    const token = ++version, controller = new AbortController();
    const failed = current.failed?.machine === id ? current.failed : undefined;
    setHerdr(failed?.herdr ?? { session: "", space: { mode: "new", name: "Copilot" }, tab: "Copilot" }); setHerdrReady(false);
    setCapabilities(undefined); setLoading(true); setError(failed ? { message: failed.message, unconfirmed: failed.unconfirmed } : undefined);
    setDirectory(failed?.cwd ?? fixedTarget()?.cwd ?? (view.target.machineId === id ? view.target.path ?? "" : ""));
    void props.actions().machineRequest(id, { operation: "session-capabilities" }, controller.signal).then(reply => {
      if (token !== version || reply.operation !== "session-capabilities") return;
      setCapabilities(reply);
      const preferred = failed?.launcher ?? reply.settings?.defaultLauncher ?? "tmux";
      setLauncher(reply.launchers?.find(item => item.available && item.id === preferred)?.id
        ?? reply.launchers?.find(item => item.available)?.id ?? preferred);
      setTmux(failed?.tmux ?? reply.settings?.tmux ?? { mode: "isolated" });
      const path = directory().trim(), root = reply.root;
      if (!fixedTarget() && !path) setDirectory(root ?? "");
    }).catch(failure => { if (token === version && !controller.signal.aborted) showError(machineError(failure)); })
      .finally(() => {
        if (token !== version) return;
        setLoading(false);
        if (fixedTarget() && opened() && document.activeElement === document.getElementById("new-session-dialog"))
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
  /** Dismissal relinquishes selection, not the durable background launch. */
  async function create(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (!opened() || attempted() || launch() || !capabilities()?.background || !capabilities()?.available || !launcherAvailable() || !targetReady() || !machines().some(item => item.id === machine())) return;
    if (!forkAvailable()) { showError("The source session disconnected or changed, or this daemon does not support Fork. Reopen Fork."); return; }
    if (!supportsSecureIds()) { showError("Secure randomness is unavailable in this browser."); return; }
    const target = tmuxTargetSchema.safeParse(tmux());
    if (launcher() === "tmux" && !target.success) { showError("Use 1–64 letters, digits, hyphens or underscores for the tmux socket and session names."); return; }
    const id = commandId(), machineId = machine(), cwd = directory().trim(), token = version, source = forkTarget();
    const selectedLauncher = launcher(), herdrTarget = selectedLauncher === "herdr" ? herdrTargetSchema.parse(herdr()) : undefined;
    const draft = { machine: machineId, cwd, launcher: selectedLauncher, tmux: tmux(), herdr: herdr() };
    const pendingId = sessionKey(machineId, "extension", id);
    setAttempted(true); setError(undefined);
    if (source) {
      setPendingHeight(event.currentTarget.getBoundingClientRect().height);
      setCreating(true);
    } else {
      const root = capabilities()?.root;
      const projectPath = normalizeAbsolutePath(!cwd.startsWith("/") && root ? `${root}/${cwd}` : cwd) ?? cwd;
      if (!props.actions().sessionCreations.begin(pendingId, machineId, projectPath)) {
        setAttempted(false); showError("Too many pending launches. Wait for a session to connect."); return;
      }
      closeDialog("new-session-dialog");
    }
    try {
      const reply = await props.actions().machineRequest(machineId, { ...(source
        ? { operation: "session-fork" as const, source: { sessionId: source.sessionId, generation: source.generation } }
        : { operation: "session-open" as const, cwd }), id, launcher: selectedLauncher,
        ...(selectedLauncher === "tmux" && target.success ? { tmux: target.data } : {}),
        ...(herdrTarget ? { herdr: herdrTarget } : {}) });
      if (!source) {
        if (reply.operation !== "session-open" || reply.id !== id || reply.nativeSessionId !== id)
          throw new RequestFailure("protocol");
        props.actions().sessionCreations.confirmDirectory(pendingId, reply.cwd);
        return;
      }
      if (token !== version || !opened() || reply.operation !== "session-fork") return;
      setLaunch(sessionKey(machineId, "extension", reply.nativeSessionId));
    } catch (failure) {
      const rejected = failure instanceof RequestFailure &&
        (failure.kind === "auth" || failure.kind === "http" && [400, 403, 404, 413, 429].includes(failure.status));
      if (!source) {
        const message = machineError(failure);
        const label = rejected ? "Could not create session" : "Session start not confirmed; nothing was resent";
        if (props.actions().sessionCreations.fail(pendingId, `${label}: ${message}`)) {
          recovery = { ...draft, message, unconfirmed: !rejected };
          openNewSessionDialog();
        }
        return;
      }
      if (token !== version || !opened()) return;
      if (rejected) setAttempted(false);
      showError(machineError(failure), !rejected);
    } finally { if (token === version) setCreating(false); }
  }
  return <Modal id="new-session-dialog" title={forkTarget() ? "Fork session" : "New session"} class="new-session-dialog form-dialog" closeId="new-session-close"
    initialFocus={fixedTarget() ? "new-session-dialog" : "new-session-machine"}>
    <Show when={creating() || launch()} fallback={<form class="new-session-form modal-form" onSubmit={create}>
      <div class="new-session-grid">
        <div class="new-session-field"><label for="new-session-machine">Machine</label>
          <SelectControl id="new-session-machine" label="Machine" value={machine()} disabled={attempted() || Boolean(fixedTarget())}
            options={machines().map(item => ({ value: item.id, label: item.alias || item.hostname || item.id }))} onChange={setMachine} />
        </div>
        <div class="new-session-field"><label for="new-session-launcher">Launch in</label>
          <SelectControl id="new-session-launcher" label="Launch in" value={launcher()} disabled={attempted() || loading()}
            options={launchers().map(item => ({ value: item.id, label: `${launcherLabels[item.id]}${item.available ? "" : " · Unavailable"}`, disabled: !item.available }))}
            onChange={value => { if (value === "tmux" || value === "herdr") setLauncher(value); }} />
        </div>
        <Show when={!fixedTarget() && projects().length}><div class="new-session-field new-session-wide">
          <label for="new-session-project">Project</label>
          <SearchSelectControl id="new-session-project" label="Project" placeholder="Find a project by name or path…"
            options={projects()} value={projects().find(p => p.path === directory())?.value} disabled={attempted() || loading()}
            onChange={id => { const project = projects().find(p => p.value === id); if (project) setDirectory(project.path); }} />
        </div></Show>
        <div class="new-session-field new-session-wide"><label for="new-session-directory">Working directory</label>
          <input id="new-session-directory" value={directory()} placeholder={capabilities()?.root ?? "Directory on the selected machine"}
            disabled={attempted() || loading() || Boolean(fixedTarget())} onInput={event => setDirectory(event.currentTarget.value)} />
        </div>
      </div>
      <Show when={launcher() === "tmux" && capabilities()?.background}><TmuxTargetFields value={tmux()} change={setTmux} disabled={attempted() || loading()} /></Show>
      <Show when={launcher() === "herdr" && capabilities()?.herdrSessionSelection}>
        <HerdrTargetFields machineId={machine()} value={herdr()} change={setHerdr} actions={props.actions}
          disabled={attempted() || loading()} ready={setHerdrReady} />
      </Show>
      <Show when={launcher() === "herdr" && capabilities() && !capabilities()?.herdrSessionSelection}><p class="field-help">Update the daemon to choose an existing or new Herdr session.</p></Show>
      <Show when={loading()}><p class="field-help" role="status">Checking launch options…</p></Show>
      <Show when={!machines().length}><p class="field-help">Connect a machine first.</p></Show>
      <Show when={capabilities()?.reason}><p class="field-help">{capabilities()?.reason}</p></Show>
      <Show when={capabilities()?.available && !capabilities()?.background}><p class="field-help">Update the daemon for background sessions.</p></Show>
      <Show when={forkTarget() && capabilities() && !capabilities()?.fork}><p class="field-help">Update the owning daemon for independent session forks.</p></Show>
      <Show when={forkTarget() && capabilities()?.fork && !forkAvailable()}><p class="field-help">The source session disconnected or changed. Reopen Fork.</p></Show>
      <Show when={error()}>{notice => <div class="new-session-feedback" role="alert">
        <CompactNotice kind="notification" label="Notification" title={errorTitle()} body={notice().message} />
        <Show when={notice().unconfirmed}><p class="field-help">Check the session list before trying again; no automatic retry.</p></Show>
      </div>}</Show>
      <Show when={capabilities()?.available && !launcherAvailable()}><p class="field-help">Choose an available launch method.</p></Show>
      <Button class="button primary" type="submit" disabled={attempted() || loading() || !capabilities()?.background || !capabilities()?.available || !launcherAvailable() || !targetReady() || !forkAvailable() || !machines().some(item => item.id === machine())}>
        {forkTarget() ? "Fork session" : "Create session"}
      </Button>
    </form>}>
      <div class="new-session-startup" aria-busy="true" style={{ "min-height": `${pendingHeight()}px` }}>
        <LoadingPlaceholder variant="overlay" label={forkTarget() ? "Forking session" : "Creating session"} />
      </div>
    </Show>
  </Modal>;
}
