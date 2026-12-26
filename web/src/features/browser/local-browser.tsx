import { For, Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import { previewAddress } from "../../../../src/protocol/browser-preview.ts";
import { Button, Icon } from "../../components/index.ts";
import { scrollHeader } from "../../components/header-trail.tsx";
import { nextTabIndex } from "../../shared/tab-navigation.ts";
import { FileToolbar } from "../machines/file-toolbar.tsx";
import { connectPreview, type PreviewRequest } from "./preview-connection.ts";
import { browserState } from "./session-state.ts";
import "./local-browser.css";

interface BrowserProps {
  machineId: string;
  request: PreviewRequest;
  link: { href: string } | null;
  tabHost: HTMLElement;
  workspaceKey: string;
  hidden: boolean;
  expanded: boolean;
  change(tabs: string[], index: number, expanded: boolean): void;
  consumeLink(): void;
}
function newTab(href = "") {
  const [address, update] = createSignal(href);
  return { address, update };
}
type Tab = ReturnType<typeof newTab>;

export function LocalBrowser(props: BrowserProps) {
  const saved = browserState(props.workspaceKey);
  const [tabs, setTabs] = createSignal(saved?.tabs.map(href => newTab(href)) ?? [newTab()]);
  const [active, select] = createSignal(tabs()[saved?.active ?? 0]!);
  const [full, setFull] = createSignal(false);
  let strip!: HTMLDivElement;
  function add(href = "") {
    const existing = tabs().find(tab => tab.address() === href);
    if (existing) { select(existing); return; }
    if (tabs().length >= 8) { setFull(true); return; }
    const tab = newTab(href);
    setTabs(previous => [...previous, tab]);
    select(tab);
  }
  function close(tab: Tab) {
    const index = tabs().indexOf(tab);
    const rest = tabs().filter(item => item !== tab);
    if (!rest.length) rest.push(newTab());
    if (active() === tab) select(rest[index] ?? rest.at(-1)!);
    setTabs(rest);
    setFull(false);
  }
  createEffect(on(() => props.link, link => {
    if (!link) return;
    props.consumeLink();
    const blank = tabs().find(tab => !tab.address());
    if (blank) { setTabs(tabs().filter(tab => tab !== blank)); }
    add(link.href);
  }));
  createEffect(() => {
    if (props.hidden) return;
    const index = tabs().indexOf(active());
    if (index >= 0) props.change(tabs().map(tab => tab.address()), index, props.expanded);
  });
  function revealTab() {
    const tab = strip.querySelector<HTMLElement>('[aria-selected="true"]')?.parentElement;
    if (!tab || !strip.clientWidth) return;
    tab.scrollIntoView({ block: "nearest", inline: tab.offsetWidth > strip.clientWidth ? "start" : "nearest" });
  }
  createEffect(on([active, () => active().address()], () => queueMicrotask(revealTab)));
  onMount(() => {
    const resize = new ResizeObserver(revealTab);
    resize.observe(strip);
    onCleanup(() => resize.disconnect());
  });
  function keys(event: KeyboardEvent) {
    if (!(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "tab") return;
    const next = nextTabIndex(event.key, tabs().indexOf(active()), tabs().length);
    if (event.key === "Delete") close(active());
    else if (next >= 0) select(tabs()[next]!);
    else return;
    event.preventDefault();
    queueMicrotask(() => strip.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
  }
  return <section class="local-browser" aria-label="Local browser" hidden={props.hidden}>
    <Portal mount={props.tabHost}><div class="browser-tabs" hidden={props.hidden}>
      <div class="session-file-tabs" ref={strip} role="tablist" aria-label="Browser tabs" onKeyDown={keys} onWheel={scrollHeader}
        hidden={props.hidden || tabs().length === 1 && !active().address()}>
        <For each={tabs()}>{tab => {
          const label = () => tab.address().replace(/^http:\/\//, "").replace(/\/$/, "") || "New tab";
          const caption = () => {
            if (!tab.address()) return "New tab";
            const url = new URL(tab.address());
            return (url.port || "80") + label().slice(url.host.length);
          };
          return <span class="session-file-tab" data-active={active() === tab}>
            <Button class="session-file-tab-select" role="tab" aria-label={label()} aria-selected={active() === tab}
              tabIndex={active() === tab ? 0 : -1} onClick={() => select(tab)}>
              <span>{caption()}</span>
            </Button>
            <Button class="session-file-tab-close" tabIndex={-1} aria-label={`Close ${label()}`} onClick={() => close(tab)}><Icon name="close" /></Button>
          </span>;
        }}</For>
      </div>
      <Button class="button icon-button" aria-label="New browser tab" disabled={tabs().length === 1 && !active().address()} onClick={() => add()}><Icon name="plus" /></Button>
    </div></Portal>
    <Show when={full()}><p class="session-tools-status" role="alert">Close a browser tab before opening another.</p></Show>
    <For each={tabs()}>{tab => <BrowserPage tab={tab} active={!props.hidden && active() === tab} machineId={props.machineId} request={props.request} />}</For>
  </section>;
}

export function MachineBrowserPage(props: Pick<BrowserProps, "machineId" | "request"> & { href: string; change(href: string): void }) {
  const tab = newTab(props.href);
  createEffect(on(tab.address, props.change));
  return <section class="local-browser" aria-label="Local browser">
    <BrowserPage tab={tab} active machineId={props.machineId} request={props.request} />
  </section>;
}

function BrowserPage(props: Pick<BrowserProps, "machineId" | "request"> & { tab: Tab; active: boolean }) {
  const machineId = props.machineId, tab = props.tab;
  let frame!: HTMLIFrameElement;
  let disconnect: (() => void) | undefined, closePendingPopup: (() => void) | undefined;
  const [history, setHistory] = createSignal<string[]>([]);
  const [index, setIndex] = createSignal(-1);
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  function record(href: string) {
    if (href !== history()[index()]) {
      const entries = [...history().slice(0, index() + 1), href].slice(-64);
      setHistory(entries); setIndex(entries.length - 1);
    }
    tab.update(href);
  }
  function open(value: string, at?: number) {
    const address = previewAddress(value);
    if (!address) { setError("Enter a local HTTP address or a port from 1 to 65535."); return; }
    disconnect?.();
    frame.src = "about:blank";
    if (at !== undefined) setIndex(at);
    record(address.href);
    setError(""); setLoading(true);
    disconnect = connectPreview(props.request, machineId, address, frame, href => {
      record(href); setLoading(false);
    }, message => { setError(message); setLoading(false); });
  }
  function external() {
    const address = previewAddress(tab.address());
    if (!address) return;
    closePendingPopup?.();
    closePendingPopup = connectPreview(props.request, machineId, address, null, () => {}, setError);
  }
  function jump(step: number) {
    const next = index() + step, href = history()[next];
    if (href) open(href, next);
  }
  let opened = false;
  createEffect(on(() => props.active, active => {
    if (!active || opened) return;
    opened = true;
    if (tab.address()) open(tab.address());
  }));
  onCleanup(() => { disconnect?.(); closePendingPopup?.(); });
  return <div class="browser-page" role="tabpanel" hidden={!props.active} aria-busy={loading()}>
    <FileToolbar label="Local address" address={tab.address()} navigate={open}
      trailing={<Button type="button" class="button icon-button" aria-label="Open in new tab" disabled={!tab.address()} onClick={external}><Icon name="expand" /></Button>}>
        <Button type="button" class="button icon-button" aria-label="Back" disabled={index() <= 0} onClick={() => jump(-1)}><Icon name="back" /></Button>
        <Button type="button" class="button icon-button" aria-label="Forward" disabled={index() >= history().length - 1} onClick={() => jump(1)}><Icon name="forward" /></Button>
        <Button type="button" class="button icon-button" aria-label="Reload page" disabled={!tab.address()} onClick={() => open(tab.address())}><Icon name="refresh" /></Button>
    </FileToolbar>
    <Show when={error()}><p role="alert" class="session-tools-status">{error()}</p></Show>
    <Show when={loading()}><p role="status" class="session-tools-status">Opening…</p></Show>
    <iframe ref={frame} hidden={loading() || !tab.address() || Boolean(error())} title="Browser preview" referrerpolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" />
  </div>;
}
