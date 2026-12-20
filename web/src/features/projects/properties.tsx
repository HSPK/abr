import { Popover } from "@kobalte/core/popover";
import { Show, createSignal } from "solid-js";
import { projectStatuses, type Project } from "../../../../src/protocol/projects.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { PopoverTrigger } from "../../components/index.ts";

export function ProjectMark() {
  return <svg class="project-mark" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">
    <path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10" />
  </svg>;
}

const statusOptions = projectStatuses.map(status => ({ value: status, label: status }));

function ProgressTrigger(props: { progress: number; disabled: boolean }) {
  return <PopoverTrigger class="project-inline project-progress-trigger"
    aria-label={`Project progress, ${props.progress}%`} disabled={props.disabled}>
    <svg viewBox="0 0 16 16" aria-hidden="true" stroke="currentColor" stroke-width="2" fill="none">
      <circle cx="8" cy="8" r="6" opacity=".24" />
      <circle cx="8" cy="8" r="6" transform="rotate(-90 8 8)" stroke-dasharray={`${props.progress} 100`} pathLength="100" />
    </svg>
    <output for="project-progress">{props.progress}%</output>
  </PopoverTrigger>;
}

export function ProjectProperties(props: { value: Project; busy: boolean; save(next: Project): Promise<void> }) {
  const [source, setSource] = createSignal<Project>();
  const [progress, setProgress] = createSignal(0);
  let fields!: HTMLDivElement;
  async function commit() {
    const base = source();
    setSource(undefined);
    if (!base || base.progress === progress()) return;
    await props.save({ ...base, progress: progress() });
    // The trigger was disabled when the popover tried to restore focus.
    if (document.activeElement === document.body) {
      fields.querySelector<HTMLButtonElement>(".project-progress-trigger")?.focus({ preventScroll: true });
    }
  }
  return <div ref={fields} class="project-facts" role="group" aria-label="Project properties">
    <span class="project-label">Properties</span>
    <div class="project-values">
      <div class="project-status" data-status={props.value.status}>
        <svg viewBox="0 0 16 16" aria-hidden="true" stroke="currentColor" fill="none" stroke-width="1.6" stroke-linejoin="round">
          <path d="M8 1 14 4.5v7L8 15l-6-3.5v-7Z" />
          <Show when={props.value.status === "In progress"}><path d="M8 3.4 12 5.7v4.6l-4 2.3Z" fill="currentColor" stroke="none" /></Show>
          <Show when={props.value.status === "Completed"}><path d="m4.8 8 2.1 2.1 4.2-4.2" /></Show>
          <Show when={props.value.status === "Paused"}><path d="M6.4 5.6v4.8m3.2-4.8v4.8" /></Show>
          <Show when={props.value.status === "Canceled"}><path d="m6 6 4 4m0-4-4 4" /></Show>
        </svg>
        <SelectControl id="project-status" label="Project status" value={props.value.status} disabled={props.busy}
          options={statusOptions} sameWidth={false} contentClass="project-status-options"
          onChange={selected => {
            const status = projectStatuses.find(s => s === selected);
            if (status) void props.save({ ...props.value, status });
          }} />
      </div>
      <Popover placement="bottom-start" gutter={4} overflowPadding={8} modal={false} preventScroll={false}
        open={Boolean(source())} onOpenChange={open => {
          if (!open) { setSource(undefined); return; }
          setSource(props.value);
          setProgress(props.value.progress);
        }}>
        <ProgressTrigger progress={props.value.progress} disabled={props.busy} />
        <Popover.Portal>
          <Popover.Content class="project-progress-editor" aria-label="Edit progress" data-kb-top-layer="">
            <label for="project-progress">Progress</label>
            <span>{progress()}%</span>
            {/* Mobile WebKit emits input without change on a track tap. */}
            <input id="project-progress" type="range" min="0" max="100" step="1" value={progress()}
              disabled={props.busy} onInput={event => setProgress(event.currentTarget.valueAsNumber)}
              onPointerUp={event => { if (event.pointerType === "touch") commit(); }}
              onChange={commit} />
          </Popover.Content>
        </Popover.Portal>
      </Popover>
    </div>
  </div>;
}
