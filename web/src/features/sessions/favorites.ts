import { favoriteKey, favoritesSchema, type FavoriteTarget } from "../../../../src/protocol/favorites.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import type { Session } from "../../domain/model.ts";
import type { Request } from "../../shared/request.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { isRecord } from "../../shared/guards.ts";
import { setView } from "../../app/state.ts";

export function createFavorites(context: {
  state: RuntimeState; request: Request; refresh(): void; notify(message: string): void; disconnect(message: string): void;
}) {
  let revision = -1;
  const sessions = new Set<string>(), busy = new Set<string>();
  function receive(value: unknown) {
    const parsed = favoritesSchema.safeParse(value ?? { revision: 0, items: [] });
    if (!parsed.success || new Set(parsed.data.items.map(favoriteKey)).size !== parsed.data.items.length) throw new RequestFailure("protocol");
    if (parsed.data.revision < revision) return;
    revision = parsed.data.revision; sessions.clear();
    for (const target of parsed.data.items) {
      if (target.kind === "session") sessions.add(target.sessionId);
    }
  }
  async function setStarred(target: FavoriteTarget, starred: boolean) {
    if (target.kind !== "session" || sessions.has(target.sessionId) === starred) return;
    const { state } = context, epoch = state.epoch, key = favoriteKey(target);
    if (!state.authenticated || busy.has(key)) return;
    busy.add(key); setView("favoriteBusy", [...busy]);
    try {
      const result = await context.request("/api/favorites", { method: "PUT", body: { target, starred } });
      if (epoch !== state.epoch) return;
      if (!isRecord(result) || !result.favorites) throw new RequestFailure("protocol");
      receive(result.favorites); context.refresh();
    } catch (error) {
      if (epoch !== state.epoch || error instanceof RequestFailure && error.kind === "cancelled") return;
      if (error instanceof RequestFailure && error.kind === "auth") context.disconnect(failureMessage(error));
      else context.notify(`Star update could not be confirmed. ${failureMessage(error)}`);
    } finally {
      if (epoch === state.epoch) { busy.delete(key); setView("favoriteBusy", [...busy]); }
    }
  }
  return {
    receive, setStarred, toggle: async (target: FavoriteTarget) => {
      if (target.kind === "session") await setStarred(target, !sessions.has(target.sessionId));
    }, isStarred: (id: string) => sessions.has(id),
    sort<T extends Session>(items: T[]) {
      return [...items].sort((a, b) => Number(sessions.has(b.id)) - Number(sessions.has(a.id)));
    },
    reset() { revision = -1; sessions.clear(); busy.clear(); setView("favoriteBusy", []); },
  };
}
