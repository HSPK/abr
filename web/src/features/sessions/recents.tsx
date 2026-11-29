import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { Button, Icon, Modal } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { closeDialog, view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { sessionKey } from "../../../../src/protocol.ts";
import type { RecentSession } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { machineError } from "../machines/types.ts";
import { openResumeDialog } from "./create.tsx";
import "./recents.css";

export function RecentSessionsDialog(props: { actions: () => ApplicationActions }) {
  const [machine, setMachine] = createSignal("");
  const [query, setQuery] = createSignal("");
  const [sessions, setSessions] = createSignal<RecentSession[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [truncated, setTruncated] = createSignal(false);
  const [revision, setRevision] = createSignal(0);
  const opened = () => view.signedIn && Boolean(view.dialogs["recent-sessions-dialog"]);
  const machines = createMemo(() => view.machine.all.filter(item => item.connected));
  const matches = createMemo(() => {
    const search = query().trim().toLocaleLowerCase();
    return sessions().filter(item => !search || [item.title, item.cwd, item.nativeSessionId].some(value => value?.toLocaleLowerCase().includes(search)));
  });
  createEffect(on(opened, isOpen => {
    setSessions([]); setQuery(""); setError(""); setTruncated(false); setLoading(false);
    if (isOpen) setMachine(machines().find(item => item.id === (view.registry.machineId || view.target.machineId))?.id ?? machines()[0]?.id ?? "");
  }));
  createEffect(() => {
    const id = machine(); revision();
    if (!opened() || !id) return;
    if (!machines().some(item => item.id === id)) {
      setLoading(false); setSessions([]); setError("This machine is offline."); return;
    }
    const controller = new AbortController();
    setLoading(true); setError(""); setSessions([]); setTruncated(false);
    void props.actions().machineRequest(id, { operation: "session-recents" }, controller.signal).then(reply => {
      if (controller.signal.aborted || reply.operation !== "session-recents") return;
      setSessions(reply.sessions); setTruncated(reply.truncated);
    }).catch(failure => { if (!controller.signal.aborted) setError(machineError(failure)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    onCleanup(() => controller.abort());
  });
  const key = (item: RecentSession) => sessionKey(machine(), "extension", item.nativeSessionId);
  const connected = (item: RecentSession) => props.actions().sessionAvailable(key(item));
  function choose(item: RecentSession) {
    if (!opened() || !machines().some(candidate => candidate.id === machine())) return;
    const source = { ...item, machineId: machine() }, id = key(item), available = connected(item);
    if (!available && (item.inUse || !item.cwd)) return;
    closeDialog("recent-sessions-dialog");
    queueMicrotask(() => {
      if (!view.signedIn) return;
      if (available) props.actions().selectSession(id);
      else openResumeDialog(source);
    });
  }
  return <Modal id="recent-sessions-dialog" title="Recent sessions" class="recent-sessions-dialog" initialFocus="recent-session-search">
    <div class="recent-session-controls">
      <SelectControl id="recent-session-machine" label="Machine" value={machine()}
        options={machines().map(item => ({ value: item.id, label: item.alias || item.hostname || item.id }))} onChange={setMachine} />
      <Button class="button icon-button" aria-label="Refresh recent sessions" title="Refresh recent sessions"
        disabled={loading() || !machine()} aria-busy={loading()} onClick={() => setRevision(value => value + 1)}><Icon name="refresh" /></Button>
      <div class="recent-session-search"><Icon name="search" /><input id="recent-session-search" aria-label="Search saved sessions"
        placeholder="Search saved sessions" autocomplete="off" value={query()} onInput={event => setQuery(event.currentTarget.value)} /></div>
    </div>
    <div class="recent-session-list" aria-label="Saved Copilot sessions" aria-busy={loading()}>
      <Show when={loading()}><p class="recent-session-empty" role="status">Loading sessions…</p></Show>
      <Show when={error()}><p class="notice danger" role="alert">{error()}</p></Show>
      <Show when={!loading() && !error() && !matches().length}><div class="recent-session-empty">
        <Icon name="clock" /><p>{!machines().length ? "Connect a machine to browse saved sessions." : query().trim() ? "No matching sessions" : "No saved sessions yet"}</p>
      </div></Show>
      <For each={matches()}>{item => <Button class="button recent-session-row" data-native-session-id={item.nativeSessionId}
        aria-label={`${connected(item) ? "Open" : "Resume"} ${item.title}`} disabled={!connected(item) && (item.inUse || !item.cwd)}
        title={item.inUse && !connected(item) ? "Already running on this machine" : item.cwd || "No saved working directory"}
        onClick={() => choose(item)}>
        <Icon name="messages" />
        <span class="recent-session-copy"><span class="recent-session-title">{item.title}</span>
          <span class="recent-session-path">{item.cwd || item.nativeSessionId}</span></span>
        <span class="recent-session-meta"><time dateTime={item.modifiedAt} title={new Date(item.modifiedAt).toLocaleString()}>
          {new Date(item.modifiedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
        </time><span>{connected(item) ? "Open" : item.inUse ? "Running" : "Resume"}</span></span>
      </Button>}</For>
    </div>
    <p class="recent-session-footer">{truncated() ? "100 most recent saved sessions" : "Saved on this machine"} · Includes sessions not previously connected to abr</p>
  </Modal>;
}
