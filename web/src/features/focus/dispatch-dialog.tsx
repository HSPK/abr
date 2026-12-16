import { Show, createEffect, createMemo, createSignal } from "solid-js";
import { sessionKey } from "../../../../src/protocol.ts";
import type { FocusSessionLink, FocusTask } from "../../../../src/protocol/focus-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { closeDialog, view } from "../../app/state.ts";
import { Icon } from "../../components/icon.tsx";
import { Modal } from "../../components/modal.tsx";
import { SearchSelectControl, SelectControl } from "../../components/select-control.tsx";
import { commandId } from "../../shared/command-id.ts";
import type { FocusData } from "./document.ts";

function shortDir(cwd: string) {
  const parts = cwd.replace(/\/+$/, "").split("/").filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

function buildBrief(task: FocusTask) {
  const lines = [`[Focus Task] ${task.title}`];
  if (task.progressNote.trim()) lines.push(`Current progress: ${task.progressNote.trim()}`);
  if (task.nextStep.trim()) lines.push(`Next step: ${task.nextStep.trim()}`);
  if (task.context.trim()) lines.push(`\nContext:\n${task.context.trim().slice(0, 1200)}`);
  lines.push("\nInstruction: ");
  return lines.join("\n");
}

export function DispatchDialog(props: {
  task: FocusTask;
  links: FocusSessionLink[];
  initialSessionId?: string;
  initialMode?: "send" | "launch";
  data: FocusData;
  actions: ApplicationActions;
  onLaunched(taskId: string, sessionId: string): void;
}) {
  const [tab, setTab] = createSignal<"send" | "launch">(props.initialMode ?? "send");
  const [targetId, setTargetId] = createSignal(props.initialSessionId ?? "");
  const [prompt, setPrompt] = createSignal(buildBrief(props.task));
  const [mode, setMode] = createSignal<"immediate" | "enqueue">("immediate");
  const [sending, setSending] = createSignal(false);
  const [error, setError] = createSignal("");
  const [sentTo, setSentTo] = createSignal<{ sessionId: string; status: string }>();

  // Launch new session state
  const [machine, setMachine] = createSignal(view.machine.all.find(m => m.connected)?.id ?? "");
  const [cwd, setCwd] = createSignal("");
  const [launcher, setLauncher] = createSignal<"tmux" | "herdr">("tmux");

  createEffect(() => {
    setTab(props.initialMode ?? "send");
    setTargetId(props.initialSessionId || props.links[0]?.sessionId || "");
    setPrompt(buildBrief(props.task));
    setError("");
    setSentTo(undefined);
  });

  const sessionOptions = createMemo(() => {
    const linkedIds = new Set(props.links.map(l => l.sessionId));
    return view.spaces.sessions
      .filter(s => s.connected && s.machineConnected)
      .sort((a, b) => Number(linkedIds.has(b.id)) - Number(linkedIds.has(a.id)))
      .map(s => {
        const prefix = linkedIds.has(s.id) ? "[Linked] " : "";
        return { value: s.id, label: `${prefix}${s.title}`, detail: `${s.machineName} · ${shortDir(s.cwd)}` };
      });
  });

  const targetSession = createMemo(() => view.spaces.sessions.find(s => s.id === targetId()));
  const machines = createMemo(() => view.registry.machines.map(m => ({ value: m.id, label: m.label })));

  async function send(e: Event) {
    e.preventDefault();
    const target = targetSession();
    if (!target || !target.connected || !target.machineConnected) {
      setError("Choose a connected session."); return;
    }
    setSending(true); setError(""); setSentTo(undefined);
    try {
      const result = await props.actions.dispatchFocusPrompt({ sessionId: target.id, generation: target.generation }, prompt(), mode());
      if (result.status === "rejected") {
        setError(result.error || "Session rejected the instruction. No retry was sent.");
        return;
      }
      // If dispatching to an unlinked session, automatically attach it to this task.
      if (!props.links.some(l => l.sessionId === target.id)) {
        await props.data.commit([{ type: "link_session", taskId: props.task.id, link: { id: commandId(), sessionId: target.id } }]);
      }
      setSentTo({ sessionId: target.id, status: result.status });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Dispatch failed.");
    } finally {
      setSending(false);
    }
  }

  async function launch(e: Event) {
    e.preventDefault();
    if (!machine()) { setError("Choose a connected machine."); return; }
    setSending(true); setError("");
    try {
      const nativeId = commandId();
      const reply = await props.actions.machineRequest(machine(), {
        operation: "session-open",
        id: nativeId,
        cwd: cwd().trim() || undefined,
        launcher: launcher(),
      });
      if (reply.operation !== "session-open") throw new Error("Unexpected launcher response.");
      const sid = sessionKey(machine(), "extension", reply.nativeSessionId);
      props.onLaunched(props.task.id, sid);
      closeDialog("focus-dispatch-dialog");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not launch session.");
    } finally {
      setSending(false);
    }
  }

  return <Modal id="focus-dispatch-dialog" title={`Dispatch — ${props.task.title}`}>
    <div class="focus-form modal-form focus-dispatch-dialog">
      <div class="focus-segmented" role="tablist">
        <button type="button" role="tab" aria-selected={tab() === "send"} onClick={() => { setTab("send"); setError(""); }}>
          <Icon name="arrow" /><span>Existing session</span>
        </button>
        <button type="button" role="tab" aria-selected={tab() === "launch"} onClick={() => { setTab("launch"); setError(""); }}>
          <Icon name="plus" /><span>New session</span>
        </button>
      </div>

      <Show when={tab() === "send"} fallback={
        <form class="focus-subform" onSubmit={launch}>
          <div class="focus-form-field">
            <label for="focus-launch-machine">Machine</label>
            <SelectControl id="focus-launch-machine" label="Machine" placeholder="Choose machine…"
              value={machine() || undefined} options={machines()} onChange={v => setMachine(v ?? "")} />
          </div>
          <div class="focus-form-field">
            <label for="focus-launch-cwd">Working directory</label>
            <input id="focus-launch-cwd" value={cwd()} placeholder="Default machine workspace" maxLength={4096}
              onInput={e => setCwd(e.currentTarget.value)} />
          </div>
          <div class="focus-form-field">
            <label for="focus-launch-kind">Launcher</label>
            <SelectControl id="focus-launch-kind" label="Launcher" value={launcher()}
              options={[{ value: "tmux", label: "tmux" }, { value: "herdr", label: "Herdr" }]}
              onChange={v => setLauncher((v as "tmux" | "herdr") || "tmux")} />
          </div>
          <Show when={error()}><p class="focus-alert" role="alert">{error()}</p></Show>
          <div class="focus-dialog-footer">
            <button class="button primary" disabled={!machine() || sending()}>
              {sending() ? "Starting…" : "Launch & link session"}
            </button>
          </div>
        </form>
      }>
        <form class="focus-subform" onSubmit={send}>
          <div class="focus-form-field">
            <label for="focus-dispatch-target">Target session</label>
            <SearchSelectControl id="focus-dispatch-target" label="Target session" placeholder="Choose connected session…"
              value={targetId() || undefined} options={sessionOptions()} onChange={setTargetId} />
          </div>
          <div class="focus-form-field">
            <label for="focus-dispatch-prompt">Instruction</label>
            <textarea id="focus-dispatch-prompt" rows={7} required maxLength={65536} value={prompt()}
              onInput={e => setPrompt(e.currentTarget.value)} />
          </div>
          <div class="focus-dispatch-options">
            <div class="focus-meta-select">
              <SelectControl id="focus-dispatch-mode" label="Delivery mode" value={mode()} sameWidth={false}
                options={[{ value: "immediate", label: "Send immediately" }, { value: "enqueue", label: "Queue after current turn" }]}
                onChange={v => setMode((v as "immediate" | "enqueue") || "immediate")} />
            </div>
          </div>
          <Show when={error()}><p class="focus-alert" role="alert">{error()}</p></Show>
          <Show when={sentTo()}>{s =>
            <div class="focus-sent-banner">
              <span>Delivered ({s().status}).</span>
              <button type="button" class="button compact secondary" onClick={() => {
                closeDialog("focus-dispatch-dialog");
                props.actions.openFocusSession(s().sessionId, undefined, true);
              }}>Open session</button>
            </div>
          }</Show>
          <div class="focus-dialog-footer">
            <button class="button primary" disabled={!targetSession() || !prompt().trim() || sending()}>
              {sending() ? "Sending…" : "Send instruction"}
            </button>
          </div>
        </form>
      </Show>
    </div>
  </Modal>;
}
