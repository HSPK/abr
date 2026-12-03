import { Show } from "solid-js";
import { createStore } from "solid-js/store";
import { inventoryAliasKey, inventoryAliasSchema, inventoryAliasesSchema, type InventoryAlias, type InventoryAliasTarget } from "../../../../src/protocol/inventory-aliases.ts";
import { Button, Modal } from "../../components/index.ts";
import { closeDialog, onDialogClose, openDialog } from "../../app/state.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import type { Request } from "../../shared/request.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { isRecord } from "../../shared/guards.ts";

const [editor, setEditor] = createStore({
  kind: "project", original: "", name: "", busy: false, conflict: false, error: "",
});
interface AliasContext {
  state: RuntimeState;
  request: Request;
  refresh(): void;
  disconnect(message: string): void;
}

export class InventoryAliases {
  private readonly items = new Map<string, InventoryAlias>();
  private edit: InventoryAlias | undefined;
  constructor(private readonly context: AliasContext) {
    onDialogClose("inventory-alias-dialog", () => { this.edit = undefined; });
  }
  receive(value: unknown) {
    const parsed = inventoryAliasesSchema.safeParse(value ?? []);
    if (!parsed.success || new Set(parsed.data.map(item => inventoryAliasKey(item.target))).size !== parsed.data.length) throw new RequestFailure("protocol");
    for (const item of parsed.data) {
      const key = inventoryAliasKey(item.target);
      if (item.revision >= (this.items.get(key)?.revision ?? 0)) this.items.set(key, item);
    }
  }
  name(target: InventoryAliasTarget) { return this.items.get(inventoryAliasKey(target))?.name || ""; }
  open(target: InventoryAliasTarget, original: string) {
    if (!this.context.state.authenticated) return;
    const current = this.items.get(inventoryAliasKey(target));
    this.edit = { target: { ...target }, name: current?.name ?? "", revision: current?.revision ?? 0 };
    setEditor({ kind: target.kind, original, name: this.edit.name || original, busy: false, conflict: false, error: "" });
    openDialog("inventory-alias-dialog");
  }
  reset() {
    this.items.clear();
    this.edit = undefined;
    closeDialog("inventory-alias-dialog");
    setEditor({ name: "", original: "", busy: false, conflict: false, error: "" });
  }
  async save(event: Event) {
    event.preventDefault();
    const edit = this.edit, epoch = this.context.state.epoch;
    if (!edit || editor.busy || editor.conflict) return;
    const name = editor.name === editor.original ? "" : editor.name.trim();
    if (name === edit.name) { closeDialog("inventory-alias-dialog"); return; }
    const parsed = inventoryAliasSchema.safeParse({ ...edit, name });
    if (!parsed.success) { setEditor("error", "Use a single-line alias up to 128 characters."); return; }
    setEditor({ busy: true, error: "" });
    try {
      const result = await this.context.request("/api/inventory-aliases", { method: "PUT", body: parsed.data });
      if (epoch !== this.context.state.epoch || this.edit !== edit) return;
      const alias = inventoryAliasSchema.safeParse(isRecord(result) ? result.alias : undefined);
      if (!alias.success || inventoryAliasKey(alias.data.target) !== inventoryAliasKey(edit.target) ||
          alias.data.revision !== edit.revision + 1 || alias.data.name !== parsed.data.name) throw new RequestFailure("protocol");
      this.receive([alias.data]);
      this.context.refresh();
      closeDialog("inventory-alias-dialog");
    } catch (error) {
      if (epoch !== this.context.state.epoch || this.edit !== edit || error instanceof RequestFailure && error.kind === "cancelled") return;
      if (error instanceof RequestFailure && error.kind === "auth") { this.context.disconnect(failureMessage(error)); return; }
      const conflict = error instanceof RequestFailure && (error.status === 409 || error.kind === "network" || error.kind === "protocol" || error.status >= 500);
      setEditor({ conflict, error: conflict ? "The latest alias could not be confirmed. Reload it before saving again." : failureMessage(error) });
    } finally { if (this.edit === edit) setEditor("busy", false); }
  }
  async reload() {
    const edit = this.edit, epoch = this.context.state.epoch;
    if (!edit || editor.busy) return;
    let activeEdit = edit;
    setEditor({ busy: true, error: "" });
    try {
      const result = await this.context.request("/api/sessions");
      if (epoch !== this.context.state.epoch || this.edit !== edit) return;
      if (!isRecord(result)) throw new RequestFailure("protocol");
      this.receive(result.aliases);
      const current = this.items.get(inventoryAliasKey(edit.target));
      this.edit = activeEdit = { target: edit.target, name: current?.name ?? "", revision: current?.revision ?? 0 };
      setEditor({ name: this.edit.name || editor.original, conflict: false });
      this.context.refresh();
    } catch (error) {
      if (epoch !== this.context.state.epoch || this.edit !== edit || error instanceof RequestFailure && error.kind === "cancelled") return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else setEditor("error", failureMessage(error));
    } finally { if (epoch === this.context.state.epoch && this.edit === activeEdit) setEditor("busy", false); }
  }
}

export function InventoryAliasDialog(props: { controller: InventoryAliases }) {
  return <Modal id="inventory-alias-dialog" class="confirmation-dialog" title={editor.kind === "project" ? "Project alias" : "Machine alias"} initialFocus="inventory-alias-name">
    <form class="annotation-form" onSubmit={event => void props.controller.save(event)}>
      <label for="inventory-alias-name">Alias</label>
      <input id="inventory-alias-name" value={editor.name} maxLength={128} autocomplete="off" disabled={editor.busy}
        onInput={event => setEditor("name", event.currentTarget.value)} />
      <Show when={editor.error}><p class="notice danger" role="alert">{editor.error}</p></Show>
      <div class="dialog-actions">
        <Show when={editor.conflict}><Button class="button secondary" disabled={editor.busy} onClick={() => void props.controller.reload()}>Reload latest</Button></Show>
        <Button class="button primary" type="submit" disabled={editor.busy || editor.conflict}>{editor.busy ? "Saving..." : "Save"}</Button>
      </div>
    </form>
  </Modal>;
}
