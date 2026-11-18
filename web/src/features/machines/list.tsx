import { For } from "solid-js";
import { Icon } from "../../components/index.tsx";
import { InventoryRow } from "../../components/inventory.tsx";
import { view } from "../../app/state.ts";

export function MachineList(props: { selected: string | null; select(id: string): void }) {
  return <div id="machine-list" class="machine-list" aria-label="Machine inventory">
    <For each={view.machine.rows}>{machine =>
      <div class="machine-row" data-machine-id={machine.id} data-connected={machine.connected}>
        <InventoryRow class="machine-select" selected={props.selected === machine.id}
          aria-label={`Open machine ${machine.alias || machine.hostname || machine.id}`} onClick={() => props.select(machine.id)}
          title={machine.alias || machine.hostname || "Unnamed machine"} titleClass="machine-name" tooltip={machine.hostname || machine.id}
          avatar={<Icon name="machines" />}
          indicator={{ state: machine.connected ? "working" : "offline", label: machine.connected ? "Online" : "Offline" }} />
      </div>
    }</For>
  </div>;
}
