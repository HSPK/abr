import { z } from "zod";
import { agentSchema, agentSettingsQuery, agentSettingsReply, launchModelSchema, nativeAgentSchema, nativeLaunchSchema } from "./agent-settings.js";
import { FILE_SERVE_CHUNK_BYTES, FILE_UPLOAD_MAX_BYTES } from "./local-report-protocol.js";

const path = z.string().max(4096).refine(value => !value.includes("\0"));
const id = z.string().uuid();
const cursor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const size = { cols: z.number().int().min(2).max(400), rows: z.number().int().min(1).max(200) };
export const sessionLauncherKindSchema = z.enum(["tmux", "herdr"]);
export type SessionLauncherKind = z.infer<typeof sessionLauncherKindSchema>;
const managerName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
export const tmuxTargetSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("isolated") }).strict(),
  z.object({ mode: z.literal("shared"), socket: managerName, session: managerName }).strict(),
]);
export type TmuxTarget = z.infer<typeof tmuxTargetSchema>;
export const herdrSessionSchema = z.union([z.literal(""), managerName]);
const herdrLabel = z.string().trim().min(1).max(128).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));
export const launchNamesSchema = z.object({ project: herdrLabel, title: herdrLabel.optional() }).strict();
export type LaunchNames = z.infer<typeof launchNamesSchema>;
export const herdrWorkspaceIdSchema = z.string().regex(/^w[0-9A-Za-z]{1,32}$/);
export const herdrTargetSchema = z.object({
  session: herdrSessionSchema,
  sessionMode: z.enum(["existing", "new"]).optional(),
  space: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("new"), name: herdrLabel }).strict(),
    z.object({ mode: z.literal("existing"), id: herdrWorkspaceIdSchema }).strict(),
  ]),
  tab: herdrLabel,
}).strict().refine(value => value.sessionMode !== "new" || value.session !== "" && value.session !== "default",
  "Enter a new named Herdr session");
export type HerdrTarget = z.infer<typeof herdrTargetSchema>;
export const forkSourceSchema = z.object({ sessionId: z.string().min(1).max(512), generation: z.string().min(1).max(128) }).strict();
export type ForkSource = z.infer<typeof forkSourceSchema>;
export const resumeSourceSchema = z.object({ nativeSessionId: id, modifiedAt: z.string().datetime() }).strict();
export type ResumeSource = z.infer<typeof resumeSourceSchema>;
export const recentSessionSchema = resumeSourceSchema.extend({
  title: z.string().max(256), cwd: path.optional(), inUse: z.boolean(),
}).strict();
export type RecentSession = z.infer<typeof recentSessionSchema>;
export { launchModelSchema };
export const launchEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const sessionLaunchSettingsSchema = z.object({
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1), tmux: tmuxTargetSchema,
  defaultLauncher: sessionLauncherKindSchema.optional(),
  defaultModel: launchModelSchema.nullable().optional(),
  defaultReasoningEffort: launchEffortSchema.nullable().optional(),
  defaultContextTier: z.enum(["default", "long_context"]).nullable().optional(),
}).strict();
export type SessionLaunchSettings = z.infer<typeof sessionLaunchSettingsSchema>;
export const sessionLaunchSchema = z.object({
  id, cwd: path, nativeSessionId: id, launcher: sessionLauncherKindSchema, attach: z.string().min(1).max(8192),
}).strict();
export const workspaceQuerySchema = z.discriminatedUnion("operation", [
  agentSettingsQuery,
  z.object({ operation: z.literal("info") }).strict(),
  z.object({ operation: z.literal("session-capabilities") }).strict(),
  z.object({ operation: z.literal("session-recents") }).strict(),
  z.object({ operation: z.literal("session-launch-info"), nativeSessionId: id }).strict(),
  z.object({ operation: z.literal("herdr-workspaces"), session: herdrSessionSchema }).strict(),
  z.object({ operation: z.literal("herdr-sessions") }).strict(),
  z.object({ operation: z.literal("session-launch-settings"), settings: sessionLaunchSettingsSchema }).strict(),
  z.object({ operation: z.literal("session-open"), id, cwd: path.optional(), native: nativeLaunchSchema.optional(), launcher: sessionLauncherKindSchema.default("tmux"),
    tmux: tmuxTargetSchema.optional(), herdr: herdrTargetSchema.optional(), names: launchNamesSchema.optional() }).strict(),
  z.object({ operation: z.literal("session-fork"), id, source: forkSourceSchema, launcher: sessionLauncherKindSchema.default("tmux"),
    tmux: tmuxTargetSchema.optional(), herdr: herdrTargetSchema.optional(), names: launchNamesSchema.optional() }).strict(),
  z.object({ operation: z.literal("session-resume"), id, source: resumeSourceSchema, cwd: path,
    launcher: sessionLauncherKindSchema.default("tmux"), tmux: tmuxTargetSchema.optional(), herdr: herdrTargetSchema.optional() }).strict(),
  z.object({ operation: z.literal("directory"), path: path.optional(), offset: cursor.max(100000).default(0),
    revision: z.string().max(128).optional(), q: z.string().max(256).optional(), hidden: z.boolean().optional(),
    sort: z.enum(["name", "size", "modified"]).optional(), order: z.enum(["asc", "desc"]).optional(), refresh: z.boolean().optional(),
    trackRevision: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("file"), path }).strict(),
  z.object({ operation: z.literal("file-document"), path, trackRevision: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("file-stat"), path, directory: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("file-serve"), path, cwd: path, root: path.optional(),
    offset: cursor, length: cursor.max(FILE_SERVE_CHUNK_BYTES), revision: z.string().max(256).optional() }).strict(),
  z.object({ operation: z.literal("file-upload-chunk"), id, directory: path,
    relativePath: z.string().min(1).max(1024).refine(value => !value.includes("\0")),
    offset: cursor.max(FILE_UPLOAD_MAX_BYTES), size: cursor.max(FILE_UPLOAD_MAX_BYTES),
    data: z.string().max(Math.ceil(FILE_SERVE_CHUNK_BYTES / 3) * 4), final: z.boolean(),
    overwrite: z.boolean().optional() }).strict(),
  z.object({ operation: z.literal("file-upload-abort"), id }).strict(),
  z.object({ operation: z.literal("file-mkdir"), directory: path,
    name: z.string().min(1).max(1024).refine(value => !value.includes("\0")) }).strict(),
  z.object({ operation: z.literal("file-window"), path, line: cursor.min(1).max(10000000), trackRevision: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("file-capabilities") }).strict(),
  z.object({ operation: z.literal("git-status"), path }).strict(),
  z.object({ operation: z.literal("git-lines"), cwd: path, path }).strict(),
  z.object({ operation: z.literal("git-diff"), cwd: path, path }).strict(),
  z.object({ operation: z.literal("asset"), root: path, base: path, url: z.string().min(1).max(4096),
    interactive: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("search"), id, path: path.optional(), query: z.string().min(1).max(512).refine(value => !/[\0\r\n]/.test(value)),
    regex: z.boolean().optional(), caseSensitive: z.boolean().optional(), hidden: z.boolean().optional(), glob: z.string().max(256).refine(value => !value.includes("\0")).optional() }).strict(),
  z.object({ operation: z.literal("search-cancel"), id }).strict(),
  z.object({ operation: z.literal("terminal-open"), id, cwd: path.optional(), loginAgent: agentSchema.optional(), ...size }).strict(),
  z.object({ operation: z.literal("terminal-close"), id }).strict(),
]);
export const workspaceReplySchema = z.discriminatedUnion("operation", [
  agentSettingsReply,
  z.object({ operation: z.literal("session-capabilities"), available: z.boolean(), root: path.optional(), reason: z.string().max(512).optional(),
    background: z.literal(true).optional(), fork: z.literal(true).optional(), resume: z.literal(true).optional(), herdrTargets: z.literal(true).optional(),
    herdrSessionSelection: z.literal(true).optional(), launchNames: z.literal(true).optional(), settings: sessionLaunchSettingsSchema.optional(),
    launchers: z.array(z.object({ id: sessionLauncherKindSchema, available: z.boolean(), reason: z.string().max(512).optional() }).strict()).max(2).optional() }).strict(),
  z.object({ operation: z.literal("herdr-workspaces"), session: herdrSessionSchema, running: z.boolean(),
    spaces: z.array(z.object({ id: herdrWorkspaceIdSchema, name: herdrLabel }).strict()).max(256) }).strict(),
  z.object({ operation: z.literal("herdr-sessions"),
    sessions: z.array(z.object({ name: herdrSessionSchema, running: z.boolean() }).strict()).max(256) }).strict(),
  z.object({ operation: z.literal("session-launch-settings"), settings: sessionLaunchSettingsSchema }).strict(),
  sessionLaunchSchema.extend({ operation: z.literal("session-open"), agent: nativeAgentSchema.optional(),
    launcher: z.union([sessionLauncherKindSchema, z.literal("app-server")]) }),
  sessionLaunchSchema.extend({ operation: z.literal("session-fork") }),
  sessionLaunchSchema.extend({ operation: z.literal("session-resume") }),
  z.object({ operation: z.literal("session-launch-info"), nativeSessionId: id,
    launch: sessionLaunchSchema.pick({ launcher: true, attach: true }).nullable() }).strict(),
  z.object({ operation: z.literal("session-recents"), sessions: z.array(recentSessionSchema).max(100), truncated: z.boolean() }).strict(),
  z.object({ operation: z.literal("info"), root: path, shell: path, hostname: z.string().max(512),
    platform: z.string().max(64), arch: z.string().max(64), uptimeSeconds: z.number().min(0), terminalLimit: z.number().int(),
    terminals: z.array(z.object({ id, cwd: path, exited: z.boolean() }).strict()).max(8) }).strict(),
  z.object({ operation: z.literal("directory"), root: path, path, parent: path.nullable(), revision: z.string().max(128), total: cursor,
    signature: z.string().max(256).optional(),
    sort: z.enum(["name", "size", "modified"]), order: z.enum(["asc", "desc"]),
    offset: cursor, nextOffset: cursor.nullable(), entries: z.array(z.object({
      name: z.string().max(1024), path, kind: z.enum(["directory", "file", "link", "other"]),
      size: cursor.nullable(), modified: z.string().datetime().nullable(),
    }).strict()).max(200) }).strict(),
  z.object({ operation: z.literal("file"), path, content: z.string().max(65536), size: cursor, truncated: z.boolean(), binary: z.boolean() }).strict(),
  z.object({ operation: z.literal("file-document"), path, content: z.string().max(262144), size: cursor, truncated: z.boolean(), binary: z.boolean(), revision: z.string().max(256).optional() }).strict(),
  z.object({ operation: z.literal("file-stat"), path, revision: z.string().max(256) }).strict(),
  z.object({ operation: z.literal("file-serve"), path, root: path, name: z.string().min(1).max(1024), mime: z.string().max(128),
    size: cursor, offset: cursor, revision: z.string().max(256), data: z.string().max(Math.ceil(FILE_SERVE_CHUNK_BYTES / 3) * 4) }).strict(),
  z.object({ operation: z.literal("file-upload-chunk"), id, path, written: cursor, completed: z.boolean(), size: cursor }).strict(),
  z.object({ operation: z.literal("file-upload-abort"), id }).strict(),
  z.object({ operation: z.literal("file-mkdir"), path }).strict(),
  z.object({ operation: z.literal("file-window"), path, content: z.string().max(65536), size: cursor, truncated: z.boolean(), binary: z.boolean(),
    startLine: cursor.min(1), revision: z.string().max(256).optional() }).strict(),
  z.object({ operation: z.literal("file-capabilities"), search: z.boolean(), assets: z.boolean(), lineWindows: z.boolean(), fileServing: z.boolean().optional(),
    fileUploads: z.boolean().optional(), gitDiff: z.boolean().optional(), fileRevisions: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("git-status"), root: path, branch: z.string().max(512),
    entries: z.array(z.object({
      path, status: z.string().min(1).max(2), staged: z.boolean(), unstaged: z.boolean(),
      untracked: z.boolean(), conflicted: z.boolean(),
    }).strict()).max(10000) }).strict(),
  z.object({ operation: z.literal("git-lines"), path, lines: z.array(z.object({
    start: cursor.min(1), end: cursor.min(1), status: z.enum(["added", "modified", "deleted"]),
  }).strict()).max(100000) }).strict(),
  z.object({ operation: z.literal("git-diff"), path, content: z.string().max(131072), truncated: z.boolean() }).strict(),
  z.object({ operation: z.literal("asset"), path, mime: z.string().max(128), size: cursor.max(524288), data: z.string().max(700000) }).strict(),
  z.object({ operation: z.literal("search"), id, path, truncated: z.boolean(), cancelled: z.boolean(),
    notice: z.string().max(512).optional(), matches: z.array(z.object({
      path, line: cursor.min(1), column: cursor.min(1), preview: z.string().max(512), matchStart: cursor, matchEnd: cursor,
    }).strict()).max(200) }).strict(),
  z.object({ operation: z.literal("search-cancel"), id }).strict(),
  z.object({ operation: z.literal("terminal-open"), id, cwd: path }).strict(),
  z.object({ operation: z.literal("terminal-close"), id }).strict(),
]);
export const workspaceRequestSchema = z.object({
  type: z.literal("machine-workspace-request"), requestId: id, machineId: z.string().min(1).max(128), query: workspaceQuerySchema,
}).strict();
export const workspaceResultSchema = z.object({
  type: z.literal("machine-workspace-result"), requestId: id, machineId: z.string().min(1).max(128),
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ok"), data: workspaceReplySchema }).strict(),
    z.object({ status: z.literal("error"), httpStatus: z.union([z.literal(400), z.literal(403), z.literal(404), z.literal(409), z.literal(429), z.literal(502)]), error: z.string().max(1024) }).strict(),
  ]),
}).strict();
export type WorkspaceQuery = z.infer<typeof workspaceQuerySchema>;
export type WorkspaceReply = z.infer<typeof workspaceReplySchema>;
export type GitLineRange = Extract<WorkspaceReply, { operation: "git-lines" }>["lines"][number];
export type GitStatusEntry = Extract<WorkspaceReply, { operation: "git-status" }>["entries"][number];
export type WorkspaceResult = z.infer<typeof workspaceResultSchema>;
export type WorkspaceCall = (machineId: string, query: WorkspaceQuery) => Promise<WorkspaceReply>;
