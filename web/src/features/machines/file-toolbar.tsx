import type { JSX } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import type { FileWorkspace } from "./file-workspace.ts";

const views = {
  repository: { label: "Repository", icon: "file-tree" },
  changes: { label: "Changes", icon: "changes" },
  source: { label: "Source", icon: "brackets" },
  diff: { label: "Diff", icon: "diff" },
  preview: { label: "Preview", icon: "preview" },
};

export function FileViewSwitch(props: { current: keyof typeof views; next: keyof typeof views; onClick(): void }) {
  const current = () => views[props.current], next = () => views[props.next].label;
  return <Button class="button icon-button file-view-switch" aria-label={next()}
    aria-description={`Current view: ${current().label}`} onClick={props.onClick}>
    <Icon name={current().icon} />
  </Button>;
}

export function FileNavigation(props: {
  model: FileWorkspace;
  disabled?: boolean;
  navigate(direction: -1 | 1): void;
  home(): void;
  homeLabel: string;
  children?: JSX.Element;
}) {
  const disabled = () => props.disabled || props.model.changingRoot();
  return <>
    <Button type="button" class="button icon-button" aria-label="Back folder" disabled={disabled() || !props.model.canBack()}
      onClick={() => props.navigate(-1)}><Icon name="back" /></Button>
    <Button type="button" class="button icon-button" aria-label="Forward folder" disabled={disabled() || !props.model.canForward()}
      onClick={() => props.navigate(1)}><Icon name="forward" /></Button>
    {props.children}
    <Button type="button" class="button icon-button" aria-label={props.homeLabel} disabled={disabled()}
      onClick={() => props.home()}><Icon name="home" /></Button>
  </>;
}

export function FileToolbar(props: {
  model: FileWorkspace;
  label: string;
  disabled?: boolean;
  changeFolder(path: string): void;
  children: JSX.Element;
  trailing?: JSX.Element;
}) {
  let input!: HTMLInputElement;
  const address = () => props.model.activePath() || props.model.root();
  return <form class="file-workspace-toolbar" onSubmit={event => {
    event.preventDefault();
    if (input.value === address()) input.blur();
    else props.changeFolder(input.value);
  }}>
    <div class="file-navigation-actions">{props.children}</div>
    <span class="file-address">
      <input ref={input} class="file-path-input" aria-label={props.label} value={address()}
        autocomplete="off" spellcheck={false} maxLength={4096} disabled={props.disabled}
        onFocus={() => input.select()} onBlur={() => { input.value = address(); }}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.isComposing) return;
          event.preventDefault(); event.stopPropagation(); input.blur();
        }} />
      <span class="file-address-display" aria-hidden="true" dir="rtl"><bdi dir="ltr">{address()}</bdi></span>
    </span>
    {props.trailing}
  </form>;
}
