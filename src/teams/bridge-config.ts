import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { requirePrivate } from "../shared/config.js";
import { bridgeRouteSchema, type BridgeRoute, type BridgeEvent } from "../protocol/teams-bridge.js";

export type { BridgeRoute, BridgeEvent };

const oid = z.string().uuid().toLowerCase();
const port = z.number().int().min(1).max(65535);
const botSchema = z.object({
  appId: oid, tenant: oid, port,
  secretEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
}).strict();
const graphSchema = z.object({
  clientId: oid, tenant: oid, ownerOid: oid, port,
  notificationUrl: z.url({ protocol: /^https$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash && !url.search;
  }).optional(),
  allowSend: z.boolean().default(false),
}).strict();
export type BridgeBotConfig = z.infer<typeof botSchema>;
export type BridgeGraphConfig = z.infer<typeof graphSchema>;

export const bridgeConfigSchema = z.object({
  version: z.literal(1), bot: botSchema.optional(), graph: graphSchema.optional(),
  routes: z.array(bridgeRouteSchema).min(1).max(64),
}).strict().superRefine(({ bot, graph, routes }, ctx) => {
  function invalid(message: string) { ctx.addIssue({ code: "custom", message }); }
  if (bot && graph && bot.port === graph.port) invalid("Use distinct callback ports");
  const ids = new Set<string>(), sessions = new Set<string>(), targets = new Set<string>();
  for (const route of routes) {
    const target = JSON.stringify([route.tenant, route.chatId, route.mode]);
    if (ids.has(route.id) || sessions.has(route.sessionId) || targets.has(target)) {
      invalid("Use a unique ID, dedicated session and unambiguous chat per identity");
    }
    ids.add(route.id); sessions.add(route.sessionId); targets.add(target);
    if (route.mode === "bot" && bot?.tenant !== route.tenant) invalid("Bot tenant mismatch or missing bot");
    if (route.mode === "draft" && (!graph || graph.tenant !== route.tenant || graph.ownerOid !== route.ownerOid ||
        route.kind !== "groupChat" || route.trigger !== "mention")) invalid("Drafts require a matching Graph owner and group mentions");
    if (route.kind === "personal" && (route.senders.length !== 1 || route.senders[0] !== route.ownerOid)) {
      invalid("Only the owner may use a personal route");
    }
  }
});
export type BridgeConfig = z.infer<typeof bridgeConfigSchema>;

export async function readBridgeConfig(home: string): Promise<BridgeConfig | undefined> {
  const path = join(home, "teams-bridge.json");
  try { await requirePrivate(path, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  await requirePrivate(home, true);
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > 128 * 1024) throw new Error("Teams bridge configuration is too large");
    let data: unknown;
    try { data = JSON.parse(await file.readFile("utf8")); }
    catch { throw new Error("Invalid teams-bridge.json"); }
    const parsed = bridgeConfigSchema.safeParse(data);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new Error(`Invalid teams-bridge.json at ${issue.path.join(".") || "root"}: ${issue.message}`);
    }
    return parsed.data;
  } finally { await file.close(); }
}
