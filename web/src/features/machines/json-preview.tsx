import { Index, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { toggleLazyDetails } from "../../components/disclosure.ts";
import { FilePaneNote } from "./file-pane-note.tsx";
import type { PreviewProps } from "./preview-provider.tsx";
import { previewReader } from "./preview-bytes.ts";
import { PreviewPosition } from "./preview-position.tsx";

class NumericLiteral {
  constructor(readonly text: string) {}
}

function JsonNode(props: { name?: string; value: unknown; depth: number; comma?: boolean }) {
  const [open, setOpen] = createSignal(props.depth === 0);
  const [limit, setLimit] = createSignal(100);
  const children = createMemo(() => {
    const value = props.value;
    if (!value || typeof value !== "object" || value instanceof NumericLiteral) return;
    return Object.entries(value);
  });
  const brackets = () => Array.isArray(props.value) ? ["[", "]"] : ["{", "}"];
  const label = () => props.name === undefined ? "" : `${JSON.stringify(props.name)}: `;
  const suffix = () => props.comma ? "," : "";
  return <div class="json-node">
    <Show when={children()?.length && props.depth < 64} fallback={
      <span>{label()}{props.value instanceof NumericLiteral ? props.value.text :
        children()?.length ? "… (depth limit)" : JSON.stringify(props.value)}{suffix()}</span>
    }>
      <details open={open()} onToggle={event => toggleLazyDetails(event.currentTarget, setOpen)}>
        <summary>{label()}{brackets()[0]}{open() ? "" : ` … ${brackets()[1]}${suffix()} (${children()?.length})`}</summary>
        <Show when={open()}>
          <Index each={children()?.slice(0, limit())}>{(entry, index) =>
            <JsonNode name={Array.isArray(props.value) ? undefined : entry()[0]} value={entry()[1]}
              depth={props.depth + 1} comma={index + 1 < (children()?.length ?? 0)} />
          }</Index>
          <Show when={(children()?.length ?? 0) > limit()}>
            <Button class="button" onClick={() => setLimit(value => value + 100)}>Show more</Button>
          </Show>
          <span>{brackets()[1]}{suffix()}</span>
        </Show>
      </details>
    </Show>
  </div>;
}

export function JsonPreview(props: PreviewProps) {
  const [selected, setSelected] = createSignal(1);
  const [complete, setComplete] = createSignal<{ revision: string; text?: string }>();
  let scroll!: HTMLDivElement;
  const loadComplete = () => props.format === "json" && props.file.truncated && !props.file.binary &&
    props.file.size <= 2 * 1024 * 1024 && props.file.revision;
  createEffect(() => {
    const revision = loadComplete();
    if (!revision || !props.active || complete()?.revision === revision) return;
    const controller = new AbortController(), signal = controller.signal;
    onCleanup(() => controller.abort());
    void previewReader(props, signal)(0, props.file.size).then(bytes => {
      if (!signal.aborted) setComplete({ revision, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
    }).catch(() => { if (!signal.aborted) setComplete({ revision }); });
  });
  const lines = createMemo(() => {
    if (props.format !== "jsonl") return;
    const values = props.file.content.split(/\r?\n/);
    if (props.file.truncated) values.pop();
    return values.filter(value => value.trim());
  });
  const count = () => lines()?.length ?? 1;
  const position = () => Math.min(count(), selected());
  const jump = (value: number) => { setSelected(value); scroll.scrollTo(0, 0); };
  const parsed = createMemo(() => {
    const file = props.file;
    const revision = loadComplete();
    if (revision && complete()?.revision !== revision) return { loading: true };
    const fullText = revision ? complete()?.text : undefined;
    if (file.binary || (file.truncated && !lines() && fullText === undefined)) return { error: "A complete UTF-8 document is required. Use Source or download the original." };
    if (!count()) return { error: "No complete JSON records in this preview." };
    try {
      const text = fullText ?? lines()?.[position() - 1] ?? file.content;
      const value: unknown = JSON.parse(text, (_key, item, context?: { source?: string }) =>
        typeof item === "number" && context?.source ? new NumericLiteral(context.source) : item);
      return { value };
    } catch {
      return { error: `Invalid JSON${lines() ? ` in record ${position()}` : ""}. Use Source to inspect the original.` };
    }
  });
  createEffect(() => props.setLoading(Boolean(parsed().loading)));
  return <>
    <Show when={lines() && count() > 0}>
      <div class="document-tools">
        <Button class="button icon-button" aria-label="Previous record" disabled={position() <= 1} onClick={() => jump(position() - 1)}><Icon name="back" /></Button>
        <PreviewPosition label="Record number" current={position()} count={count()} jump={jump} />
        <Button class="button icon-button" aria-label="Next record" disabled={position() === count()} onClick={() => jump(position() + 1)}><Icon name="forward" /></Button>
      </div>
    </Show>
    <Show when={props.file.truncated && lines()}><FilePaneNote role="status">Partial preview. Only complete records are shown.</FilePaneNote></Show>
    <div ref={scroll} class="document-scroll json-preview" aria-label="JSON preview">
      <Show when={parsed().error}>{message => <FilePaneNote role="alert">{message()}</FilePaneNote>}</Show>
      <Show when={!parsed().error && !parsed().loading}>
        <Show when={position()} keyed>{_record => <JsonNode depth={0} value={parsed().value} />}</Show>
      </Show>
    </div>
  </>;
}
