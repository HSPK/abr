import { Button } from "@kobalte/core/button";
import { MenuItem, useMenuContext } from "@kobalte/core/menu";
import { createSignal, onCleanup } from "solid-js";
import { createCopyFeedback } from "../shared/copy-feedback.ts";
import { Icon, type IconProps } from "./icon.tsx";

export function CopyButton(props: {
  label: string; value(): string; class?: string; description?: string; text?: boolean; copiedLabel?: string;
}) {
  const { copy, state } = createCopyFeedback();
  const failed = () => state() === "failed";
  const copied = () => state() === "copied" && props.copiedLabel;
  const label = () => copied() || props.label;
  return <Button type="button" class={props.class ?? "button icon-button"}
    aria-label={label()} aria-description={failed() ? "Clipboard access was denied. Copy manually." : props.description}
    onClick={() => void copy(props.value())}>
    {props.text ? <span aria-live="polite">{failed() ? "Copy failed" : label()}</span>
      : <Icon name={failed() ? "close" : copied() ? "check" : "copy"} />}
    {!props.text && failed() && <span class="visually-hidden" role="alert">Copy failed</span>}
  </Button>;
}

export function CopyMenuItem(props: {
  label: string; icon?: IconProps["name"]; disabled?: boolean; copy(): void | Promise<boolean>;
}) {
  const menu = useMenuContext();
  const [failed, setFailed] = createSignal(false);
  let attempt = 0;
  onCleanup(() => attempt++);
  async function select() {
    const current = ++attempt;
    const result = await props.copy();
    if (current !== attempt || !menu.isOpen()) return;
    if (result === false) setFailed(true);
    else menu.close();
  }
  return <MenuItem class="context-item" disabled={props.disabled} closeOnSelect={false} onSelect={select}>
    <Icon name={failed() ? "close" : props.icon ?? "copy"} />
    {props.label}
    {failed() && <span role="alert">Copy failed</span>}
  </MenuItem>;
}
