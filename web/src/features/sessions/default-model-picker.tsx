import { createEffect, createMemo, createSignal, on } from "solid-js";
import { launchEffortSchema, launchModelSchema, type SessionLaunchSettings } from "../../../../src/protocol/machine-workspace-protocol.ts";
import type { ModelOption } from "../../app/state.ts";
import { Icon } from "../../components/index.ts";
import { PickerPopover } from "../../components/select-control.tsx";
import { ModelChoices } from "../composer/details.tsx";

export function DefaultModelPicker(props: {
  machineId: string; models: ModelOption[]; loading?: boolean; disabled: boolean;
  model: string | null | undefined; effort?: string | null; tier?: "default" | "long_context" | null;
  launch?: boolean; unavailable?: string;
  apply(id: string | null, effort: SessionLaunchSettings["defaultReasoningEffort"], tier: SessionLaunchSettings["defaultContextTier"]): void;
}) {
  const [open, setOpen] = createSignal(false);
  const modelId = () => props.model || "__default";
  const rows = createMemo(() => {
    const options = new Map<string, ModelOption>([
      ["__default", { id: "__default", name: "Copilot default" }],
      ["auto", { id: "auto", name: "Auto" }],
    ]);
    for (const row of props.models) {
      if (row.id === "auto" || !launchModelSchema.safeParse(row.id).success) continue;
      options.set(row.id, props.effort !== undefined && props.tier !== undefined ? {
        ...row, supportedReasoningEfforts: row.supportedReasoningEfforts?.filter(level => launchEffortSchema.safeParse(level).success),
      } : { id: row.id, name: row.name });
    }
    const id = modelId();
    if (!options.has(id)) options.set(id, {
      id, name: id, supportedReasoningEfforts: props.effort ? [props.effort] : undefined,
      contextTiers: props.tier ? [{ id: props.tier }] : undefined,
    });
    return [...options.values()];
  });
  const catalog = {
    get binding() { return props.machineId; },
    get rows() { return rows(); },
    get loading() { return !!props.loading; },
    get loaded() { return !props.loading; },
    supported: true, online: true, error: "", truncated: false,
  };
  createEffect(on(() => props.machineId, () => setOpen(false)));
  return <PickerPopover id={props.launch ? "settings-launch-model" : "agent-model-picker"}
    label={props.launch ? "Default model" : "Choose default model"}
    class={props.launch ? "select-control-trigger" : "button icon-button"}
    contentLabel="Default model selection" contentClass="composer-popover model-popover" arrowClass="composer-popover-arrow"
    open={open()} onOpenChange={setOpen} placement="bottom-end" disabled={props.disabled}
    trigger={<>{props.launch && <span>{props.unavailable ?? rows().find(row => row.id === modelId())?.name}</span>}<Icon name="chevron" /></>}>
    {close => <div class="model-picker"><ModelChoices catalog={catalog} active enabled={!props.disabled}
      saved={{ id: modelId(), effort: props.effort, tier: props.tier ?? undefined }}
      apply={(id, effort, tier) => {
        close();
        props.apply(id === "__default" ? null : id, launchEffortSchema.safeParse(effort).data ?? null, tier ?? null);
      }} /></div>}
  </PickerPopover>;
}
