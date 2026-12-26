import { z } from "zod";
import { bridgeEventSchema } from "../protocol/teams-bridge.js";
import { HttpError } from "../shared/service.js";
import type { BridgeEvent, BridgeGraphConfig, BridgeRoute } from "./bridge-config.js";
import { graphToken } from "./bridge-graph-auth.js";
import { graphSubscriptions, verifiedGroup, type GraphRequest } from "./bridge-graph-subscriptions.js";
import { abortable } from "./teams-replies.js";

export { loginBridgeGraph } from "./bridge-graph-auth.js";

const message = z.object({
  id: z.string(), chatId: z.string(), messageType: z.literal("message"),
  createdDateTime: z.string(), deletedDateTime: z.null().optional(), lastEditedDateTime: z.string().nullish(),
  from: z.object({
    application: z.null().optional(),
    user: z.object({ id: z.string().uuid().toLowerCase(), tenantId: z.string().toLowerCase().nullish(),
      userIdentityType: z.literal("aadUser").nullish() }),
  }),
  body: z.object({ contentType: z.enum(["text", "html"]), content: z.string().max(65536) }),
  mentions: z.array(z.object({
    mentioned: z.object({ user: z.object({ id: z.string().toLowerCase().nullish() }).nullish() }).nullish(),
  })).nullish(),
});

function plainText(html: string) {
  const entity: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html.replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi, "\n").replace(/<[^<>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (raw, key: string) => {
      if (key[0] !== "#") return entity[key.toLowerCase()] ?? raw;
      const point = Number(key.slice(1).replace(/^x/i, "0x"));
      return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
    }).trim();
}

function event(route: BridgeRoute, value: unknown, notifiedId?: string): BridgeEvent | undefined {
  const item = message.safeParse(value).data;
  if (!item || item.chatId !== route.chatId) return;
  const sender = item.from.user;
  if (sender.tenantId && sender.tenantId !== route.tenant) return;
  if (!route.senders.includes(sender.id) && sender.id !== route.ownerOid) return;
  if (notifiedId !== undefined && (item.id !== notifiedId || item.lastEditedDateTime || sender.id === route.ownerOid ||
      !item.mentions?.some(mention => mention.mentioned?.user?.id === route.ownerOid))) return;
  return bridgeEventSchema.safeParse({
    routeId: route.id, messageId: item.id, senderOid: sender.id, occurredAt: item.createdDateTime,
    text: item.body.contentType === "html" ? plainText(item.body.content) : item.body.content,
  }).data;
}

async function responseBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new HttpError(502, "Empty Microsoft Graph response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new HttpError(502, "Microsoft Graph response exceeded the size limit. Request fewer messages.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new HttpError(502, "Invalid Microsoft Graph response."); }
}

function graphClient(config: BridgeGraphConfig, home: string): GraphRequest {
  let acquiring: Promise<string> | undefined;
  return async (path, method = "GET", body, cancel) => {
    const timeout = AbortSignal.timeout(15000);
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    signal.throwIfAborted();
    acquiring ??= graphToken(config, home).catch(() => {
      throw new HttpError(503, "Microsoft Graph credentials unavailable. Verify the owner, private cache and server sign-in.");
    }).finally(() => { acquiring = undefined; });
    const token = await abortable(acquiring, signal);
    signal.throwIfAborted();
    const response = await fetch(`https://graph.microsoft.com/v1.0${path}`, {
      method, signal, redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const auth = response.status === 401 || response.status === 403;
      throw new HttpError([404, 429].includes(response.status) ? response.status : 502,
        auth ? "Microsoft Graph denied access. Check the delegated permissions, server sign-in and group membership."
          : `Microsoft Graph returned HTTP ${response.status}.`);
    }
    return response.status === 204 ? undefined : responseBody(response);
  };
}

export function createBridgeGraph(config: BridgeGraphConfig, home: string, routes: BridgeRoute[],
    enqueue: (routeId: string, messageId: string) => Promise<void>) {
  const request = graphClient(config, home);
  const stopped = new AbortController();
  const bound = routes.filter(route => route.kind === "groupChat" && route.tenant === config.tenant && route.ownerOid === config.ownerOid &&
    /^[\w:.@+=-]+$/.test(route.chatId) && !/^\.\.?$/.test(route.chatId));
  const drafts = bound.filter(route => route.mode === "draft" && route.trigger === "mention");
  if (drafts.length !== routes.filter(route => route.mode === "draft").length) {
    throw new Error("Invalid Microsoft Graph draft route.");
  }
  function target(routeId: string) {
    stopped.signal.throwIfAborted();
    const route = bound.find(route => route.id === routeId);
    if (!route) throw new HttpError(403, "No matching Microsoft Graph route.");
    return route;
  }
  const subscriptions = graphSubscriptions(config, drafts, request, enqueue);
  return {
    start: subscriptions.start,
    subscribed: subscriptions.subscribed,
    async close() {
      stopped.abort();
      await subscriptions.close();
    },
    async hydrate(routeId: string, messageId: string): Promise<BridgeEvent | undefined> {
      const route = target(routeId);
      if (route.mode !== "draft" || !/^[\w-]{1,512}$/.test(messageId)) return;
      const group = await verifiedGroup(request, route, stopped.signal);
      const value = await request(`${group}/messages/${messageId}`, "GET", undefined, stopped.signal);
      stopped.signal.throwIfAborted();
      return event(route, value, messageId);
    },
    async history(routeId: string, limit: number): Promise<BridgeEvent[]> {
      const route = target(routeId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(400, "Invalid Microsoft Graph history limit.");
      let value: unknown;
      try {
        const group = await verifiedGroup(request, route, stopped.signal);
        value = await request(`${group}/messages?$top=${limit}&$orderby=createdDateTime%20desc`, "GET", undefined, stopped.signal);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, "Could not read Microsoft Graph history. Check server connectivity and try again.");
      }
      const page = z.object({ value: z.array(z.unknown()).max(50) }).safeParse(value);
      if (!page.success) throw new HttpError(502, "Invalid Microsoft Graph history.");
      return page.data.value.slice(0, limit).map(item => event(route, item)).filter(item => item !== undefined).reverse();
    },
    async send(routeId: string, text: string, signal: AbortSignal): Promise<string> {
      const route = target(routeId);
      if (!config.allowSend || route.mode !== "draft") throw new Error("Microsoft Graph sending is disabled for this route.");
      if (!bridgeEventSchema.shape.text.safeParse(text).success) throw new Error("Invalid Microsoft Graph message.");
      const active = AbortSignal.any([signal, stopped.signal]);
      const group = await verifiedGroup(request, route, active);
      const response = await request(`${group}/messages`, "POST", { body: { contentType: "text", content: text } }, active);
      const sent = z.object({ id: bridgeEventSchema.shape.messageId, chatId: z.literal(route.chatId).optional() }).safeParse(response);
      if (!sent.success) throw new Error("Microsoft Graph delivery was not confirmed. No automatic retry.");
      return sent.data.id;
    },
  };
}
