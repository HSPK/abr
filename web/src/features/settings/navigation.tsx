import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { Agent } from "../../../../src/protocol/agent-settings.ts";
import { Button, Icon } from "../../components/index.ts";
import { InventoryRow } from "../../components/inventory.tsx";
import { SearchInput } from "../../components/search-input.tsx";

export const agentNames = { copilot: "GitHub Copilot", codex: "Codex", claude: "Claude Code" };
export type Destination = "general" | "sessions" | "app" | "connection" | Agent;
type Item = { id: Destination; label: string; icon: string; keywords: string };
const agentKeywords = "agents machine default model api key base url sign in login switch account";
const groups: { label: string; items: Item[] }[] = [
  { label: "Preferences", items: [
    { id: "general", label: "General", icon: "sliders", keywords: "appearance theme light dark search result time zone confirm closing session interactive html previews javascript trusted https origins" },
    { id: "sessions", label: "Sessions", icon: "messages", keywords: "completion notifications notify launch machine default launcher tmux herdr copilot model context effort" },
  ] },
  { label: "Agents", items: [
    { id: "copilot", label: agentNames.copilot, icon: "agents", keywords: agentKeywords },
    { id: "codex", label: agentNames.codex, icon: "terminal", keywords: `openai ${agentKeywords}` },
    { id: "claude", label: agentNames.claude, icon: "brackets", keywords: `anthropic cc ${agentKeywords}` },
  ] },
  { label: "System", items: [
    { id: "app", label: "Application", icon: "cube", keywords: "software update version install erga web" },
    { id: "connection", label: "Connection", icon: "plug", keywords: "server browser session live link latency disconnect sign out logout" },
  ] },
];

export function SettingsNavigation(props: { active: Destination; select(id: Destination): void; close(): void }) {
  const [search, setSearch] = createSignal("");
  const [searching, setSearching] = createSignal(false);
  let input!: HTMLInputElement, toggle!: HTMLButtonElement;
  const shortcut = (event: KeyboardEvent) => {
    if (event.key !== "/" || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey ||
        !(event.target instanceof Element) || !event.target.closest("#settings-page") ||
        event.target.closest("input, textarea, select, [contenteditable], [data-kb-top-layer]")) return;
    event.preventDefault();
    setSearching(true);
    input.focus();
  };
  document.addEventListener("keydown", shortcut);
  onCleanup(() => document.removeEventListener("keydown", shortcut));
  const matches = createMemo(() => {
    const words = search().toLowerCase().trim().split(/\s+/);
    return groups.map(group => ({ ...group, items: group.items.filter(item => {
      const text = `${group.label} ${item.label} ${item.keywords}`.toLowerCase();
      return words.every(word => text.includes(word));
    }) })).filter(group => group.items.length);
  });
  let nav!: HTMLElement;
  function select(id: Destination) {
    setSearch("");
    setSearching(false);
    props.select(id);
    queueMicrotask(() => {
      const selected = nav.querySelector<HTMLButtonElement>("[aria-current]");
      selected?.focus({ preventScroll: true });
      selected?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }
  return <aside class="settings-sidebar">
    <header class="panel-header sidebar-toolbar settings-header">
      <Button class="button settings-back" aria-label="Back to app · Close settings" onClick={props.close} hidden={searching()}>
        <Icon name="back" />Back to app
      </Button>
      <div class="search-field" hidden={!searching()}>
        <Icon name="search" />
        <SearchInput ref={input} aria-label="Search settings" placeholder="Search…" value={search()}
          onInput={event => setSearch(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === "Escape") {
              event.preventDefault();
              if (search()) setSearch("");
              else { setSearching(false); toggle.focus(); }
            }
            if (event.key !== "Enter") return;
            const items = matches().flatMap(group => group.items);
            const first = items.find(item => item.label.toLowerCase().includes(search().trim().toLowerCase())) ?? items[0];
            if (first) { event.preventDefault(); select(first.id); }
          }} />
      </div>
      <Button ref={toggle} class="button icon-button" aria-label={searching() ? "Close search" : "Search settings"}
        aria-expanded={searching()} onClick={() => {
          setSearch(""); setSearching(open => !open);
          if (searching()) input.focus();
        }}>
        <Icon name={searching() ? "close" : "search"} />
      </Button>
    </header>
    <nav ref={nav} aria-label="Settings navigation" class="settings-navigation">
      <Show when={!matches().length}><p class="field-help" role="status">No matching settings</p></Show>
      <For each={matches()}>{group => <div class="inventory-list">
        <h2>{group.label}</h2>
        <For each={group.items}>{item =>
          <InventoryRow title={item.label} leading={<Icon name={item.icon} />} selected={item.id === props.active}
            aria-current={item.id === props.active ? "page" : undefined}
            onClick={() => select(item.id)} />
        }</For>
      </div>}</For>
    </nav>
  </aside>;
}
