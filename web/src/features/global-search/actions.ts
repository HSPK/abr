import { userWindowResponseSchema } from "../../../../src/protocol/navigation-protocol.ts";
import { sessionStatus } from "../../domain/model.ts";
import { closeDialog } from "../../app/state.ts";
import type { RuntimeState, NamedSession } from "../../app/runtime-state.ts";
import type { UIElements } from "../../shared/dom.ts";
import type { Request } from "../../shared/request.ts";
import type { TimelineController } from "../timeline/controller.ts";

export function createGlobalSearchActions(context: {
  state: RuntimeState;
  timeline: TimelineController;
  request: Request;
  ui: UIElements;
  currentSession(): NamedSession | undefined;
}) {
  const { state, timeline, request, ui, currentSession } = context;
  return {
    globalSessions(query: string) {
      const search = query.trim().toLowerCase();
      const order = [state.selection?.id, ...state.recentSessions].filter((id): id is string => Boolean(id));
      const recent = new Map([...new Set(order)].map((id, index) => [id, index]));
      return state.sessions.filter(session => {
        if (!search) return true;
        const machine = state.inventory.machineById.get(session.machineId)?.hostname ?? session.machineId;
        return `${session.title} ${session.cwd} ${session.projectAlias ?? ""} ${machine} ${session.machineName ?? ""} ${sessionStatus(session).label}`.toLowerCase().includes(search);
      }).sort((a, b) => (recent.get(a.id) ?? 10000) - (recent.get(b.id) ?? 10000) ||
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 100).map(session => {
        const status = sessionStatus(session);
        return {
          id: session.id, title: session.title, project: session.projectAlias || session.cwd.split(/[\\/]/).filter(Boolean).at(-1) || session.cwd,
          machine: session.machineName || state.inventory.machineById.get(session.machineId)?.hostname || session.machineId,
          status: status.label, statusTone: status.tone,
        };
      });
    },
    async globalMessages(query: string, signal?: AbortSignal) {
      if (!timeline.session || !timeline.historyEpoch) throw new Error("Open a readable session before searching messages.");
      const suffix = `user-window?offset=0&limit=48&q=${encodeURIComponent(query)}`;
      return userWindowResponseSchema.parse(await request(timeline.path(suffix), { signal })).entries;
    },
    globalCommands(query: string) {
      const search = query.trim().toLowerCase();
      return (currentSession()?.capabilities.input?.slashCommands ?? []).filter(command =>
        !search || `${command.name} ${command.description} ${command.usage}`.toLowerCase().includes(search))
        .map(command => ({ ...command, usage: command.usage ?? `/${command.name}` }));
    },
    openGlobalMessage(sequence: number) {
      closeDialog("global-search-dialog");
      timeline.navigation.choose(sequence);
    },
    useGlobalCommand(usage: string) {
      closeDialog("global-search-dialog");
      ui.message.value = usage;
      ui.message.dispatchEvent(new Event("input", { bubbles: true }));
      ui.message.setSelectionRange(usage.length, usage.length);
      setTimeout(() => {
        ui.message.focus({ preventScroll: true });
        ui.message.setSelectionRange(usage.length, usage.length);
      }, 50);
    },
  };
}
