import { For, Show, createMemo, createSignal, createEffect, mapArray } from "solid-js";
import { Button, EmptyState, Icon, LoadingPlaceholder } from "../../components/index.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view, setView } from "../../app/state.ts";
import { tokenCount } from "../../app/usage.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { sessionToolsView } from "../session-tools/controller.ts";
import "./context-details.css";

const categories = [
  ["systemPrompt", "System prompt"], ["customInstructions", "Custom instructions"],
  ["systemTools", "System tools"], ["mcpTools", "MCP tools"], ["messages", "Messages"],
] as const;
let percentage: Intl.NumberFormat | undefined;
export function showUsagePage(page: "summary" | "context") {
  setView("usagePage", page);
  queueMicrotask(() => {
    if (view.composerPanel !== "usage" || view.usagePage !== page) return;
    const scroll = document.querySelector(".composer-popover-scroll");
    if (scroll) scroll.scrollTop = 0;
    document.getElementById(page === "context" ? "context-back" : "usage-context-open")?.focus({ preventScroll: true });
  });
}
export function ContextComposition(props: { actions: () => ApplicationActions }) {
  const [query, setQuery] = createSignal("");
  const slot = () => sessionToolsView.slots.context;
  const data = () => { const snapshot = slot().data; return snapshot?.kind === "context" ? snapshot : undefined; };
  const summary = () => data()?.summary;
  const available = () => sessionToolsView.available.includes("context");
  const total = createMemo(() => summary()?.totalTokens);
  const share = (tokens: number) => {
    const count = total();
    if (!count) return "—";
    percentage ??= new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
    return `${percentage.format(tokens / count * 100)}%`;
  };
  const parents = createMemo(() => {
    const labels = new Map<string, string>();
    for (const row of data()?.rows ?? []) labels.set(row.id, row.label);
    return labels;
  });
  const search = createMemo(() => query().trim().toLowerCase());
  const searching = createMemo(() => !!search());
  const rows = createMemo(mapArray(() => available() && summary() && data()?.rows, row => <tr>
    <th scope="row">{row.label}<small>{row.kind}</small>
      <Show when={row.parentId && parents().get(row.parentId!)}>{parent => <small>Included in {parent()}</small>}</Show>
    </th><td>{tokenCount(row.tokens)}</td><td>{share(row.tokens)}</td>
  </tr>));
  const searchRows = createMemo(() => searching() ? data()?.rows.map(row =>
    `${row.label} ${row.kind} ${parents().get(row.parentId ?? "") ?? ""}`.toLowerCase()) : undefined);
  const sources = createMemo(() => {
    const index = searchRows();
    // mapArray reuses its output buffer; sameOrder needs an independent snapshot.
    if (!index) return rows().slice();
    const term = search();
    return rows().filter((_, i) => index[i]!.includes(term));
  }, [], { equals: sameOrder });
  createEffect(() => { sessionToolsView.binding; setQuery(""); });
  return <section class="context-composition" aria-label="Context composition">
    <header class="context-composition-heading">
      <Button id="context-back" class="button icon-button" aria-label="Back to usage" onClick={() => showUsagePage("summary")}><Icon name="back" /></Button>
      <h3>Context composition</h3>
      <Button class="button icon-button" aria-label="Refresh context composition"
        aria-busy={slot().loading}
        disabled={!available() || !sessionToolsView.online || slot().loading}
        onClick={() => props.actions().sessionTools.refresh("context")}><Icon name="refresh" /></Button>
    </header>
    <div class="context-composition-body">
      <Show when={available()} fallback={<p class="field-help">Update abr and reload its extension to view context composition.</p>}>
        <Show when={!sessionToolsView.online || slot().error}>
          <p class="field-help" role="status">{!sessionToolsView.online ? "Offline" : "Context composition is unavailable."}</p>
        </Show>
        <Show when={!data() && slot().loading}><LoadingPlaceholder variant="inline" label="Loading context composition" /></Show>
        <Show when={data() && !summary()}><p class="field-help">Context composition has not been reported yet.</p></Show>
        <Show when={summary()}>{value => <>
          <section aria-label="Context totals">
            <div class="context-composition-total"><strong>{tokenCount(value().totalTokens)} / {tokenCount(value().limit)} tokens</strong>
              <span>{value().limit ? `${Math.round(value().totalTokens / value().limit * 100)}%` : "—"}</span></div>
            <div class="context-bar" role="meter" aria-label="Detailed context window used" aria-valuemin={0}
              aria-valuemax={Math.max(value().limit, value().totalTokens)} aria-valuenow={value().totalTokens}>
              <span style={{ width: `${value().limit ? Math.min(100, value().totalTokens / value().limit * 100) : 0}%` }} />
            </div>
            <p class="field-help context-model">Tokenized with {value().modelId} · {value().modelSource}</p>
          </section>
          <table class="context-composition-table" aria-label="Context categories">
            <thead><tr><th>Category</th><th>Tokens</th><th>Of context</th></tr></thead>
            <tbody><For each={categories}>{([key, label]) => <tr>
              <th scope="row">{label}</th><td>{tokenCount(value().categories[key])}</td><td>{share(value().categories[key])}</td>
            </tr>}</For></tbody>
          </table>
          <dl class="context-capacity">
            <dt>Free space</dt><dd>{tokenCount(value().categories.freeSpace)} tokens</dd>
            <dt>Reserved / overflow buffer</dt><dd>{tokenCount(value().categories.buffer)} tokens</dd>
            <dt>Effective input budget</dt><dd>{tokenCount(value().promptTokenLimit)} tokens</dd>
            <dt>Compaction threshold</dt><dd>{tokenCount(value().compactionThreshold)} tokens</dd>
            <dt>Successful compactions</dt><dd>{tokenCount(value().compactions)}</dd>
          </dl>
          <section aria-label="Context sources" class="context-sources">
            <label class="visually-hidden" for="context-source-search">Search context sources</label>
            <input id="context-source-search" type="search" placeholder="Search sources" value={query()}
              onInput={event => setQuery(event.currentTarget.value)} />
            <table class="context-composition-table" aria-label="Context source tokens">
              <thead><tr><th>Source</th><th>Tokens</th><th>Of context</th></tr></thead>
              <tbody>{sources()}</tbody>
            </table>
            <Show when={!sources().length}><EmptyState layout="inline" message={searching() ? "No matching sources" : "No source attribution reported."} /></Show>
            <p class="field-help">Source entries can overlap; parent totals include their children.</p>
            <Show when={data()!.rows.length < data()!.total}><p class="field-help">{data()!.rows.length} of {data()!.total} sources shown.</p></Show>
          </section>
        </>}</Show>
      </Show>
    </div>
  </section>;
}
