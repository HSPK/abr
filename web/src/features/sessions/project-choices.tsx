import type { JSX } from "solid-js";
import { projectChoices as choices } from "../../domain/project-groups.ts";
import type { ProjectSession } from "../../domain/types.ts";
import { ProjectLeading } from "../projects/identity.tsx";

type ProjectChoice = ReturnType<typeof choices>[number] & { icon?: () => JSX.Element };

export function projectChoices(sessions: readonly ProjectSession[]) {
  const options: ProjectChoice[] = choices(sessions);
  for (const option of options) option.icon = () => <ProjectLeading id={option.value} />;
  return options;
}
