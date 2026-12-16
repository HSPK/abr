import { For, Show } from "solid-js";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { focusStatusSchema, type FocusStatus } from "../../../../src/protocol/focus-protocol.ts";
import { Icon } from "../../components/icon.tsx";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";

export const FOCUS_STATUS_ORDER: readonly FocusStatus[] = [
  "doing",
  "planning",
  "decision",
  "blocked",
  "todo",
  "done",
  "paused",
];

export const FOCUS_STATUS_LABEL: Record<FocusStatus, string> = {
  planning: "Plan",
  todo: "Todo",
  doing: "Doing",
  blocked: "Blocked",
  decision: "Decision",
  done: "Done",
  paused: "Paused",
};

export const focusStatusOptions = FOCUS_STATUS_ORDER.map(s => ({
  value: s,
  label: FOCUS_STATUS_LABEL[s],
}));

export function isTerminalStatus(status: FocusStatus) {
  return status === "done" || status === "paused";
}

function StatusGlyph(props: { status: FocusStatus }) {
  return <Show when={props.status === "done"} fallback={
    <span class="focus-status-glyph" data-tone={props.status} aria-hidden="true" />
  }>
    <span class="focus-status-check" aria-hidden="true"><Icon name="check" /></span>
  </Show>;
}

export function StatusPill(props: {
  status: FocusStatus;
  disabled?: boolean;
  compact?: boolean;
  ariaLabel?: string;
  onChange(status: FocusStatus): void;
}) {
  const label = () => FOCUS_STATUS_LABEL[props.status];
  return <DropdownMenu modal={false} placement="bottom-start" gutter={4} fitViewport overflowPadding={8}>
    <DropdownMenu.Trigger
      class="focus-status-pill"
      data-tone={props.status}
      data-compact={props.compact || undefined}
      title={label()}
      aria-label={props.ariaLabel ?? `Status: ${label()}`}
      disabled={props.disabled}
      onClick={e => e.stopPropagation()}>
      <StatusGlyph status={props.status} />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content class="context-menu" aria-label="Choose status" ref={stabilizeMenuPointer}>
        <DropdownMenu.RadioGroup value={props.status} onChange={v => {
          const parsed = focusStatusSchema.safeParse(v);
          if (parsed.success && parsed.data !== props.status) props.onChange(parsed.data);
        }}>
          <For each={FOCUS_STATUS_ORDER}>{s =>
            <DropdownMenu.RadioItem value={s} class="context-item">
              <span class="focus-status-option">
                <StatusGlyph status={s} />
                <span>{FOCUS_STATUS_LABEL[s]}</span>
              </span>
              <DropdownMenu.ItemIndicator><Icon name="check" /></DropdownMenu.ItemIndicator>
            </DropdownMenu.RadioItem>
          }</For>
        </DropdownMenu.RadioGroup>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu>;
}
