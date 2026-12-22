import { userWindowResponseSchema } from "../../../../src/protocol/navigation-protocol.ts";
import { sessionStatus } from "../../domain/model.ts";
import { projectFolderName } from "../../domain/project-groups.ts";
import { closeDialog } from "../../app/state.ts";
import type { GlobalSessionResult } from "../../app/contracts.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import type { Request } from "../../shared/request.ts";
import type { TimelineController } from "../timeline/controller.ts";
import { NAVIGATION_PAGE_SIZE } from "../timeline/navigation-model.ts";

function rankSessions({ sessions, selection, recentSessions }: RuntimeState) {
  const selected = selection?.id;
  const recent = new Map<string, number>();
  for (const id of [selected, ...recentSessions]) {
    if (id && !recent.has(id)) recent.set(id, recent.size);
  }
  const rows = sessions.map(session => ({
    session, rank: recent.get(session.id) ?? 10000, updated: Date.parse(session.updatedAt),
    text: undefined as string | undefined, result: undefined as GlobalSessionResult | undefined,
  })).sort((a, b) => a.rank - b.rank || b.updated - a.updated);
  return { sessions, selected, recentSessions, rows };
}

export function createGlobalSearchActions(context: {
  state: RuntimeState;
  timeline: TimelineController;
  request: Request;
}) {
  const { state, timeline, request } = context;
  const rankings = new WeakMap<RuntimeState["inventory"], ReturnType<typeof rankSessions>>();
  return {
    globalSessions(query: string) {
      const search = query.trim().toLowerCase();
      const { inventory, sessions, recentSessions, selection } = state;
      let ranking = rankings.get(inventory);
      if (!ranking || ranking.sessions !== sessions || ranking.selected !== selection?.id || ranking.recentSessions !== recentSessions) {
        ranking = rankSessions(state);
        rankings.set(inventory, ranking);
      }
      const results: GlobalSessionResult[] = [];
      for (const row of ranking.rows) {
        const { session } = row;
        if (search) {
          if (row.text === undefined) {
            const machine = inventory.machineById.get(session.machineId)?.hostname ?? session.machineId;
            const label = row.result?.status ?? sessionStatus(session).label;
            row.text = `${session.title} ${session.cwd} ${session.projectAlias ?? ""} ${machine} ${session.machineName ?? ""} ${label}`.toLowerCase();
          }
          if (!row.text.includes(search)) continue;
        }
        if (!row.result) {
          const status = sessionStatus(session);
          row.result = {
            id: session.id, title: session.title, project: session.projectAlias || projectFolderName(session.cwd), historyUpdatedAt: session.historyUpdatedAt,
            machine: session.machineName || inventory.machineById.get(session.machineId)?.hostname || session.machineId,
            status: status.label, statusTone: status.tone,
          };
        }
        results.push(row.result);
        if (results.length === 100) break;
      }
      return results;
    },
    cachedGlobalMessages(query: string) {
      const target = state.selection;
      if (target && timeline.session?.id === target.id && timeline.session.generation === target.generation &&
          timeline.historyEpoch && !timeline.sourceUnavailable) return timeline.navigation.windows.get(0, query)?.entries;
    },
    async globalMessages(query: string, signal?: AbortSignal) {
      const target = state.selection, epoch = timeline.historyEpoch;
      if (!target || timeline.session?.id !== target.id || !epoch) throw new Error("Open a readable session before searching messages.");
      const path = timeline.path(`user-window?offset=0&limit=${NAVIGATION_PAGE_SIZE}&q=${encodeURIComponent(query)}`);
      // The timeline reader can rebind after the new selection has already triggered this search.
      const current = () => !signal?.aborted && state.selection?.id === target.id &&
        state.selection.generation === target.generation && timeline.historyEpoch === epoch;
      let scanned = 0, stalled = 0;
      while (current()) {
        const response = await request(path, { signal });
        const result = current() ? userWindowResponseSchema.parse(response) : undefined;
        if (!result || result.historyEpoch !== epoch || result.entries.some(entry => entry.sessionId !== target.id)) {
          throw new Error("Conversation changed. Search again.");
        }
        if (result.complete !== false) {
          if (timeline.session?.id === target.id && timeline.session.generation === target.generation) {
            timeline.navigation.windows.accept(result, 0, query);
          }
          return result.entries;
        }
        // Native history advances in bounded chunks. An unfinished window is not an empty result.
        const progress = result.scannedThrough ?? 0;
        stalled = progress > scanned ? 0 : stalled + 1;
        scanned = progress;
        if (stalled > 20) throw new Error("Message indexing stalled. Search again.");
        if (stalled) await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, Math.min(stalled * 100, 1000));
          signal?.addEventListener("abort", finish, { once: true });
        });
      }
      return [];
    },
    openGlobalMessage(sequence: number) {
      closeDialog("global-search-dialog");
      timeline.navigation.choose(sequence);
    },
  };
}
