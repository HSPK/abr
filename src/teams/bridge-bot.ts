import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { createServer } from "node:http";
import type { App } from "@microsoft/teams.apps";
import { z } from "zod";
import { bridgeEventSchema, bridgeRouteSchema } from "../protocol/teams-bridge.js";
import type { BridgeBotConfig, BridgeEvent, BridgeRoute } from "./bridge-config.js";

// The SDK authenticates the callback, but passes the wire JSON through without validation.
const activitySchema = z.object({
  channelId: z.literal("msteams"),
  type: z.enum(["message", "installationUpdate", "conversationUpdate"]),
  id: z.string().optional(),
  timestamp: z.string().optional(),
  action: z.string().optional(),
  serviceUrl: z.string().optional(),
  conversation: z.object({
    id: z.string(), conversationType: z.enum(["personal", "groupChat"]),
    tenantId: z.string().toLowerCase().optional(), isGroup: z.boolean().optional(),
  }),
  channelData: z.object({
    tenant: z.object({ id: z.string().toLowerCase() }).optional(),
    onBehalfOf: z.array(z.unknown()).optional(),
  }).optional(),
  recipient: z.object({ id: z.string(), isTargeted: z.boolean().optional() }),
  membersRemoved: z.array(z.object({ id: z.string() })).optional(),
  from: z.object({
    id: z.string().min(1), aadObjectId: z.string().toLowerCase().optional(), role: z.string().optional(),
    type: z.string().optional(), tenantId: z.string().toLowerCase().optional(), agenticAppId: z.string().optional(),
  }).optional(),
  text: z.string().optional(),
  entities: z.array(z.object({
    type: z.string(), text: z.string().nullish(), mentioned: z.object({ id: z.string() }).optional(),
  })).optional(),
});

// Do not log SDK request bodies, authorization headers, or upstream errors.
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, log() {}, child() { return this; } };

function trustedServiceUrl(value: unknown): value is string {
  return typeof value === "string" && /^https:\/\/smba\.trafficmanager\.net\/[a-z0-9-]+\/?$/i.test(value);
}

export function createBridgeBot(config: BridgeBotConfig, routes: BridgeRoute[],
  ingest: (event: BridgeEvent, serviceUrl: string) => Promise<void>, removed: (routeId: string) => void) {
  const targets = routes.filter(route => route.mode === "bot" && route.tenant === config.tenant);
  const observed = new Map<string, { chatId: string; serviceUrl: string; lifetime: AbortController }>();
  const discovered = new Map<string, string>();
  const inactive = new Set<string>();
  const sending = new AsyncLocalStorage<AbortSignal>();
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 });
  let app: App | undefined;
  let closed = false;

  async function receive(body: unknown) {
    const parsed = activitySchema.safeParse(body);
    if (closed || !parsed.success) return;
    const activity = parsed.data;
    const { conversation, channelData, recipient, from, entities, serviceUrl } = activity;
    const tenant = channelData?.tenant?.id ?? conversation.tenantId;
    if (tenant !== config.tenant || (conversation.tenantId && conversation.tenantId !== tenant) ||
        ![config.appId, `28:${config.appId}`].includes(recipient.id.toLowerCase())) return;
    const route = targets.find(item => item.kind === conversation.conversationType &&
      (item.chatId === conversation.id || item.kind === "personal" && item.chatId === "discover" && item.ownerOid === from?.aadObjectId));
    if (!route || inactive.has(route.id) ||
        (conversation.isGroup !== undefined && conversation.isGroup !== (route.kind === "groupChat"))) return;
    if ((activity.type === "installationUpdate" && ["remove", "remove-upgrade"].includes(activity.action ?? "")) ||
        (activity.type === "conversationUpdate" && activity.membersRemoved?.some(member => member.id === recipient.id))) {
      observed.get(route.id)?.lifetime.abort();
      observed.delete(route.id);
      discovered.delete(route.id);
      inactive.add(route.id);
      removed(route.id);
      return;
    }
    if (activity.type !== "message" || !activity.text || !from?.aadObjectId || !route.senders.includes(from.aadObjectId) ||
        (from.tenantId && from.tenantId !== tenant) || (from.role && from.role !== "user") ||
        (from.type && from.type !== "person") || from.agenticAppId || from.id.startsWith("28:") ||
        from.id === recipient.id || from.aadObjectId === config.appId || channelData?.onBehalfOf?.length ||
        recipient.isTargeted || entities?.some(entity => entity.type === "targetedMessageInfo") ||
        !trustedServiceUrl(serviceUrl)) return;
    const mentions = entities?.filter(entity => entity.type === "mention" && entity.mentioned?.id === recipient.id) ?? [];
    if (route.kind === "groupChat" && route.trigger === "mention" && !mentions.length) return;
    let text = activity.text;
    for (const mention of mentions) if (mention.text) text = text.replace(mention.text, "");
    const event = bridgeEventSchema.safeParse({ routeId: route.id, messageId: activity.id, senderOid: from.aadObjectId,
      text: text.trim(), occurredAt: activity.timestamp });
    if (!event.success) return;
    // Resolve only the owner's signed personal conversation. Discovery never dispatches.
    if (route.kind === "personal" && route.chatId === "discover") {
      if (bridgeRouteSchema.shape.chatId.safeParse(conversation.id).success) discovered.set(route.id, conversation.id);
      return;
    }
    const lifetime = observed.get(route.id)?.lifetime ?? new AbortController();
    observed.set(route.id, { chatId: route.chatId, serviceUrl, lifetime });
    await ingest(event.data, serviceUrl);
  }

  return {
    ready: (id: string) => observed.has(id),
    discoveredChatId: (id: string) => discovered.get(id),
    restore(routeId: string, serviceUrl: string) {
      const route = targets.find(item => item.id === routeId);
      if (!route || route.chatId === "discover" || closed || inactive.has(routeId) || observed.has(routeId) ||
          !trustedServiceUrl(serviceUrl)) return;
      observed.set(routeId, { chatId: route.chatId, serviceUrl, lifetime: new AbortController() });
    },
    async start() {
      const clientSecret = process.env[config.secretEnv];
      if (!clientSecret?.trim()) throw new Error(`Set ${config.secretEnv} for the Teams bot`);
      const { App, ExpressAdapter } = await import("@microsoft/teams.apps");
      const adapter = new ExpressAdapter(server, { logger });
      app = new App({
        clientId: config.appId, tenantId: config.tenant, clientSecret, logger,
        httpServerAdapter: adapter, dangerouslyAllowUnauthenticatedRequests: false,
        // App.send has no signal option. Bind cancellation to this send, not the shared client.
        client: { logger, timeout: 15_000, interceptors: [{ request({ config }) {
          const signal = sending.getStore();
          if (signal) config.signal = signal;
          config.maxRedirects = 0;
          return config;
        } }] },
      });
      app.use(({ activity }) => receive(activity));
      await app.initialize();
      // The SDK's default start listens on all interfaces and absorbs bind errors.
      if (closed) throw new Error("Teams bot closed");
      server.listen(config.port, "127.0.0.1");
      await once(server, "listening");
    },
    async close() {
      closed = true;
      for (const ref of observed.values()) ref.lifetime.abort();
      observed.clear();
      server.closeAllConnections();
      await app?.stop();
    },
    async send(routeId: string, text: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const ref = observed.get(routeId);
      if (!app || !ref) throw new Error("No trusted Teams bot conversation");
      const active = AbortSignal.any([signal, ref.lifetime.signal]);
      try {
        const sent = await sending.run(active, () => app!.send(ref.chatId, { type: "message", text, textFormat: "plain" },
          { serviceUrl: ref.serviceUrl }));
        if (typeof sent?.id === "string" && sent.id.trim()) return;
      } catch {
        active.throwIfAborted();
      }
      throw new Error("Teams bot delivery failed");
    },
  };
}
