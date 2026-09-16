import { BridgeStore } from "../store.js";
import { HistorySourceError, type HistoryRead } from "../history-source.js";
import { startServer, type ServiceOptions, type RunningService } from "../server.js";

/** Synthetic test content lives only in this isolated in-memory journal, never the service database. */
export async function startHistoryFixtureServer(options: ServiceOptions): Promise<RunningService> {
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
  const historyMethods = new Set([
    "addEvent", "addEvents", "history", "events", "userMessages", "search", "sync",
    "publicEvent", "toolDetails", "cacheToolDetails", "pendingEvents", "acknowledge",
  ]);
  const store = new Proxy(service.store, {
    get(target, key) {
      const owner = typeof key === "string" && historyMethods.has(key) ? memory : target;
      const value: unknown = Reflect.get(owner, key);
      return typeof value === "function" ? value.bind(owner) : value;
    },
  });
  return { ...service, store, async close() { await service.close(); memory.close(); } };
}
