import type { JSX } from "solid-js";
import type { MachineRow } from "../../app/state.ts";
import { projectChoices as choices } from "../../domain/project-groups.ts";
import type { ProjectSession } from "../../domain/types.ts";
import { ProjectLeading } from "../projects/identity.tsx";

export function machineChoices(machines: readonly MachineRow[], icon?: () => JSX.Element) {
  return machines.map(machine => ({
    value: machine.id, label: machine.alias || machine.hostname || machine.id,
    disabled: !machine.connected, ...(icon && { icon }),
  }));
}

type ProjectChoice = ReturnType<typeof choices>[number] & { icon?: () => JSX.Element };

export function projectChoices(sessions: readonly ProjectSession[]) {
  const options: ProjectChoice[] = choices(sessions);
  for (const option of options) option.icon = () => <ProjectLeading id={option.value} />;
  return options;
}
