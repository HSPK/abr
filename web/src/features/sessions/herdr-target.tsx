import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import { Button } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { herdrSessionSchema, type HerdrTarget, type WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { managerSessionName } from "../../../../src/protocol/session-names.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { machineError } from "../machines/types.ts";

type Spaces = Extract<WorkspaceReply, { operation: "herdr-workspaces" }>;
type Sessions = Extract<WorkspaceReply, { operation: "herdr-sessions" }>["sessions"];
export type HerdrSelection = Omit<HerdrTarget, "tab">;
export function HerdrTargetFields(props: {
  machineId: string; value: HerdrSelection; change(value: HerdrSelection): void; disabled: boolean;
  project: string; customSpace: boolean; setCustomSpace(custom: boolean): void;
  customSession: boolean; setCustomSession(custom: boolean): void;
  actions: () => ApplicationActions; ready(value: boolean): void;
}) {
  const [result, setResult] = createSignal<Spaces>();
  const [loading, setLoading] = createSignal(false), [error, setError] = createSignal(""), [refresh, setRefresh] = createSignal(0);
  const [sessions, setSessions] = createSignal<Sessions>();
  const [sessionLoading, setSessionLoading] = createSignal(false), [sessionError, setSessionError] = createSignal("");
  const [sessionRefresh, setSessionRefresh] = createSignal(0);
  const sessionName = createMemo(() => props.value.session);
  const newSession = createMemo(() => props.value.sessionMode === "new");
  function suggestedSession() {
    const name = managerSessionName(props.project).slice(0, 59);
    const used = new Set(["default", ...(sessions() ?? []).map(item => item.name)]);
    let candidate = name;
    for (let n = 2; used.has(candidate); n++) candidate = `${name}-${n}`;
    return candidate;
  }
  createEffect(on([() => props.project, sessions], () => {
    if (sessions() && newSession() && !props.customSession) props.change({ ...props.value, session: suggestedSession() });
  }));
  const sessionProblem = () => {
    const name = props.value.session;
    if (newSession()) {
      if (!name || name === "default") return "Enter a new session name.";
      if (sessions()?.some(session => session.name === name)) return "This session already exists. Select it from the list.";
    } else if (name && !sessions()?.some(session => session.name === name)) return "The selected session is unavailable. Choose another session.";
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
    void props.actions().machineRequest(machineId, { operation: "herdr-workspaces", session }, controller.signal).then(reply => {
      if (token !== version || controller.signal.aborted || reply.operation !== "herdr-workspaces" || reply.session !== session) return;
      setResult(reply);
    }).catch(failure => { if (token === version && !controller.signal.aborted) setError(machineError(failure)); })
      .finally(() => { if (token === version) setLoading(false); });
    onCleanup(() => controller.abort());
  }));
  createEffect(() => {
    const space = props.value.space, current = result();
    props.ready(Boolean(!sessionLoading() && sessions() && !sessionError() && !sessionProblem() && !loading() && !error() && current &&
      (space.mode === "new" || current.spaces.some(item => item.id === space.id))));
  });
  createEffect(on([result, () => props.project], ([current, project]) => {
    if (!current?.running || current.session !== sessionName() || props.customSpace || props.value.space.mode !== "new") return;
    const matches = current.spaces.filter(space => space.name === project);
    if (matches.length === 1) props.change({ ...props.value, space: { mode: "existing", id: matches[0]!.id } });
  }));
  onCleanup(() => { version++; sessionsVersion++; props.ready(false); });
  const changeSession = (session: string, sessionMode: HerdrTarget["sessionMode"]) => {
    props.ready(false);
    props.setCustomSession(false);
    const space = props.value.space.mode === "new" && props.customSpace ? props.value.space : undefined;
    props.setCustomSpace(!!space);
    props.change({ session: sessionMode === "new" ? suggestedSession() : session, ...(sessionMode ? { sessionMode } : {}),
      space: space ?? { mode: "new", name: props.project } });
  };
  const selectedSpace = () => props.value.space.mode === "new" ? "__new__" : props.value.space.id;
  const selectedSession = () => newSession() ? "__new__" : props.value.session || "__default__";
  const problem = () => sessionError() || (!sessionLoading() && sessionProblem()) || error() ||
    (!loading() && props.value.space.mode === "existing" && !result()?.spaces.some(space => space.id === selectedSpace())
      ? "The selected Space is unavailable. Choose another Space." : "");
  return <div class="herdr-target-fields new-session-grid">
    <div class="new-session-field" classList={{ "new-session-wide": !newSession() && props.value.space.mode === "new" }}>
      <label for="herdr-session">Herdr session</label>
      <SelectControl id="herdr-session" label="Herdr session" value={selectedSession()} disabled={props.disabled || !sessions()}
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
        <input id="herdr-session-name" autocomplete="off" value={props.value.session} placeholder="New session name" maxlength={64}
          disabled={props.disabled} spellcheck={false} onInput={event => {
            props.setCustomSession(true);
            props.change({ ...props.value, session: event.currentTarget.value.trim() });
          }} />
      </div>
    </Show>
    <div class="new-session-field">
      <label for="herdr-space">Space</label>
      <SelectControl id="herdr-space" label="Space" value={selectedSpace()} disabled={props.disabled || !result()}
        options={[{ value: "__new__", label: "New Space" }, ...(result()?.spaces ?? []).map(space => ({ value: space.id, label: space.name })),
          ...(props.value.space.mode === "existing" && !result()?.spaces.some(space => space.id === selectedSpace())
            ? [{ value: selectedSpace(), label: "Unavailable Space", disabled: true }] : [])]}
        onChange={value => {
          if (!value || value === selectedSpace()) return;
          props.setCustomSpace(true);
          props.change({ ...props.value, space: value === "__new__" ? { mode: "new", name: props.project } : { mode: "existing", id: value } });
        }} />
    </div>
    <Show when={props.value.space.mode === "new"}>
      <div class="new-session-field"><label for="herdr-space-name">Space name</label>
        <input id="herdr-space-name" autocomplete="off" value={props.value.space.mode === "new" ? props.value.space.name : ""} maxlength={128} disabled={props.disabled}
          onInput={event => {
            props.setCustomSpace(true);
            props.change({ ...props.value, space: { mode: "new", name: event.currentTarget.value } });
          }} />
      </div>
    </Show>
    <Show when={problem()}>{message =>
      <div class="new-session-options-error new-session-wide" role="alert">
        <span>{message()}</span>
        <Show when={sessionError() || error() && !newSession()}>
          <Button class="button" type="button" disabled={props.disabled}
            onClick={() => sessionError() ? setSessionRefresh(value => value + 1) : setRefresh(value => value + 1)}>Retry</Button>
        </Show>
      </div>
    }</Show>
  </div>;
}
