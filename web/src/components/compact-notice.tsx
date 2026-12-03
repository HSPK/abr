import { Show, type JSX } from "solid-js";
import { Icon } from "./icon.tsx";
import "./compact-notice.css";

interface CompactNoticeProps {
  label: string;
  title?: string;
  body: string;
  kind?: "scheduled" | "notification";
  open?: boolean;
  onToggle?: (open: boolean) => void;
  children?: JSX.Element;
}

export function CompactNotice(props: CompactNoticeProps) {
  return <details class="compact-notice automatic-input" data-input-kind={props.kind} open={props.open}
    onToggle={event => props.onToggle?.(event.currentTarget.open)}>
    <summary class="activity-row activity-action">
      <span class="activity-marker automatic-input-chevron"><Icon name="forward" /><Icon name="chevron" /></span>
      <span class="tool-caption"><span class="tool-name automatic-input-label">{props.label}</span>
        <Show when={props.title}><span class="automatic-input-preview">{props.title}</span></Show>
      </span>
    </summary>
    <pre class="event-content">{props.body}</pre>
    {props.children}
  </details>;
}
