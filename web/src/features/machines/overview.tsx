import { For, Show } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import { Button, Icon } from "../../components/index.ts";
import { CopyButton } from "../../components/copy-button.tsx";
import type { MachineRow } from "../../app/state.ts";
import type { WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import type { MachineActions } from "./types.ts";
import { AliasInput } from "../sessions/inventory-aliases.tsx";

export type MachineInfo = Extract<WorkspaceReply, { operation: "info" }>;
function MachineHeading(props: { machine: MachineRow; actions: MachineActions }) {
  const title = () => props.machine.alias || props.machine.hostname || "Unnamed machine";
  return <header class="machine-heading">
    <h2 aria-label={title()}>
      <Show keyed when={props.machine.id}>{machineId =>
        <AliasInput controller={props.actions.aliases} target={{ kind: "machine", machineId }}
          hostname={props.machine.hostname} title={title()} />
      }</Show>
    </h2>
    <span class="machine-target-status" data-online={props.machine.connected}>
      <span aria-hidden="true" />{props.machine.connected ? "Online" : "Offline"}
    </span>
  </header>;
}

function uptime(seconds: number | undefined) {
  if (seconds === undefined) return "—";
  const hours = Math.floor(seconds / 3600), days = Math.floor(hours / 24);
  return days ? `${days}d ${hours % 24}h` : hours ? `${hours}h` : `${Math.floor(seconds / 60)}m`;
}
export function MachineOverview(props: {
  machine: MachineRow; info: MachineInfo | undefined; loading: boolean; error: string;
  actions: MachineActions;
}) {
  return <>
    <MachineHeading machine={props.machine} actions={props.actions} />
    <Button class="button machine-browse" aria-label={`View sessions on machine ${props.machine.id}`}
      onClick={() => props.actions.browseMachine(props.machine.id)}>
      <span>Sessions</span>
      <span>{props.machine.sessions.toLocaleString()} total · {props.machine.connectedSessions.toLocaleString()} connected</span>
      <Icon name="arrow" />
    </Button>
    <dl class="machine-summary machine-overview-grid" aria-label="Machine summary" aria-busy={props.loading}
      data-pending={props.loading && !props.info}>
      <div><dt>Hostname</dt><dd class="machine-hostname">{props.machine.hostname || "—"}</dd></div>
      <div><dt>System</dt><dd>{props.info ? `${props.info.platform} / ${props.info.arch}` : "—"}</dd></div>
      <div><dt>Uptime</dt><dd>{uptime(props.info?.uptimeSeconds)}</dd></div>
      <div><dt>Last contact</dt><dd><time dateTime={props.machine.lastSeenAt}>{props.machine.contact}</time></dd></div>
      <div><dt>Shell</dt><dd><code class="machine-path-value" ref={textHint}>{props.info?.shell || "—"}</code></dd></div>
      <div><dt>Browse root</dt><dd><code class="machine-path-value" ref={textHint}>{props.info?.root || "—"}</code></dd></div>
      <div><dt>Machine ID</dt><dd><code>{props.machine.id}</code>
        <CopyButton class="button icon-button overview-copy" label={`Copy machine ID ${props.machine.id}`}
          value={() => props.machine.id} /></dd></div>
    </dl>
    <Show when={props.error}><p class="machine-error" role="alert">{props.error}</p></Show>
    <p id="machines-help" class="visually-hidden">Online means the daemon is connected, independently of its sessions.</p>
  </>;
}

export function OpenTerminals(props: {
  info: MachineInfo | undefined; restore(terminal: MachineInfo["terminals"][number]): void; stop(id: string): void;
}) {
  return <Show when={props.info?.terminals.length}><div class="machine-open-terminals">
      <h3>Terminals</h3>
      <For each={props.info?.terminals}>{terminal => <div class="machine-terminal-entry">
        <Button class="button text-button" aria-label={`Open terminal ${terminal.id.slice(0, 8)}`} title={terminal.id} onClick={() => props.restore(terminal)}>
          <Icon name="terminal" /><span>Terminal</span>
        </Button>
        <span class="terminal-entry-path" ref={textHint}>{terminal.cwd}</span>
        <span class="field-help">{terminal.exited ? "Exited" : "Running"}</span>
        <Button class="button icon-button" aria-label={`Close terminal ${terminal.id.slice(0, 8)}`} onClick={() => props.stop(terminal.id)}><Icon name="close" /></Button>
      </div>}</For>
    </div></Show>;
}
