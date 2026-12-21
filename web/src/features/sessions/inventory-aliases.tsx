import { Show, createSignal, onCleanup, onMount } from "solid-js";
import { inventoryAliasKey, inventoryAliasSchema, inventoryAliasesSchema, type InventoryAlias, type InventoryAliasTarget } from "../../../../src/protocol/inventory-aliases.ts";
import { Button } from "../../components/index.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import type { Request } from "../../shared/request.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { isRecord } from "../../shared/guards.ts";
import { projectFolderName } from "../../domain/project-groups.ts";

type Rename = { kind: "machine" | "project"; id: string; controller: InventoryAliases };
export const [renaming, setRenaming] = createSignal<Rename>();
export function sidebarRename(kind: Rename["kind"], id: string) {
  const edit = renaming();
  return edit?.kind === kind && edit.id === id ? edit : undefined;
}
const uncertain = (error: unknown) => error instanceof RequestFailure &&
  (error.status === 409 || error.kind === "network" || error.kind === "protocol" || error.status >= 500);
interface AliasContext {
  state: RuntimeState;
  request: Request;
  refresh(): void;
  disconnect(message: string): void;
}

export class InventoryAliases {
  private readonly items = new Map<string, InventoryAlias>();
  constructor(private readonly context: AliasContext) {}
  receive(value: unknown) {
    const parsed = inventoryAliasesSchema.safeParse(value ?? []);
    if (!parsed.success || new Set(parsed.data.map(item => inventoryAliasKey(item.target))).size !== parsed.data.length) throw new RequestFailure("protocol");
    for (const item of parsed.data) {
      const key = inventoryAliasKey(item.target);
      if (item.revision >= (this.items.get(key)?.revision ?? 0)) this.items.set(key, item);
    }
  }
  name(target: InventoryAliasTarget) { return this.items.get(inventoryAliasKey(target))?.name || ""; }
  snapshot(target: InventoryAliasTarget): InventoryAlias {
    const current = this.items.get(inventoryAliasKey(target));
    return { target: { ...target }, name: current?.name ?? "", revision: current?.revision ?? 0 };
  }
  reset() {
    this.items.clear();
    setRenaming(undefined);
  }
  async write(edit: InventoryAlias) {
    const epoch = this.context.state.epoch;
    const result = await this.context.request("/api/inventory-aliases", { method: "PUT", body: edit });
    if (epoch !== this.context.state.epoch) throw new RequestFailure("cancelled");
    const alias = inventoryAliasSchema.safeParse(isRecord(result) ? result.alias : undefined);
    if (!alias.success || inventoryAliasKey(alias.data.target) !== inventoryAliasKey(edit.target) ||
        alias.data.revision !== edit.revision + 1 || alias.data.name !== edit.name) throw new RequestFailure("protocol");
    this.receive([alias.data]);
    this.context.refresh();
  }
  async refresh() {
    const epoch = this.context.state.epoch;
    const result = await this.context.request("/api/sessions");
    if (epoch !== this.context.state.epoch) throw new RequestFailure("cancelled");
    if (!isRecord(result)) throw new RequestFailure("protocol");
    this.receive(result.aliases);
    this.context.refresh();
  }
  handleFailure(error: unknown) {
    if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
  }
}

export function AliasInput(props: {
  controller: InventoryAliases; target: InventoryAliasTarget; title: string; label?: string; hostname?: string; sidebar?: Rename;
}) {
  const { target, sidebar } = props;
  const original = () => target.kind === "project" ? projectFolderName(target.cwd) : props.hostname || "Unnamed machine";
  const [draft, setDraft] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [conflict, setConflict] = createSignal(false);
  let input!: HTMLInputElement, base: InventoryAlias | undefined;
  function close() {
    if (sidebar && sidebar === renaming()) setRenaming(undefined);
  }
  onMount(() => { if (sidebar) { input.focus(); input.select(); } });
  onCleanup(close);
  function reset() {
    base = undefined;
    setDraft(undefined); setError(""); setConflict(false);
    close();
  }
  async function commit(reload = false) {
    if (busy() || conflict() && !reload) return;
    const value = draft()?.trim();
    if (!reload && (!base || value === undefined || value === (base.name || original()))) { reset(); return; }
    const parsed = inventoryAliasSchema.safeParse({ ...base, name: value === original() ? "" : value });
    if (!reload && !parsed.success) { setError("Use a single-line alias up to 128 characters."); return; }
    setBusy(true);
    try {
      if (reload) await props.controller.refresh();
      else if (parsed.success && parsed.data.name !== base?.name) await props.controller.write(parsed.data);
      reset();
    } catch (reason) {
      props.controller.handleFailure(reason);
      const blocked = reload || uncertain(reason);
      setConflict(blocked);
      setError(blocked ? "Alias not confirmed. Reload before editing." : failureMessage(reason));
    } finally { setBusy(false); }
  }
  return <>
    <input ref={input} class="alias-input" classList={{ "inline-text": !sidebar }}
      aria-label={props.label ?? (target.kind === "project" ? "Project name" : "Machine alias")} maxLength={128} autocomplete="off"
      spellcheck={false} enterkeyhint="done" value={draft() ?? props.title} readOnly={busy() || conflict()} aria-busy={busy()}
      onFocus={() => {
        if (base || busy()) return;
        base = props.controller.snapshot(target);
        setDraft(props.title);
      }}
      onInput={event => {
        base ??= props.controller.snapshot(target);
        setDraft(event.currentTarget.value); setError("");
      }}
      onBlur={() => void commit()}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229 || !["Enter", "Escape"].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        if (event.key === "Escape") reset();
        input.blur();
      }} />
    <Show when={error()}>
      <span class="alias-error" role="alert">{error()}
        <Button class="button text-button" disabled={busy()} onClick={() => void commit(true)}>Reload latest</Button>
      </span>
    </Show>
  </>;
}
