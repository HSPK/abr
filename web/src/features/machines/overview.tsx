import { For, Show } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import type { MachineRow } from "../../app/state.ts";
import type { WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import type { MachineActions } from "./types.ts";

export type MachineInfo = Extract<WorkspaceReply, { operation: "info" }>;
export function MachineHeading(props: { machine: MachineRow }) {
  return <header class="machine-heading">
    <h2>{props.machine.alias || props.machine.hostname || "Unnamed machine"}</h2>
    <span class="machine-target-status" data-online={props.machine.connected}>
      <span aria-hidden="true" />{props.machine.connected ? "Online" : "Offline"}
    </span>
    <Show when={props.machine.alias && props.machine.hostname}>
      <span class="machine-hostname">{props.machine.hostname}</span>
    </Show>
  </header>;
}

function uptime(seconds: number | undefined) {
  if (seconds === undefined) return "—";
  const hours = Math.floor(seconds / 3600), days = Math.floor(hours / 24);
  return days ? `${days}d ${hours % 24}h` : hours ? `${hours}h` : `${Math.floor(seconds / 60)}m`;
}
export function MachineOverview(props: {
  machine: MachineRow; info: MachineInfo | undefined; loading: boolean; error: string;
  actions: MachineActions; restore(terminal: MachineInfo["terminals"][number]): void; stop(id: string): void;
}) {
  return <div class="machine-body">
    <MachineHeading machine={props.machine} />
    <Button class="button machine-browse" aria-label={`View sessions on machine ${props.machine.id}`}
      onClick={() => props.actions.browseMachine(props.machine.id)}>
      <span>Sessions</span>
      <span>{props.machine.sessions.toLocaleString()} total · {props.machine.connectedSessions.toLocaleString()} connected</span>
      <Icon name="arrow" />
    </Button>
    <dl class="machine-summary machine-overview-grid" aria-label="Machine summary">
      <div><dt>System</dt><dd>{props.info ? `${props.info.platform} / ${props.info.arch}` : "—"}</dd></div>
      <div><dt>Uptime</dt><dd>{uptime(props.info?.uptimeSeconds)}</dd></div>
      <div><dt>Last contact</dt><dd><time dateTime={props.machine.lastSeenAt}>{props.machine.contact}</time></dd></div>
      <div><dt>Shell</dt><dd><code>{props.info?.shell || "—"}</code></dd></div>
      <div><dt>Browse root</dt><dd><code>{props.info?.root || "—"}</code></dd></div>
      <div><dt>Machine ID</dt><dd><code>{props.machine.id}</code>
        <Button class="button icon-button overview-copy" aria-label={`Copy machine ID ${props.machine.id}`}
          onClick={() => props.actions.copy(props.machine.id, "Machine ID copied")}><Icon name="copy" /></Button></dd></div>
    </dl>
    <Show when={props.info?.terminals.length}><div class="machine-open-terminals">
      <h3>Terminals</h3>
      <For each={props.info?.terminals}>{terminal => <div class="machine-terminal-entry">
        <Button class="button text-button" aria-label={`Open terminal ${terminal.id.slice(0, 8)}`} title={terminal.id} onClick={() => props.restore(terminal)}>
          <Icon name="terminal" /><span>Terminal</span>
        </Button>
        <span class="terminal-entry-path" ref={textHint}>{terminal.cwd}</span>
        <span class="field-help">{terminal.exited ? "Exited" : "Running"}</span>
        <Button class="button icon-button" aria-label={`Close terminal ${terminal.id.slice(0, 8)}`} onClick={() => props.stop(terminal.id)}><Icon name="close" /></Button>
      </div>}</For>
    </div></Show>
    <Show when={props.loading}><LoadingPlaceholder variant="inline" label="Reading machine details" /></Show>
    <Show when={props.error}><p class="machine-error" role="alert">{props.error}</p></Show>
    <p id="machines-help" class="visually-hidden">Online means the daemon is connected, independently of its sessions.</p>
  </div>;
}
