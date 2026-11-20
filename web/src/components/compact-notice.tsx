import { Show, type JSX } from "solid-js";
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
    <summary><svg class="automatic-input-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
      <span class="automatic-input-label">{props.label}</span>
      <Show when={props.title}><span class="automatic-input-preview">{props.title}</span></Show>
    </summary>
    <pre class="event-content">{props.body}</pre>
    {props.children}
  </details>;
}
