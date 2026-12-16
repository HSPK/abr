import { PanelServices } from "../features/timeline/panel-services.ts";
import { createTargetedSubmit } from "./targeted-commands.ts";
import { draftKey, type RuntimeState, type PendingCommand } from "./runtime-state.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import type { Request } from "../shared/request.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import type { UIElements } from "../shared/dom.ts";
import type { CommandResult } from "../../../src/protocol.ts";
import type { RendererOptions } from "../features/timeline/renderer.tsx";

export function createApplicationPanels(context: {
  state: RuntimeState; request: Request; timeline: TimelineController; ui: UIElements; input: InputComposer;
  notify(message: string): void; disconnect(message: string): void; persist(): void;
  subscribe(ids: string[]): void; refresh(): void;
  localLink: RendererOptions["localLink"];
  dismiss: (commandId: string) => void;
  update(record: PendingCommand, status: PendingCommand["status"], result?: Partial<CommandResult>): void;
}) {
  const panels = new PanelServices({
    ...context, outbox: context.timeline.outbox, submit: async (target, text, timeline) => { await submit(target, text, timeline); },
    draftChanged: (target, text) => {
      if (context.state.selection && draftKey(context.state.selection) === draftKey(target)) {
        context.ui.message.value = text;
        context.state.inputVersion++;
        context.input.update();
      }
      context.persist();
    },
  });
  const { submit } = createTargetedSubmit({ ...context, origin: "panel", clearDraft: (target, text) => panels.clearDraft(target, text) });
  return panels;
}
