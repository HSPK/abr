import { Icon } from "../../components/index.ts";
import { projectChoices as choices } from "../../domain/project-groups.ts";
import type { ProjectSession } from "../../domain/types.ts";
import { projectAppearance } from "./project-colors.ts";

export function projectChoices(sessions: readonly ProjectSession[]) {
  return choices(sessions).map(option => {
    const appearance = () => projectAppearance(option.value);
    return { ...option, icon: () => <span class="project-leading" data-folder-color={appearance().color}>
      <Icon name={appearance().icon} />
    </span> };
  });
}
