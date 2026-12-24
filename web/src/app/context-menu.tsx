import { For, Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import { ContextMenu } from "@kobalte/core/context-menu";
import { useMenuContext } from "@kobalte/core/menu";
import { view, setView } from "./state.ts";
import type { ApplicationActions } from "./contracts.ts";
import type { ContextAction, ContextTarget } from "./context-types.ts";
import { ContextMenuSurface } from "../components/context-menu-surface.tsx";
import { CopyMenuItem } from "../components/copy-button.tsx";
import { Icon } from "../components/index.ts";
import { openContextMenu } from "../shared/menu-trigger.ts";
import { createTouchDoubleTap } from "../shared/touch-double-tap.ts";
import { favoriteKey, projectKey } from "../../../src/protocol/favorites.ts";
import { folderColors } from "../../../src/protocol/project-colors.ts";
import { projectAppearance } from "../features/sessions/project-colors.ts";
import { notificationMode } from "../features/sessions/notifications.ts";
import { isMessagePinned } from "../features/timeline/message-pins.ts";

const nativeControls = ".xterm,.cm-editor,input,textarea,select,a[href],[contenteditable]:not([contenteditable=false]),[role=combobox],[role=listbox],[aria-haspopup=listbox]";
const tabBars = '#navigation-rail,.sidebar-destination,.group-toggle[aria-expanded="false"],[role=tablist]';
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
    let retargeting = false;
    const finishRetarget = () => { retargeting = false; };
    // The whole-app trigger is excluded by the default outside-interaction handler.
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && menu.contentRef()?.contains(event.target)) return;
      // A second right-click retargets the existing menu in contextmenu, rather
      // than tearing down its focus scope on pointerdown or the ensuing focusin.
      if (event instanceof PointerEvent) {
        retargeting = event.button === 2;
        if (retargeting) return;
      }
      if (event.type === "focusin" && retargeting) return;
      const opener = props.opener();
      if (event.target instanceof Node && opener?.contains(event.target) &&
          (event.type === "focusin" || opener.hasAttribute("data-context-trigger"))) return;
      props.onInteractOutside();
      menu.close();
    };
    const close = () => menu.close();
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside, true);
    document.addEventListener("contextmenu", finishRetarget, true);
    document.addEventListener("pointerup", finishRetarget, true);
    document.addEventListener("abr:close-context-menu", close);
    onCleanup(() => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside, true);
      document.removeEventListener("contextmenu", finishRetarget, true);
      document.removeEventListener("pointerup", finishRetarget, true);
      document.removeEventListener("abr:close-context-menu", close);
    });
  });
  return null;
}

function ProjectColorMenu(props: { projectId: string; run: (action: ContextAction) => void }) {
  return <ContextMenu.RadioGroup class="folder-palette" aria-label="Folder color" value={projectAppearance(props.projectId).color}>
    <For each={folderColors}>{color => {
      const label = color[0]!.toUpperCase() + color.slice(1);
      return <ContextMenu.RadioItem class="folder-swatch" value={color}
        aria-label={`${label} folder color`} textValue={label} data-folder-color={color}
        closeOnSelect onSelect={() => props.run({ folderColor: color })}>
        <span class="folder-color-dot" aria-hidden="true"><ContextMenu.ItemIndicator><Icon name="check" /></ContextMenu.ItemIndicator></span>
      </ContextMenu.RadioItem>;
    }}</For>
  </ContextMenu.RadioGroup>;
}

export function ContextSurface(props: ContextSurfaceProps) {
  const [disabled, setDisabled] = createSignal(false);
  const [context, setContext] = createSignal<ContextTarget | null>(null);
  const [headerMenu, setHeaderMenu] = createSignal(false);
  let opener: HTMLElement | null | undefined;
  let restoreFocus = true;
  let focusAtClose: Element | null = null;
  let deferredAction: { action: ContextAction; target: ContextTarget } | undefined;
  let pointerType = "mouse";
  const doubleTap = createTouchDoubleTap(event => {
    const target = event.target instanceof HTMLElement ? event.target : event.target instanceof Element ? event.target.parentElement : null;
    if (target) openContextMenu(target, { x: event.clientX, y: event.clientY });
  });
  function messageTargetFor(event: PointerEvent) {
    const target = event.target instanceof Element ? event.target : null;
    if (!view.signedIn || target?.closest(`${nativeControls},button,[role=button],summary`)) return;
    const element = target?.closest<HTMLElement>(".events .event");
    const key = element?.dataset.entryKey;
    return element && key ? { element, key } : undefined;
  }
  createEffect(() => {
    if (!view.signedIn) { setContext(null); opener = undefined; deferredAction = undefined; doubleTap.reset(); }
  });
  function prepare(event: MouseEvent | PointerEvent) {
    const target = event.target instanceof Element ? event.target : null;
    const tabBar = target?.closest(tabBars);
    const input = "pointerType" in event && event.pointerType ? event.pointerType : pointerType;
    const touchMessage = target?.closest(".events") && input !== "mouse" &&
      ("pointerType" in event || event.isTrusted);
    const native = !view.signedIn || tabBar || touchMessage || target?.closest(nativeControls);
    const next = native ? null : props.actions.contextFor(target);
    setDisabled(Boolean(native || !next));
    if (tabBar && event.type === "contextmenu") event.preventDefault();
    if (native || !next) {
      restoreFocus = false;
      document.dispatchEvent(new Event("abr:close-context-menu"));
      setContext(null); return;
    }
    restoreFocus = true;
    if (opener?.hasAttribute("data-context-trigger")) opener.setAttribute("aria-expanded", "false");
    opener = target?.closest<HTMLElement>("button,[tabindex]") ?? document.getElementById("events");
    setHeaderMenu(opener?.id === "session-actions-toggle");
    if (opener?.hasAttribute("data-context-trigger")) opener.setAttribute("aria-expanded", String(view.contextOpen));
    setContext(next);
  }
  function run(action: ContextAction) {
    const captured = context();
    if (!captured) return;
    if (typeof action === "string" && ["search-group", "info", "restart", "close", "fork", "rename", "tags", "teams", "project-alias", "machine-alias", "edit-message", "withdraw-message", "create-issue"].includes(action)) deferredAction = { action, target: captured };
    else return props.actions.contextAction(action, captured);
  }
  const code = () => { const current = context(); return current?.kind === "message" ? current.code : undefined; };
  const cwd = () => { const current = context(); return current?.kind === "session" || current?.kind === "project" ? current.cwd : undefined; };
  const projectContext = () => { const current = context(); return current?.kind === "project" ? current : undefined; };
  const sessionContext = () => { const current = context(); return current?.kind === "session" ? current : undefined; };
  const group = () => { const current = context(); return current?.kind === "group" ? current.name : undefined; };
  const messageTarget = () => { const current = context(); return current?.kind === "message" ? current.target : undefined; };
  const issueSource = () => { const current = context(); return current?.kind === "message" && current.source; };
  const messageId = () => { const current = context(); return current?.kind === "message" && current.id; };
  const messagePin = () => { const current = context(); return current?.kind === "message" ? current.pin : undefined; };
  const formula = () => { const current = context(); return current?.kind === "message" ? current.formula : undefined; };
  return <ContextMenu modal={false} fitViewport overflowPadding={8}
    placement={headerMenu() ? "bottom-end" : "right-start"} gutter={headerMenu() ? 4 : 2}
    shift={headerMenu() ? 0 : 2} flip={!headerMenu()} overlap={!headerMenu()}
    onOpenChange={open => {
      doubleTap.reset();
      focusAtClose = open ? null : document.activeElement;
      if (opener?.hasAttribute("data-context-trigger")) opener.setAttribute("aria-expanded", String(open));
      setView("contextOpen", open);
    }}>
    <MenuLifecycle opener={() => opener} onInteractOutside={() => { restoreFocus = false; }} />
    <ContextMenu.Trigger as="div" id="app" class={props.class} hidden={props.hidden} disabled={disabled()}
      onContextMenu={prepare} onPointerDown={event => {
        pointerType = event.pointerType;
        // A closing tap must not move the open menu to the long-press coordinates.
        if (pointerType !== "mouse" && view.contextOpen && opener?.hasAttribute("data-context-trigger") &&
            event.target instanceof Node && opener.contains(event.target)) {
          setDisabled(true);
          return;
        }
        if (event.pointerType !== "mouse") prepare(event);
        doubleTap.start(event, event.pointerType === "touch" ? messageTargetFor(event) : undefined);
      }}
      onPointerMove={doubleTap.move} onPointerCancel={doubleTap.reset}
      onPointerUp={event => { if (event.pointerType === "touch") doubleTap.end(event, messageTargetFor(event)); }}
      onKeyDown={event => {
        if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
        if (!(event.target instanceof Element)) return;
        if (event.target.closest(tabBars)) { event.preventDefault(); return; }
        if (event.target.closest(nativeControls)) return;
        const rect = event.target.getBoundingClientRect();
        if (!event.target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 12, clientY: rect.top + 16 }))) event.preventDefault();
      }}>{props.children}</ContextMenu.Trigger>
    <ContextMenuSurface aria-label="Actions" class={context()?.kind === "message" ? "message-actions-menu" : undefined}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (view.contextOpen) return;
          // A new keyboard target can take focus while the closing menu is still animating.
          const focused = document.activeElement;
          if (restoreFocus && (focused === focusAtClose || focused === document.body) &&
              !Object.values(view.dialogs).some(Boolean) && opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
          focusAtClose = null;
          if (deferredAction) {
            const pending = deferredAction;
            deferredAction = undefined;
            setContext(null);
            // Transfer focus only after the menu has released its focus scope.
            queueMicrotask(() => props.actions.contextAction(pending.action, pending.target));
            return;
          }
          setContext(null);
        }}>
        <Show when={group()}>
          <ContextMenu.Item class="context-item" onSelect={() => run("search-group")}><Icon name="search" />Search {group() === "sessions" && view.issueSidebar.active ? "issues" : group()}</ContextMenu.Item>
          <Show when={group() === "machines"}>
            <ContextMenu.Item class="context-item" onSelect={() => run("filter-machines")}><Icon name="filter-lines" />Filter machines</ContextMenu.Item>
          </Show>
          <Show when={group() === "connections"}>
            <ContextMenu.Item class="context-item" onSelect={() => run("reload-connections")}><Icon name="refresh" />Reload connections</ContextMenu.Item>
          </Show>
        </Show>
        <Show when={context()?.selection}><CopyMenuItem label="Copy selection" copy={() => run("copy-selection")} /></Show>
        <Show when={formula()}>
          <CopyMenuItem label="Copy formula as LaTeX" copy={() => run("copy-formula-latex")} />
          <CopyMenuItem label="Copy formula as Markdown" copy={() => run("copy-formula-markdown")} />
          <CopyMenuItem label="Copy formula as HTML" copy={() => run("copy-formula-html")} />
          <CopyMenuItem label="Copy formula as MathML" copy={() => run("copy-formula-mathml")} />
          <ContextMenu.Separator class="context-separator" />
        </Show>
        <Show when={context()?.kind === "message"}><CopyMenuItem label="Copy message" copy={() => run("copy-message")} /></Show>
        <Show when={messageId()}>
          <CopyMenuItem label="Copy ID" copy={() => run("copy-id")} />
          <CopyMenuItem label="Copy link" icon="link" copy={() => run("copy-link")} />
        </Show>
        <Show when={messagePin()}>{pin =>
          <ContextMenu.Item class="context-item" onSelect={() => run(isMessagePinned(pin()) ? "unpin-message" : "pin-message")}>
            <Icon name="pin" />{isMessagePinned(pin()) ? "Unpin message" : "Pin message"}
          </ContextMenu.Item>
        }</Show>
        <Show when={issueSource()}><ContextMenu.Item class="context-item" onSelect={() => run("create-issue")}><Icon name="plan" />Create issue</ContextMenu.Item></Show>
        <Show when={messageTarget()}>
          <ContextMenu.Item class="context-item" disabled={!messageTarget()?.editable} onSelect={() => run("edit-message")}><Icon name="edit" />Edit message</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("withdraw-message")}><Icon name="back" />Rewind from here</ContextMenu.Item>
        </Show>
        <Show when={code()}><CopyMenuItem label="Copy code" copy={() => run("copy-code")} /></Show>
        <Show when={context()?.kind === "tool"}>
          <ContextMenu.Item class="context-item" onSelect={() => run("tool-details")}><Icon name="info" />Open tool details</ContextMenu.Item>
          <CopyMenuItem label="Copy tool name" copy={() => run("copy-tool")} />
        </Show>
        <Show when={context()?.kind === "session"}>
          <ContextMenu.Item class="context-item" onSelect={() => run("open")}><Icon name="messages" />Open session</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!cwd()} onSelect={() => run("files")}><Icon name="folder" />Files</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("info")}><Icon name="info" />Info</ContextMenu.Item>
          <Show when={sessionContext()}>{session => <>
            <ContextMenu.Item class="context-item" disabled={view.favoriteBusy.includes(favoriteKey({ kind: "session", sessionId: session().id }))}
              onSelect={() => run(session().starred ? "unstar" : "star")}><Icon name="star" />{session().starred ? "Unstar" : "Star"}</ContextMenu.Item>
            <ContextMenu.Item class="context-item" onSelect={() => run(notificationMode(session().id) ? "mute" : "notify")}>
              <Icon name="bell" />{notificationMode(session().id) ? "Mute notifications" : "Notify on completion"}
            </ContextMenu.Item>
            <ContextMenu.Item class="context-item" onSelect={() => run(notificationMode(session().id) === "agent" ? "notify" : "notify-agent")}>
              <Icon name="agents" />{notificationMode(session().id) === "agent" ? "Notify on completion" : "Agent notifications only"}
            </ContextMenu.Item>
          </>}</Show>
          <ContextMenu.Item class="context-item" disabled={!sessionContext()?.fork} onSelect={() => run("fork")}><Icon name="fork" />Fork session</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!sessionContext()?.restart} onSelect={() => run("restart")}><Icon name="refresh" />Restart session</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!sessionContext()?.close} onSelect={() => run("close")}><Icon name="logout" />Close session</ContextMenu.Item>
          <ContextMenu.Item class="context-item" disabled={!sessionContext()?.teams} onSelect={() => run("teams")}><Icon name="teams" />{sessionContext()?.teamsConnected ? "Disconnect Teams" : "Connect Teams"}</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run(sessionContext()?.unread ? "mark-read" : "mark-unread")}>
            <Icon name={sessionContext()?.unread ? "mail-open" : "mail"} />
            {sessionContext()?.unread ? "Mark as read" : "Mark as unread"}
          </ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("rename")}><Icon name="edit" />Rename</ContextMenu.Item>
          <ContextMenu.Item class="context-item" onSelect={() => run("tags")}><Icon name="tag" />Edit tags</ContextMenu.Item>
          <Show when={sessionContext()?.canMoveUp || sessionContext()?.canMoveDown}>
            <ContextMenu.Separator class="context-separator" />
            <ContextMenu.Item class="context-item" disabled={!sessionContext()?.canMoveUp} onSelect={() => run("session-move-up")}><Icon name="arrow-up" />Move session up</ContextMenu.Item>
            <ContextMenu.Item class="context-item" disabled={!sessionContext()?.canMoveDown} onSelect={() => run("session-move-down")}><Icon name="arrow-down" />Move session down</ContextMenu.Item>
          </Show>
          <ContextMenu.Separator class="context-separator" />
          <CopyMenuItem label="Copy session ID" copy={() => run("copy-id")} />
          <CopyMenuItem label="Copy workspace path" icon="folder" disabled={!cwd()} copy={() => run("copy-path")} />
        </Show>
        <Show when={projectContext()}>{project => <>
          <ProjectColorMenu projectId={projectKey(project().machineId, project().cwd)} run={run} />
          <Show when={project().canMoveUp || project().canMoveDown}>
            <ContextMenu.Separator class="context-separator" />
            <ContextMenu.Item class="context-item" disabled={!project().canMoveUp} onSelect={() => run("project-move-up")}><Icon name="arrow-up" />Move project up</ContextMenu.Item>
            <ContextMenu.Item class="context-item" disabled={!project().canMoveDown} onSelect={() => run("project-move-down")}><Icon name="arrow-down" />Move project down</ContextMenu.Item>
          </Show>
          <ContextMenu.Separator class="context-separator" />
          <ContextMenu.Item class="context-item" onSelect={() => run("project-alias")}><Icon name="edit" />Set project alias</ContextMenu.Item>
          <CopyMenuItem label="Copy project path" icon="folder" disabled={!cwd()} copy={() => run("copy-path")} />
        </>}</Show>
        <Show when={context()?.kind === "machine"}>
          <ContextMenu.Item class="context-item" onSelect={() => run("machine-alias")}><Icon name="edit" />Set machine alias</ContextMenu.Item>
        </Show>
    </ContextMenuSurface>
  </ContextMenu>;
}
