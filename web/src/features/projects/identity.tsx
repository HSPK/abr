import { Show } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import type { ProjectIcon } from "../../../../src/protocol/project-colors.ts";
import { Button } from "../../components/index.ts";
import { projectFolderName } from "../../domain/project-groups.ts";
import type { ProjectSession } from "../../domain/types.ts";
import { projectAppearance } from "../sessions/project-colors.ts";

const marks: Record<ProjectIcon, string> = {
  cube: "M9 1.3a2.2 2.2 0 0 1 2 0l6.5 3.5L10 9 2.5 4.8ZM1.6 6.4l7.5 4.2v8.2l-6.4-3.6a2.1 2.1 0 0 1-1.1-1.9Z",
  folder: "M1 5a2.5 2.5 0 0 1 2.5-2.5H7l3 2.7h6.5A2.5 2.5 0 0 1 19 7.7v7.2a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 1 14.9Zm2 2v1.5h14V7Z",
  code: "M10.8 2h2.4L9 18H6.6ZM5.3 4.9 7 6.6 3.6 10 7 13.4l-1.7 1.7L.2 10Zm9.4 0 5.1 5.1-5.1 5.1-1.7-1.7 3.4-3.4L13 6.6Z",
  terminal: "M4 2.5h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3v-9a3 3 0 0 1 3-3Zm.1 4.6L7 10l-2.9 2.9 1.4 1.4L9.8 10 5.5 5.7Zm6.4 5.2v2H16v-2Z",
  fork: "M6 1a3 3 0 0 1 1.2 5.75v3.1c1.7-1.5 5.6-.7 5.6-3.1a3 3 0 1 1 2.4 0c0 5.6-7.6 2.8-8 6.5a3 3 0 1 1-2.4 0v-6.5A3 3 0 0 1 6 1Z",
  grid: "M3.5 2h4A1.5 1.5 0 0 1 9 3.5v4A1.5 1.5 0 0 1 7.5 9h-4A1.5 1.5 0 0 1 2 7.5v-4A1.5 1.5 0 0 1 3.5 2Zm9 0h4Q18 2 18 3.5v4Q18 9 16.5 9h-4Q11 9 11 7.5v-4Q11 2 12.5 2Zm-9 9h4Q9 11 9 12.5v4Q9 18 7.5 18h-4Q2 18 2 16.5v-4Q2 11 3.5 11Zm9 0h4q1.5 0 1.5 1.5v4q0 1.5-1.5 1.5h-4Q11 18 11 16.5v-4q0-1.5 1.5-1.5Z",
  star: "M9 1.8q1-1.9 2 0l2 4.3 4.8.7q2 .3.6 1.8L15 12l.8 4.8q.3 2-1.5 1L10 15.6l-4.3 2.2q-1.8 1-1.5-1L5 12 1.6 8.6Q.2 7.1 2.2 6.8L7 6.1Z",
  autopilot: "M10 1a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm5 4L8 8l-3 7 7-3Zm-5 3.7a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6Z",
  skills: "M8 2q1 7 7.5 9Q9 12 8 19 6.5 12 0 11 6.5 9 8 2Zm7-2q.7 4.3 5 5-4.3.7-5 5-.7-4.3-5-5 4.3-.7 5-5Z",
  agents: "M9 1h2v3h3a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4h3ZM6 8a1.5 1.5 0 0 0 0 3 1.5 1.5 0 0 0 0-3Zm8 0a1.5 1.5 0 0 0 0 3 1.5 1.5 0 0 0 0-3Zm-7 5q3 5 6 0Z",
  plan: "M5 2h2l1-1h4l1 1h2a2.5 2.5 0 0 1 2.5 2.5v12A2.5 2.5 0 0 1 15 19H5a2.5 2.5 0 0 1-2.5-2.5v-12A2.5 2.5 0 0 1 5 2Zm.1 8.5 3.6 3.6L15 7.8l-1.5-1.5-4.8 4.8L6.6 9Z",
  messages: "M10 1.5c5.3 0 9 3.4 9 8 0 4.7-3.7 8-9 8q-2 0-3.8-.7L1.5 19l1.2-4.7A7.4 7.4 0 0 1 1 9.5c0-4.6 3.7-8 9-8ZM5 7v2h10V7Zm0 4v2h7v-2Z",
};

export function ProjectMark(props: { icon: ProjectIcon }) {
  return <svg class={`project-mark icon-${props.icon}`} viewBox="0 0 20 20" fill="currentColor" fill-rule="evenodd" aria-hidden="true">
    <path d={marks[props.icon]} />
    <Show when={props.icon === "cube"}><path opacity=".68" d="m18.4 6.4-7.5 4.2v8.2l6.4-3.6a2.1 2.1 0 0 0 1.1-1.9Z" /></Show>
  </svg>;
}

export function ProjectLeading(props: { id: string }) {
  const appearance = () => projectAppearance(props.id);
  return <span class="project-leading" data-folder-color={appearance().color}><ProjectMark icon={appearance().icon} /></span>;
}

export function ProjectCrumb(props: { session: ProjectSession; open(id: string): void }) {
  const id = () => projectKey(props.session.machineId, props.session.cwd);
  const appearance = () => projectAppearance(id());
  return <Button class="project-crumb" data-folder-color={appearance().color}
    aria-description={[props.session.machineName, props.session.cwd].filter(Boolean).join(" · ")}
    onClick={() => props.open(id())}>
    <span class="project-emblem"><ProjectMark icon={appearance().icon} /></span>
    <span>{props.session.projectAlias || projectFolderName(props.session.cwd)}</span>
  </Button>;
}
