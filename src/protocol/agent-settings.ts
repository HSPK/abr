import { z } from "zod";

export const agentSchema = z.enum(["copilot", "codex", "claude"]);
export type Agent = z.infer<typeof agentSchema>;
export const copilotApiProvider = "erga-api";
export const launchModelSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/);

export const agentEndpoint = z.string().trim().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return /^https?:\/\/[^/?#]/i.test(value) && !/[\s\\?#]/.test(value) && !url.username && !url.password &&
      (url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  } catch { return false; }
});

const fields = {
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  model: z.string().trim().max(256).regex(/^(?:[a-z0-9][a-z0-9._:/+-]*(?:\[1m\])?)?$/i),
  access: z.enum(["account", "api"]),
  baseUrl: z.union([z.literal(""), agentEndpoint]),
  protocol: z.enum(["responses", "completions", "anthropic", "bearer"]),
};
const credentials = {
  apiKey: z.string().trim().min(1).max(8192).regex(/^[^\s\x00-\x1f\x7f]+$/).optional(),
  clearKey: z.boolean().optional(),
};
export const nativeAgentSchema = z.enum(["codex", "claude"]);
export const nativeLaunchSchema = z.object({ agent: nativeAgentSchema, revision: fields.revision }).strict();
export type NativeLaunch = z.infer<typeof nativeLaunchSchema>;
const apiTest = z.object({
  revision: fields.revision, protocol: fields.protocol, baseUrl: agentEndpoint, ...credentials,
}).strict();
export type ApiTest = z.infer<typeof apiTest>;
export const apiModel = fields.model.min(1);
export const agentSettingsQuery = z.object({
  operation: z.literal("agent-settings"), agent: agentSchema,
  change: z.object({ ...fields, ...credentials }).strict().optional(),
  test: apiTest.optional(), checkLaunch: z.literal(true).optional(),
}).strict().refine(({ agent, change, test, checkLaunch }) => {
  if (test || checkLaunch) {
    if (agent === "copilot" || change || test && checkLaunch) return false;
    if (!test) return true;
    return !(test.clearKey && test.apiKey) && (agent === "codex" ? test.protocol === "responses"
      : test.protocol === "anthropic" || test.protocol === "bearer");
  }
  if (!change) return true;
  if (agent === "copilot" && change.model) {
    const id = change.access === "api" ? `${copilotApiProvider}/${change.model}` : change.model;
    if (!launchModelSchema.safeParse(id).success || change.model.startsWith(`${copilotApiProvider}/`)) return false;
  }
  if (change.access === "account") return !change.baseUrl && !change.apiKey && !change.clearKey;
  if (!change.baseUrl || !change.model || change.clearKey && change.apiKey) return false;
  if (agent === "codex") return change.protocol === "responses";
  if (agent === "claude") return change.protocol === "anthropic" || change.protocol === "bearer";
  return change.protocol !== "bearer" && change.model !== "auto";
});
export const agentAccountSchema = z.object({
  login: z.string().trim().min(1).max(320).regex(/^[^\s\x00-\x1f\x7f]+$/),
  host: z.string().max(256).regex(/^[a-z0-9.-]+(:\d+)?$/i).optional(),
  active: z.boolean(),
}).strict();
export type AgentAccount = z.infer<typeof agentAccountSchema>;
export const agentSettingsReply = z.object({
  operation: z.literal("agent-settings"), agent: agentSchema, ...fields,
  hasKey: z.boolean(), signedIn: z.boolean().optional(),
  accounts: z.array(agentAccountSchema).optional(),
  apiAuth: z.boolean().optional(),
  models: z.array(apiModel).max(512).optional(),
  launchReady: z.boolean().optional(),
}).strict();
export type AgentSettings = z.infer<typeof agentSettingsReply>;
export type AgentChange = NonNullable<z.infer<typeof agentSettingsQuery>["change"]>;
