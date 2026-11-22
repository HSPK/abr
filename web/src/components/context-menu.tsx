import { Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import { ContextMenu } from "@kobalte/core/context-menu";
import { useMenuContext } from "@kobalte/core/menu";
import { view, setView } from "../app/state.ts";
import type { ApplicationActions } from "../app/contracts.ts";
import type { ContextAction, ContextTarget } from "../app/context-types.ts";
import { Icon } from "./index.tsx";
export interface ContextSurfaceProps {
  actions: Pick<ApplicationActions, "contextFor" | "contextAction">;
  class?: string;
  hidden?: boolean;
  children?: JSX.Element;
}
function MenuLifecycle(props: { onInteractOutside: () => void; opener: () => HTMLElement | null | undefined }) {
  const menu = useMenuContext();
  createEffect(() => {
    if (!view.signedIn || Object.values(view.dialogs).some(Boolean)) menu.close();
  });
  createEffect(() => {
    if (!menu.isOpen()) return;
    // The whole-app trigger is excluded by the default outside-interaction handler.
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && menu.contentRef()?.contains(event.target)) return;
      const opener = props.opener();
      if (event.target instanceof Node && opener?.hasAttribute("data-context-trigger") && opener.contains(event.target)) return;
      props.onInteractOutside();
      menu.close();
    };
    const close = () => menu.close();
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside, true);
    document.addEventListener("abr:close-context-menu", close);
    onCleanup(() => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside, true);
      document.removeEventListener("abr:close-context-menu", close);
    });
  });
  return null;
}

export function ContextSurface(props: ContextSurfaceProps) {
  const [disabled, setDisabled] = createSignal(false);
  const [context, setContext] = createSignal<ContextTarget | null>(null);
  let opener: HTMLElement | null | undefined;
  let restoreFocus = true;
  let deferredAction: { action: ContextAction; target: ContextTarget } | undefined;
  createEffect(() => {
    if (!view.signedIn) { setContext(null); opener = undefined; deferredAction = undefined; }
  });
  function prepare(event: MouseEvent | PointerEvent) {
    const target = event.target instanceof Element ? event.target : null;
    const native = !view.signedIn || target?.closest(".xterm,.cm-editor,input,textarea,select,a[href],[contenteditable=true],[role=combobox],[role=listbox],[aria-haspopup=listbox]");
    setDisabled(Boolean(native));
    if (native) return;
    restoreFocus = true;
    opener = target?.closest<HTMLElement>("button,[tabindex]") ?? document.getElementById("events");
    setContext(props.actions.contextFor(target));
  }
  function run(action: ContextAction) {
    const captured = context();
    if (!captured) return;
    if (["restart", "close", "fork", "project-alias", "machine-alias", "edit-message", "withdraw-message"].includes(action)) deferredAction = { action, target: captured };
    else props.actions.contextAction(action, captured);
  }
  const code = () => { const current = context(); return current?.kind === "message" ? current.code : undefined; };
  const cwd = () => { const current = context(); return current?.kind === "session" || current?.kind === "project" ? current.cwd : undefined; };
  const canRestart = () => { const current = context(); return current?.kind === "session" && current.restart; };
  const sessionContext = () => { const current = context(); return current?.kind === "session" ? current : undefined; };
  const messageTarget = () => { const current = context(); return current?.kind === "message" ? current.target : undefined; };
  const formula = () => { const current = context(); return current?.kind === "message" ? current.formula : undefined; };
  return <ContextMenu modal={false} overlap fitViewport overflowPadding={8}
    onOpenChange={open => {
      if (opener?.hasAttribute("data-context-trigger")) opener.setAttribute("aria-expanded", String(open));
      setView("contextOpen", open);
    }}>
    <MenuLifecycle opener={() => opener} onInteractOutside={() => { restoreFocus = false; }} />
    <ContextMenu.Trigger as="div" id="app" class={props.class} hidden={props.hidden} disabled={disabled()}
      onContextMenu={prepare} onPointerDown={event => { if (event.pointerType !== "mouse") prepare(event); }}
      onKeyDown={event => {
        if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
        if (!(event.target instanceof Element) || event.target.closest(".xterm,.cm-editor,input,textarea,select,[contenteditable=true],[role=combobox],[role=listbox],[aria-haspopup=listbox]")) return;
        event.preventDefault();
        const rect = event.target.getBoundingClientRect();
        event.target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: rect.left + 12, clientY: rect.top + 16 }));
      }}>{props.children}</ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Content class="context-menu" aria-label="Actions"
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (view.contextOpen) return;
          if (restoreFocus && !Object.values(view.dialogs).some(Boolean) && opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
          if (deferredAction) {
            const pending = deferredAction;
            deferredAction = undefined;
            setContext(null);
            // Open the dialog after the menu has released its focus scope.
            queueMicrotask(() => props.actions.contextAction(pending.action, pending.target));
            return;
          }
          setContext(null);
        }}>
        <Show when={context()?.selection}><ContextMenu.Item class="context-item" onSelect={() => run("copy-selection")}><Icon name="copy" />Copy selection</ContextMenu.Item></Show>
        <Show when={formula()}>
          <ContextMenu.Item class="context-item" onSelect={() => run("copy-formula-latex")}><Icon name="copy" />Copy formula as LaTeX</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("copy-formula-markdown")}><Icon name="copy" />Copy formula as Markdown</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("copy-formula-html")}><Icon name="copy" />Copy formula as HTML</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("copy-formula-mathml")}><Icon name="copy" />Copy formula as MathML</ContextMenu.Item>
          <ContextMenu.Separator class="context-separator" />
        </Show>
        <Show when={context()?.kind === "message"}><ContextMenu.Item class="context-item" onSelect={() => run("copy-message")}><Icon name="copy" />Copy message</ContextMenu.Item></Show>
        <Show when={messageTarget()}>
          <ContextMenu.Item class="context-item" disabled={!messageTarget()?.editable} onSelect={() => run("edit-message")}><Icon name="edit" />Edit message</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("withdraw-message")}><Icon name="back" />Withdraw from here</ContextMenu.Item>
        </Show>
        <Show when={code()}><ContextMenu.Item class="context-item" onSelect={() => run("copy-code")}><Icon name="copy" />Copy code</ContextMenu.Item></Show>
        <Show when={context()?.kind === "tool"}>
          <ContextMenu.Item class="context-item" onSelect={() => run("tool-details")}><Icon name="info" />Open tool details</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("copy-tool")}><Icon name="copy" />Copy tool name</ContextMenu.Item>
        </Show>
        <Show when={context()?.kind === "session"}>
          <ContextMenu.Item class="context-item" onSelect={() => run("open")}><Icon name="messages" />Open session</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!cwd()} onSelect={() => run("files")}><Icon name="folder" />Files</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("info")}><Icon name="info" />Info</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!sessionContext()?.fork} onSelect={() => run("fork")}><Icon name="fork" />Fork session</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!canRestart()} onSelect={() => run("restart")}><Icon name="refresh" />Restart session</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!sessionContext()?.close} onSelect={() => run("close")}><Icon name="logout" />Close session</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!sessionContext()?.teams} onSelect={() => run("teams")}><Icon name="teams" />{sessionContext()?.teamsConnected ? "Disconnect Teams" : "Connect Teams"}</ContextMenu.Item>
          <ContextMenu.CheckboxItem class="context-item" closeOnSelect checked={Boolean(sessionContext()?.notifyWhenFinish)}
            onChange={() => run("notify-finish")}><Icon name="notifications" />Notify when finish
            <ContextMenu.ItemIndicator><Icon name="check" /></ContextMenu.ItemIndicator>
          </ContextMenu.CheckboxItem>
          <ContextMenu.Item class="context-item" onSelect={() => run((context() as { unread?: boolean })?.unread ? "mark-read" : "mark-unread")}>
            <Icon name={(context() as { unread?: boolean })?.unread ? "mail-open" : "mail"} />
            {(context() as { unread?: boolean })?.unread ? "Mark as read" : "Mark as unread"}
          </ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("rename")}><Icon name="edit" />Rename</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("tags")}><Icon name="tag" />Edit tags</ContextMenu.Item>
          <ContextMenu.Separator class="context-separator" />
          <ContextMenu.Item class="context-item" onSelect={() => run("copy-id")}><Icon name="copy" />Copy session ID</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!cwd()} onSelect={() => run("copy-path")}><Icon name="folder" />Copy workspace path</ContextMenu.Item>
        </Show>
        <Show when={context()?.kind === "project"}>
          <ContextMenu.Item class="context-item" onSelect={() => run("project-alias")}><Icon name="edit" />Set project alias</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("machine-alias")}><Icon name="machines" />Set machine alias</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!cwd()} onSelect={() => run("copy-path")}><Icon name="folder" />Copy project path</ContextMenu.Item>
        </Show>
        <Show when={context()?.kind === "machine"}>
          <ContextMenu.Item class="context-item" onSelect={() => run("machine-alias")}><Icon name="edit" />Set machine alias</ContextMenu.Item>
        </Show>
        <Show when={context()?.kind === "workspace"}>
          <ContextMenu.Item class="context-item" onSelect={() => run("notifications")}><Icon name="notifications" />Notifications</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("sessions")}><Icon name="messages" />Sessions</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("machines")}><Icon name="machines" />Machines</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("refresh")}><Icon name="refresh" />Refresh</ContextMenu.Item>
        </Show>
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu>;
}
