import { projectChoices as choices } from "../../domain/project-groups.ts";
import type { ProjectSession } from "../../domain/types.ts";
import { ProjectLeading } from "../projects/identity.tsx";

export function projectChoices(sessions: readonly ProjectSession[]) {
  return choices(sessions).map(option => Object.assign(option, {
    icon: () => <ProjectLeading id={option.value} />,
  }));
}
