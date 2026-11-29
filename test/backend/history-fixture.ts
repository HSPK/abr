import { BridgeStore } from "../../dist/storage/store.js";
import { HistorySourceError, type HistoryRead } from "../../dist/history/history-source.js";
import { startServer, type ServerOptions } from "../../dist/server.js";

/** Synthetic test content lives only in this isolated in-memory journal, never the service database. */
export type HistoryFixtureService = Awaited<ReturnType<typeof startHistoryFixtureServer>>;
export async function startHistoryFixtureServer(options: ServerOptions) {
  const memory = new BridgeStore(":memory:");
  const historyRead: HistoryRead = async (session, query) => {
    let data;
    switch (query.operation) {
      case "history": data = memory.history(session.id, query.options); break;
      case "user-messages": data = memory.userMessages(session.id, query.options); break;
      case "search": data = memory.search(session.id, query.options); break;
      case "sync": data = memory.sync(session.id, query.options); break;
      case "event": data = memory.publicEvent(session.id, query.eventId); break;
      case "tool-details": {
        const tool = memory.toolDetails(session.id, query.toolCallId, query.agentId === undefined ? {} : { agentId: query.agentId });
        data = { tool: tool.stored?.tool ?? null, status: tool.status };
        break;
      }
    }
    if (!data) throw new HistorySourceError("Synthetic event is missing", 404);
    return { historyEpoch: "synthetic-epoch", data };
  };
  const service = await startServer({ ...options, historyRead });
  memory.onChange((change) => {
    if (change.type === "events") service.store.notifyHistoryChanged(change.sessionId);
  });
  const store = Object.assign(service.store, {
    addEvent: memory.addEvent.bind(memory), addEvents: memory.addEvents.bind(memory),
    history: memory.history.bind(memory), events: memory.events.bind(memory),
    userMessages: memory.userMessages.bind(memory), search: memory.search.bind(memory), sync: memory.sync.bind(memory),
    publicEvent: memory.publicEvent.bind(memory), toolDetails: memory.toolDetails.bind(memory),
    cacheToolDetails: memory.cacheToolDetails.bind(memory), pendingEvents: memory.pendingEvents.bind(memory),
    acknowledge: memory.acknowledge.bind(memory),
  });
  return { ...service, store, async close() { await service.close(); memory.close(); } };
}
