import type { ZodType } from "zod";
import type { Session } from "../protocol.js";
import { spaceCreateSchema, spaceGrantSchema, spaceIdSchema, spaceOpsRequestSchema } from "../protocol/space-protocol.js";
import { HttpError } from "../shared/service.js";
import type { StoreAccess } from "../storage/store-protocol.js";

function parse<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Invalid Space request.");
  return parsed.data;
}

/** Owner routes only. Nonsecret handoff IDs never authorize an HTTP read or write. */
export async function spaceRoute(method: string | undefined, url: URL, store: StoreAccess, body: (limit: number) => Promise<unknown>,
  available?: (session: Session) => boolean): Promise<unknown> {
  if (url.search) throw new HttpError(400, "Space endpoints do not accept query parameters.");
  if (url.pathname === "/api/spaces") {
    if (method === "GET") return store.space.list();
    if (method === "POST") return store.space.create(parse(spaceCreateSchema, await body(4096)));
  }
  const match = /^\/api\/spaces\/([^/]+)(?:\/(operations|grants)(?:\/([^/]+))?)?$/.exec(url.pathname);
  if (match) {
    const id = parse(spaceIdSchema, match[1]);
    if (!match[2] && method === "GET") return store.space.get(id);
    if (!match[3] && method === "POST") {
      if (match[2] === "operations") return store.space.operations(id, parse(spaceOpsRequestSchema, await body(256 * 1024)));
      if (match[2] === "grants") {
        const grant = parse(spaceGrantSchema, await body(8192));
        const session = store.getSession(grant.sessionId);
        if (!session?.connected || session.adapter !== "extension" || session.generation !== grant.generation || !available?.(session)) {
          throw new HttpError(409, "Space handoff requires a connected session with native Space tools.");
        }
        return store.space.grant(id, grant);
      }
    }
    if (match[2] === "grants" && match[3] && method === "DELETE") {
      await store.space.revoke(id, parse(spaceIdSchema, match[3]));
      return { revoked: true };
    }
  }
  throw new HttpError(404, "Space endpoint not found.");
}
