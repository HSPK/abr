import { z } from "zod";
import type { ConnectionDelivery } from "./connection-delivery.js";

export const TEAMS_BRIDGE_URL = "https://omrharness-teams-bridge.azurewebsites.net";
export const TEAMS_BOT_PACKAGE = `${TEAMS_BRIDGE_URL}/bot.zip`;
const accountId = z.string().regex(/^[a-f0-9]{64}$/);
export const teamsStatusSchema = z.object({
  status: z.enum(["disconnected", "connecting", "connected", "error"]),
  revision: z.string().uuid(),
  sequence: z.number().int().nonnegative(),
  operationId: z.string().uuid().optional(),
  serverHost: z.string().max(256),
  sessionId: z.string().max(512).optional(),
  generation: z.string().max(128).optional(),
  title: z.string().max(256).optional(),
  error: z.string().max(512).optional(),
  busy: z.boolean(),
  lastReceivedAt: z.string().optional(),
  accountId: accountId.optional(),
});
export type TeamsStatus = z.infer<typeof teamsStatusSchema>;
export const teamsAccountsSchema = z.object({
  status: z.enum(["user", "no_user", "signed_out", "unavailable"]),
  accounts: z.array(z.object({
    name: z.string().min(1).max(256),
    type: z.enum(["user", "service", "unknown"]),
    current: z.boolean(),
    id: accountId.optional(),
    tenant: z.string().uuid().optional(),
  }).strict()).max(32),
  error: z.string().max(256).optional(),
}).strict();
export type TeamsAccounts = z.infer<typeof teamsAccountsSchema>;
const control = {
  id: z.string().uuid(),
  expectedRevision: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
};
export const teamsControlSchema = z.discriminatedUnion("action", [
  z.object({ ...control, action: z.literal("connect"), generation: z.string().min(1).max(128), accountId: accountId.optional() }).strict(),
  z.object({ ...control, action: z.literal("disconnect") }).strict(),
]);
export type TeamsControl = z.infer<typeof teamsControlSchema>;
export const teamsSendSchema = z.object({
  ...control, generation: z.string().min(1).max(128),
  text: z.string().min(1).max(8192).refine(value => value.trim().length > 0, "Message must not be empty"),
}).strict();
export type TeamsSend = z.infer<typeof teamsSendSchema>;
export const teamsHealthSchema = z.object({
  status: z.enum(["reachable", "unavailable"]),
  error: z.string().max(512).optional(),
  accountMatches: z.boolean().optional(),
}).strict();
export type TeamsHealth = z.infer<typeof teamsHealthSchema>;
export const teamsCheckSchema = z.object({
  connector: z.literal("teams"),
  connection: teamsStatusSchema,
  accounts: teamsAccountsSchema,
  service: teamsHealthSchema,
}).strict();
export type TeamsCheck = z.infer<typeof teamsCheckSchema>;
export interface TeamsService {
  status(): TeamsStatus;
  control(query: TeamsControl): TeamsStatus;
  health(): Promise<TeamsHealth>;
  send(query: TeamsSend): Promise<ConnectionDelivery>;
}
