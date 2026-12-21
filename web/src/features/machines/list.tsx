import { For, Show } from "solid-js";
import { InventoryRow } from "../../components/inventory.tsx";
import { view } from "../../app/state.ts";
import { AliasInput, sidebarRename } from "../sessions/inventory-aliases.tsx";

export function MachineList(props: { selected: string | null; select(id: string): void }) {
  return <div id="machine-list" class="inventory-list machine-list" aria-label="Machine inventory">
    <For each={view.machine.rows}>{machine =>
      <div class="machine-row" data-machine-id={machine.id} data-connected={machine.connected}>
        <Show keyed when={sidebarRename("machine", machine.id)} fallback={
          <InventoryRow class="machine-select" selected={props.selected === machine.id}
            aria-label={`Open machine ${machine.alias || machine.hostname || machine.id}`} onClick={() => props.select(machine.id)}
            title={machine.alias || machine.hostname || "Unnamed machine"} titleClass="machine-name" tooltip={machine.hostname || machine.id}
            indicator={{ state: machine.connected ? "working" : "offline", label: machine.connected ? "Online" : "Offline" }} />
        }>{edit => <div class="machine-rename">
          <AliasInput controller={edit.controller} target={{ kind: "machine", machineId: machine.id }} hostname={machine.hostname}
            title={machine.alias || machine.hostname || "Unnamed machine"} sidebar={edit} />
        </div>}</Show>
      </div>
    }</For>
  </div>;
}
