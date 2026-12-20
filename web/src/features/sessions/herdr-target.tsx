import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { herdrSessionSchema, type HerdrTarget, type WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { machineError } from "../machines/types.ts";

type Spaces = Extract<WorkspaceReply, { operation: "herdr-workspaces" }>;
type Sessions = Extract<WorkspaceReply, { operation: "herdr-sessions" }>["sessions"];
export function HerdrTargetFields(props: {
  machineId: string; value: HerdrTarget; change(value: HerdrTarget): void; disabled: boolean;
  actions: () => ApplicationActions; ready(value: boolean): void;
}) {
  const [result, setResult] = createSignal<Spaces>();
  const [loading, setLoading] = createSignal(false), [error, setError] = createSignal(""), [refresh, setRefresh] = createSignal(0);
  const [sessions, setSessions] = createSignal<Sessions>();
  const [sessionLoading, setSessionLoading] = createSignal(false), [sessionError, setSessionError] = createSignal("");
  const [sessionRefresh, setSessionRefresh] = createSignal(0);
  const sessionName = createMemo(() => props.value.session);
  const newSession = createMemo(() => props.value.sessionMode === "new");
  const sessionProblem = () => {
    const name = props.value.session;
    if (newSession()) {
      if (!name || name === "default") return "Enter a new session name.";
      if (sessions()?.some(session => session.name === name)) return "This session already exists. Select it from the list.";
    } else if (name && !sessions()?.some(session => session.name === name)) return "The selected session is unavailable. Refresh or choose another session.";
    return "";
  };
  let version = 0, sessionsVersion = 0;
  createEffect(on([() => props.machineId, sessionRefresh], ([machineId]) => {
    const token = ++sessionsVersion, controller = new AbortController();
    setSessions(undefined); setSessionLoading(true); setSessionError(""); props.ready(false);
    void props.actions().machineRequest(machineId, { operation: "herdr-sessions" }, controller.signal).then(reply => {
      if (token !== sessionsVersion || controller.signal.aborted || reply.operation !== "herdr-sessions") return;
      setSessions(reply.sessions);
    }).catch(failure => { if (token === sessionsVersion && !controller.signal.aborted) setSessionError(machineError(failure)); })
      .finally(() => { if (token === sessionsVersion) setSessionLoading(false); });
    onCleanup(() => controller.abort());
  }));
  createEffect(on([() => props.machineId, sessionName, newSession, refresh], ([machineId, session, isNew]) => {
    const token = ++version, controller = new AbortController();
    setResult(undefined); setError(""); setLoading(true); props.ready(false);
    if (!herdrSessionSchema.safeParse(session).success) {
      setLoading(false); setError("Use up to 64 letters, digits, hyphens or underscores; leave empty for default.");
      return;
    }
    if (isNew) {
      setResult({ operation: "herdr-workspaces", session, running: false, spaces: [] }); setLoading(false); return;
    }
    const timer = setTimeout(() => {
      void props.actions().machineRequest(machineId, { operation: "herdr-workspaces", session }, controller.signal).then(reply => {
        if (token !== version || controller.signal.aborted || reply.operation !== "herdr-workspaces" || reply.session !== session) return;
        setResult(reply);
      }).catch(failure => { if (token === version && !controller.signal.aborted) setError(machineError(failure)); })
        .finally(() => { if (token === version) setLoading(false); });
    }, 250);
    onCleanup(() => { clearTimeout(timer); controller.abort(); });
  }));
  createEffect(() => {
    const space = props.value.space, current = result();
    props.ready(Boolean(!sessionLoading() && sessions() && !sessionError() && !sessionProblem() && !loading() && !error() && current &&
      (space.mode === "new" || current.spaces.some(item => item.id === space.id))));
  });
  onCleanup(() => { version++; sessionsVersion++; props.ready(false); });
  const changeSession = (session: string, sessionMode: HerdrTarget["sessionMode"]) => {
    props.ready(false);
    props.change({ session, ...(sessionMode ? { sessionMode } : {}), tab: props.value.tab, space: { mode: "new", name: "Copilot" } });
  };
  const selectedSpace = () => props.value.space.mode === "new" ? "__new__" : props.value.space.id;
  const selectedSession = () => newSession() ? "__new__" : props.value.session || "__default__";
  return <div class="herdr-target-fields new-session-grid">
    <div class="new-session-field">
      <div class="herdr-space-label"><label for="herdr-session">Herdr session</label>
        <Button class="button icon-button" aria-label="Refresh Herdr sessions" disabled={props.disabled || sessionLoading()} aria-busy={sessionLoading()}
          onClick={() => setSessionRefresh(value => value + 1)}><Icon name="refresh" /></Button>
      </div>
      <SelectControl id="herdr-session" label="Herdr session" value={selectedSession()} disabled={props.disabled || sessionLoading()}
        options={[{ value: "__default__", label: "Default session" }, { value: "__new__", label: "New session" },
          ...(sessions() ?? []).filter(session => session.name).map(session => ({ value: session.name, label: `${session.name}${session.running ? "" : " · Stopped"}` })),
          ...(!newSession() && props.value.session && !sessions()?.some(session => session.name === props.value.session)
            ? [{ value: props.value.session, label: "Unavailable session", disabled: true }] : [])]}
        onChange={value => {
          if (!value || value === selectedSession()) return;
          changeSession(value === "__new__" || value === "__default__" ? "" : value,
            value === "__new__" ? "new" : value === "__default__" ? undefined : "existing");
        }} />
    </div>
    <Show when={newSession()}>
      <div class="new-session-field"><label for="herdr-session-name">Session name</label>
        <input id="herdr-session-name" value={props.value.session} placeholder="New session name" maxlength={64}
          disabled={props.disabled} spellcheck={false} onInput={event => props.change({ ...props.value, session: event.currentTarget.value.trim() })} />
      </div>
    </Show>
    <div class="new-session-field">
      <label for="herdr-tab">Tab name</label>
      <input id="herdr-tab" value={props.value.tab} maxlength={128} disabled={props.disabled}
        onInput={event => props.change({ ...props.value, tab: event.currentTarget.value })} />
    </div>
    <div class="new-session-field">
      <div class="herdr-space-label"><label for="herdr-space">Space</label>
        <Button class="button icon-button" aria-label="Refresh Herdr spaces" disabled={props.disabled || loading()} aria-busy={loading()}
          onClick={() => setRefresh(value => value + 1)}><Icon name="refresh" /></Button>
      </div>
      <SelectControl id="herdr-space" label="Space" value={selectedSpace()} disabled={props.disabled || loading() || !result()}
        options={[{ value: "__new__", label: "New Space" }, ...(result()?.spaces ?? []).map(space => ({ value: space.id, label: space.name })),
          ...(props.value.space.mode === "existing" && !result()?.spaces.some(space => space.id === selectedSpace())
            ? [{ value: selectedSpace(), label: "Unavailable Space", disabled: true }] : [])]}
        onChange={value => {
          if (!value || value === selectedSpace()) return;
          props.change({ ...props.value, space: value === "__new__" ? { mode: "new", name: "Copilot" } : { mode: "existing", id: value } });
        }} />
    </div>
    <Show when={props.value.space.mode === "new"}>
      <div class="new-session-field"><label for="herdr-space-name">Space name</label>
        <input id="herdr-space-name" value={props.value.space.mode === "new" ? props.value.space.name : ""} maxlength={128} disabled={props.disabled}
          onInput={event => props.change({ ...props.value, space: { mode: "new", name: event.currentTarget.value } })} />
      </div>
    </Show>
    <p class="field-help new-session-wide" role="status">{sessionLoading() ? "Loading sessions…" : sessionError() || sessionProblem() || (loading() ? "Loading Spaces…" : error()) ||
      (props.value.space.mode === "existing" && !result()?.spaces.some(space => space.id === selectedSpace())
        ? "The selected Space is unavailable. Refresh or choose another Space."
        : newSession() ? "Creates a named Herdr session and Space without changing other sessions."
        : result()?.running === false ? "This session is stopped; it will be started with its existing configuration." : "Adds a tab without changing focus or existing configuration.")}</p>
  </div>;
}
