import { Icon } from "../../components/index.ts";
import { projectChoices as choices } from "../../domain/project-groups.ts";
import type { ProjectSession } from "../../domain/types.ts";
import { projectAppearance } from "./project-colors.ts";

export function projectChoices(sessions: readonly ProjectSession[]) {
  return choices(sessions).map(option => Object.assign(option, {
    icon: () => <span class="project-leading" data-folder-color={projectAppearance(option.value).color}>
      <Icon name={projectAppearance(option.value).icon} />
    </span>,
  }));
}
