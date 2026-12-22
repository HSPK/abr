import { For, Show, createMemo, createUniqueId } from "solid-js";
import { Popover } from "@kobalte/core/popover";
import { folderColors, projectIcons, type ProjectColorMutation, type ProjectIcon } from "../../../../src/protocol/project-colors.ts";
import { issuePriorities, projectStatuses, type Project, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { Icon, PopoverTrigger } from "../../components/index.ts";
import { DeferredSelect } from "../../components/select-control.tsx";
import { projectAppearance } from "../sessions/project-colors.ts";
import { ProjectMark } from "./identity.tsx";
import { priorities } from "./issues-fields.tsx";

const iconLabels: Record<ProjectIcon, string> = {
  cube: "Cube", folder: "Folder", code: "Code", terminal: "Terminal", fork: "Branch", grid: "Grid",
  star: "Star", autopilot: "Compass", skills: "Sparkle", agents: "Robot", plan: "Checklist", messages: "Chat",
};

export function ProjectAppearance(props: {
  id: string; target: ProjectTarget; save(input: ProjectColorMutation): Promise<void>;
}) {
  const group = createUniqueId();
  const current = () => projectAppearance(props.id);
  return <Popover modal={false} preventScroll={false} placement="bottom-start" gutter={6} overflowPadding={8}>
    <PopoverTrigger class="project-emblem" aria-label="Change project icon and color">
      <ProjectMark icon={current().icon} />
    </PopoverTrigger>
    <Popover.Portal>
      <Popover.Content class="context-menu project-appearance" aria-label="Project appearance" data-kb-top-layer=""
        data-folder-color={current().color}>
        <div role="radiogroup" aria-label="Project color">
          <For each={folderColors}>{color => {
            const label = color[0]!.toUpperCase() + color.slice(1);
            return <label data-folder-color={color}>
              <input type="radio" name={`${group}-color`} aria-label={label} checked={current().color === color}
                onChange={() => void props.save({ ...props.target, color })} />
              <span class="folder-color-dot"><Show when={current().color === color}><Icon name="check" /></Show></span>
            </label>;
          }}</For>
        </div>
        <div role="radiogroup" aria-label="Project icon">
          <For each={projectIcons}>{icon =>
            <label>
              <input type="radio" name={`${group}-icon`} aria-label={iconLabels[icon]} checked={current().icon === icon}
                onChange={() => void props.save({ ...props.target, icon })} />
              <ProjectMark icon={icon} />
            </label>
          }</For>
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover>;
}

function StatusIcon(props: { status: Project["status"] }) {
  return <svg class="project-status-icon" data-status={props.status} viewBox="0 0 16 16" aria-hidden="true"
    stroke="currentColor" fill="none" stroke-width="1.6" stroke-linejoin="round">
    <path d="M8 1 14 4.5v7L8 15l-6-3.5v-7Z" />
    <Show when={props.status === "In progress"}><path d="M8 3.4 12 5.7v4.6l-4 2.3Z" fill="currentColor" stroke="none" /></Show>
    <Show when={props.status === "Completed"}><path d="m4.8 8 2.1 2.1 4.2-4.2" /></Show>
    <Show when={props.status === "Paused"}><path d="M6.4 5.6v4.8m3.2-4.8v4.8" /></Show>
    <Show when={props.status === "Canceled"}><path d="m6 6 4 4m0-4-4 4" /></Show>
  </svg>;
}

const statusOptions = projectStatuses.map(status => ({
  value: status, label: status, icon: () => <StatusIcon status={status} />,
}));

export function ProjectProperties(props: {
  value: Project; busy: boolean; save(next: Project): Promise<boolean>; labeled?: boolean;
}) {
  const prefix = props.labeled ? "insights" : "project";
  const status = createMemo(() => props.value.status);
  const priority = createMemo(() => props.value.priority ?? "None");
  return <>
    <Show when={props.labeled}><span>Status</span></Show>
    <div class="project-status" data-status={status()}>
      <DeferredSelect showLabel id={`${prefix}-status`} label="Project status" value={status()} disabled={props.busy}
        options={statusOptions} sameWidth={false} contentClass="project-status-options"
        onChange={selected => {
          const status = projectStatuses.find(s => s === selected);
          if (status) void props.save({ ...props.value, status });
        }} />
    </div>
    <Show when={props.labeled}><span>Priority</span></Show>
    <div class="project-status" data-priority={priority()}>
      <DeferredSelect showLabel id={`${prefix}-priority`} label="Project priority" value={priority()}
        triggerLabel={!props.labeled && priority() === "None" ? "Priority" : undefined}
        options={priorities} sameWidth={false} contentClass="issue-options" disabled={props.busy}
        onChange={value => {
          const priority = issuePriorities.find(item => item === value);
          if (priority) void props.save({ ...props.value, priority });
        }} />
    </div>
  </>;
}
