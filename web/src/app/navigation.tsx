import { createEffect, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { Button, Icon } from "../components/index.ts";
import { SessionIndicator } from "../components/session-indicator.tsx";
import { inventoryScrollEdges, toggleInventorySection } from "../components/inventory.tsx";
import { openDialog, setView, view, type SidebarGroup } from "./state.ts";
import type { ApplicationActions } from "./contracts.ts";
import { updateAvailable } from "../features/settings/updates.ts";
import { chainNavigationScroll } from "./navigation-scroll.ts";

export function NavigationGroup(props: { name: SidebarGroup; label: string; children: JSX.Element; compose?(): void }) {
  const expanded = () => view.sidebarGroups[props.name];
  let group!: HTMLElement;
  let body!: HTMLDivElement;
  const reveal = () => group.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  createEffect(on(expanded, open => {
    if (open && !body.hasAttribute("data-folding")) reveal();
  }, { defer: true }));
  return <section ref={group} class="navigation-group">
    <Button id={`${props.name}-tab`} class="button group-toggle" aria-expanded={expanded()}
      aria-controls={`${props.name}-group`} onClick={event => {
        // Releasing a long press can also dispatch a click on the group.
        if (!view.contextOpen) toggleInventorySection(body, event, () => setView("sidebarGroups", props.name, !expanded()),
          () => { if (expanded()) reveal(); });
      }}>
      <span>{props.label}</span><Icon name="caret" />
    </Button>
    <Show when={props.name === "sessions"}>
      <Button id="session-add" class="button icon-button group-action" aria-label={view.issueSidebar.active ? "New issue" : "New session"}
        onClick={() => props.compose?.()}><Icon name="compose" /></Button>
    </Show>
    <div ref={body} id={`${props.name}-group`} class="group-body" inert={!expanded()}>
      <div>{props.children}</div>
    </div>
  </section>;
}

export function SidebarToggle(props: {
  id: "session-pin" | "sidebar-trigger" | "conversation-nav-toggle" | "session-tools-nav-toggle";
  actions: () => ApplicationActions;
  hidden?: boolean;
}) {
  const inside = props.id === "session-pin";
  const label = () => !inside ? "Open sidebar" : view.compact ? "Close sidebar" : view.sidebarCollapsed ? "Pin sidebar" : "Collapse sidebar";
  return <Button id={props.id} class="button icon-button" classList={{ "mobile-nav-toggle": !inside }}
    aria-label={label()} aria-controls="session-panel" aria-expanded={inside ? undefined : view.sidebarExpanded}
    hidden={props.hidden} inert={!inside && view.sidebar}
    onClick={() => inside ? props.actions().toggleSessionPin() : props.actions().showSidebar()}><Icon name="sidebar" /></Button>;
}

export function Navigation(props: { actions: () => ApplicationActions; children: JSX.Element }) {
  let navigation!: HTMLElement;
  onMount(() => {
    const projects = navigation.querySelector("#sessions-group")!.parentElement!;
    const clipped = new Set<Element>();
    let disconnect: (() => void) | undefined;
    const visibility = new IntersectionObserver(entries => {
      for (const { target, intersectionRatio } of entries) {
        if (intersectionRatio < 1) clipped.add(target);
        else clipped.delete(target);
        if (target !== projects) target.toggleAttribute("data-chain", clipped.has(target));
      }
      // Projects can reveal any clipped group. Changing which group is clipped
      // must not invalidate styles for every project and session on each crossing.
      projects.toggleAttribute("data-chain", clipped.size > 0);
      if (clipped.size) disconnect ??= chainNavigationScroll(navigation);
      else { disconnect?.(); disconnect = undefined; }
    }, { root: navigation, threshold: 1 });
    for (const group of navigation.children) visibility.observe(group);
    onCleanup(() => { visibility.disconnect(); disconnect?.(); });
  });
  return <>
    <div id="navigation-rail" class="panel-header sidebar-brand">
      <SidebarToggle id="session-pin" actions={props.actions} />
      <span>erga</span>
      <button type="button" id="connection-status" class={`connection-dot${view.connection.connected ? " connected" : view.connection.reconnecting ? " reconnecting" : ""}${view.connection.degraded ? " degraded" : ""}`}
        hidden={view.connection.connected && !view.connection.degraded} aria-description="Reconnect to the server"
        title={view.connection.degraded ? view.connection.reason : view.connection.label}
        aria-label={view.connection.degraded ? view.connection.reason : view.connection.label}><span class="connection-light" aria-hidden="true" /></button>
      <Button id="inbox-tab" class="button icon-button" aria-label="Inbox" aria-pressed={view.page === "inbox"}
        aria-controls="inbox-page" onClick={() => {
          if (props.actions().openWorkspace("inbox") && view.compact) setView("inboxItem", null);
        }}>
        <Icon name="inbox" />
        <Show when={view.signedIn && props.actions().inbox.hasUnread()}><SessionIndicator state="unread" label="Unread notifications" /></Show>
      </Button>
      <Button class="button icon-button" aria-label="Global search" aria-keyshortcuts="Meta+k Control+k"
        onClick={() => openDialog("global-search-dialog")}><Icon name="search" /></Button>
    </div>
    <nav id="workspace-tabs" class="workspace-navigation" aria-label="Workspace" ref={el => { navigation = el; inventoryScrollEdges(el); }}>
      {props.children}
    </nav>
    <Button id="workspace-menu-toggle" class="button sidebar-destination" aria-label="Settings" aria-pressed={view.page === "settings"}
      aria-controls="settings-page" onClick={() => props.actions().openWorkspace("settings")}>
      <Icon name="settings" />
      <Show when={updateAvailable()}><span class="settings-update-badge">Update</span></Show>
    </Button>
  </>;
}
