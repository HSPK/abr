import { createServer } from "node:http";
import { copyFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import solid from "vite-plugin-solid";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { generateRequestDetails } from "web-push";
import { startServer } from "../../dist/server.js";
import { BridgeStore } from "../../dist/storage/store.js";
import { HistorySourceError } from "../../dist/history/history-source.js";
import { UserNavigationCollector } from "../../dist/history/user-navigation.js";
import { messageText } from "../../extensions/copilot/message-content.mjs";
import { MachineWorkspace } from "../../dist/workspace/machine-workspace.js";
import { BrowserPreviewChannels } from "../../dist/workspace/browser-preview.js";
import { HttpError } from "../../dist/shared/service.js";
import { TeamsError } from "../../dist/teams/teams-client.js";
import { NativeImageBytes } from "../../dist/history/native-image-bytes.js";
import { sessions, TEST_TOKEN, TEST_LOGIN_TOKEN, MACHINE, OTHER_MACHINE, MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME, PAYMENTS, DOCS, SAVED_SESSION, CONTROL_URL } from "./fixtures.mjs";

const fixtureOrigin = `http://127.0.0.1:${process.env.ERGA_BROWSER_PORT ?? process.env.ABR_BROWSER_PORT ?? 18789}`;

const harnessBuild = await build({
  configFile: false, plugins: [solid()], logLevel: "error",
  build: {
    write: false, minify: false,
    lib: { entry: fileURLToPath(new URL("./harness.js", import.meta.url)), formats: ["es"] },
    rolldownOptions: { output: { codeSplitting: false } },
  },
});
const harness = (Array.isArray(harnessBuild) ? harnessBuild.flatMap(result => result.output) : harnessBuild.output)
  .find(item => item.type === "chunk");
if (!harness) throw new Error("Browser harness did not produce JavaScript");
const home = await mkdtemp(join(tmpdir(), "abr-browser-"));
const loginTokenFile = join(home, "browser-login-token");
await writeFile(loginTokenFile, `${TEST_LOGIN_TOKEN}\n`, { mode: 0o600 });
let journal = new BridgeStore(":memory:");
let historyEpoch = randomUUID();
let teamsError = "";
const teamsErrors = new Map();
let teamsInbox = [];
let teamsAccounts = [{ name: "fixture-user@example.com", type: "user", current: true }];
const teamsSends = [];
const teamsTransport = account => ({
  health: async () => { if (teamsErrors.get(account?.id) || teamsError) throw new TeamsError(teamsErrors.get(account?.id) || teamsError); },
  identity: async () => {
    if (teamsErrors.get(account?.id) || teamsError) throw new TeamsError(teamsErrors.get(account?.id) || teamsError);
    const id = account?.id;
    return { oid: id ? `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}` : MACHINE,
      tenant: account?.tenant ?? OTHER_MACHINE };
  },
  register: async () => {},
  poll: async (_agent, since, ack, wait, signal) => {
    teamsInbox = teamsInbox.filter(message => message.accountId !== account?.id || !ack.includes(message.cursor));
    const messages = teamsInbox.filter(message => message.accountId === account?.id && message.cursor > since);
    if (!messages.length && wait) await delay(50, undefined, { signal });
    signal.throwIfAborted();
    return messages;
  },
  send: async (_agent, text, activityId, signal) => {
    signal.throwIfAborted(); teamsSends.push({ text, activityId, accountId: account?.id });
  },
});
const unavailableHistory = new Map();
const pendingInteractions = new Map();
const inspectionSnapshots = new Map();
const inspectionReads = [];
function fixtureAccounts(session) {
  const saved = inspectionSnapshots.get(`${session.id}:accounts`);
  if (saved) return saved;
  const rows = [
    { accountId: "personal:1", login: "fixture-user", host: "github.example", kind: "gitHubEnterpriseCloud", supportsInference: true },
    { accountId: "work:2", login: "work-user", host: "github.com", label: "Work", kind: "gitHub", supportsInference: true },
    { accountId: "unavailable:3", login: "restricted-user", host: "github.com", kind: "gitHub", supportsInference: false,
      switchable: false, statusMessage: "Inference is unavailable for this account." },
  ].map(row => ({ ...row, active: row.login === session.user?.login }));
  return { kind: "accounts", truncated: false, rows, total: rows.length };
}
const imagePayloads = new Map();
const machineWorkspaces = new Map();
const launchSettings = new Map();
const agentSettings = new Map();
const launchRecords = new Map();
function rememberLaunch(machineId, reply) {
  launchRecords.set(`${machineId}:${reply.nativeSessionId}`, { launcher: reply.launcher, attach: reply.attach });
  return reply;
}
for (const id of [MACHINE, OTHER_MACHINE]) {
  const root = join(home, `workspace-${id}`);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "README.txt"), "Machine workspace fixture\n<script>not executable</script>\n");
  await writeFile(join(root, "small.txt"), "small");
  await writeFile(join(root, "z-large.txt"), "large\n".repeat(1000));
  await writeFile(join(root, "src", "note.txt"), "Nested file preview");
  await mkdir(join(root, "src", "nested", "deeper"), { recursive: true });
  await writeFile(join(root, "src", "nested", "deeper", "leaf.txt"), "Deep file preview");
  await writeFile(join(root, "src", "search.ts"), Array.from({ length: 1600 }, (_, index) =>
    index === 0 ? "export const visibleMessage = 'syntax-highlight';" :
      index === 1233 ? "export const message = 'rg-target-needle';" : `// source line ${index + 1}`).join("\n"));
  await mkdir(join(root, "assets"), { recursive: true });
  await copyFile(new URL("./fixtures/preview.webm", import.meta.url), join(root, "assets", "preview.webm"));
  await writeFile(join(root, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#185aa0"/></svg>');
  await writeFile(join(root, "assets", "colors.css"), "#report-title{color:rgb(24,90,160)}");
  await writeFile(join(root, "assets", "report.css"), '@import "colors.css";body{font-family:system-ui;margin:16px}#report-title{font-size:24px}');
  await writeFile(join(root, "README.md"), "# Preview guide\n\n**Markdown works**\n\n![Local logo](assets/logo.svg)\n");
  await writeFile(join(root, "report.html"), '<!doctype html><html><head><link rel="stylesheet" href="assets/report.css"></head><body><h1 id="report-title">Static report</h1><p>HTML preview works</p><img id="local-logo" src="assets/logo.svg" alt="Local logo"><script>window.previewScriptRan=true</script><img src="https://example.invalid/blocked.png" alt="Remote image"></body></html>');
  await writeFile(join(root, ".hidden"), "Hidden fixture file");
  const external = join(home, `external-${id}`);
  await mkdir(external);
  await writeFile(join(external, "outside.txt"), "A readable folder outside the configured default.\nexternal-folder-search-marker\n");
  const reports = join(root, "reports");
  await mkdir(reports);
  await writeFile(join(reports, "interactive.html"), `<!doctype html><html><head><title>Fixture local report</title>
<link rel="stylesheet" href="./report.css"><link rel="stylesheet" href="./print.css" media="print"></head><body>
<h1>Interactive local report</h1><p id="inline">Waiting</p><p id="external-script">Waiting</p><p id="data">Waiting</p>
<button id="increment" onclick="document.getElementById('count').textContent=String(++window.count)">Increment</button><span id="count">0</span>
<p id="isolation"></p><div id="chart">Local chart</div><img id="local-image" src="./pixel.svg">
<script>window.count=0;document.getElementById('inline').textContent='Inline JavaScript ready';
document.getElementById('isolation').textContent=window.opener===null?'Separate origin':'Unexpected opener';
</script><script src="./report.js"></script></body></html>`);
  await writeFile(join(reports, "report.js"), `document.getElementById('external-script').textContent='Local JavaScript ready';
fetch('./data.json').then(response=>response.json()).then(data=>document.getElementById('data').textContent=data.label);`);
  await writeFile(join(reports, "report.css"), "#chart { color: rgb(12, 34, 56); }");
  await writeFile(join(reports, "print.css"), "#chart { display: none; }");
  await writeFile(join(reports, "pixel.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="green"/></svg>');
  await writeFile(join(reports, "data.json"), JSON.stringify({ label: "Local report data" }));
  await writeFile(join(reports, "module.mjs"), "export const message='Module ready';");
  await writeFile(join(reports, "large.html"), '<!doctype html><h1>Large report</h1><p id="module-result"></p><p id="root-data"></p>' +
    "<script type='module'>import {message} from './module.mjs';document.getElementById('module-result').textContent=message;" +
    "fetch('/data.json').then(r=>r.json()).then(data=>document.getElementById('root-data').textContent=data.label);</script>" +
    "<!--" + "large report ".repeat(200000) + "--><p id='large-tail'>End of large original file</p>");
}
const pushes = [];
const serviceOptions = { host: "127.0.0.1", port: Number(new URL(fixtureOrigin).port), token: TEST_TOKEN, loginTokenFile, home, teamsTransport, teamsIntervalMs: 20,
  pushSender: async (subscription, payload, options) => {
    generateRequestDetails(subscription, payload, options);
    pushes.push(JSON.parse(payload));
  },
  teamsAccountRead: async () => teamsAccounts.map((account, index) => ({
    tenant: OTHER_MACHINE, subscription: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, ...account,
  })), historyRead: async (session, query) => {
  if (unavailableHistory.has(session.id) || !sockets.has(session.machineId)) {
    throw new HistorySourceError(unavailableHistory.get(session.id) ?? "Copilot native history is unavailable in this fixture.", 409);
  }
  if (query.historyEpoch && query.historyEpoch !== historyEpoch) {
    throw new HistorySourceError("Copilot history changed.", 409, "history_changed");
  }
  let data;
  if (query.operation === "user-overview" || query.operation === "user-window") {
    const collector = new UserNavigationCollector(query.operation === "user-window" ? query.options : undefined);
    let after = 0, page;
    do {
      page = journal.history(session.id, { after, limit: 1000, view: "user", visible: true, compact: true });
      for (const entry of page.events) collector.add(entry, messageText(entry.event.data));
      after = page.cursor;
    } while (page.hasMore);
    data = query.operation === "user-overview" ? collector.overview(page.highWatermark) : collector.window(page.highWatermark);
  } else if (query.operation === "history") data = journal.history(session.id, query.options);
  else if (query.operation === "user-messages") data = journal.userMessages(session.id, query.options);
  else if (query.operation === "sync") data = journal.sync(session.id, query.options);
  else if (query.operation === "search") data = journal.search(session.id, query.options);
  else if (query.operation === "event") {
    data = journal.publicEvent(session.id, query.eventId);
    if (!data) throw new HistorySourceError("Native event is not available in this fixture.", 404);
  } else if (query.operation === "image") {
    const image = imagePayloads.get(query.eventId)?.[query.index];
    if (!image?.data) throw new HistorySourceError("Image is unavailable", 404);
    const bytes = new NativeImageBytes(query.offset ?? 0);
    bytes.consume(image.data, true);
    data = bytes.finish(image.mimeType);
  } else if (query.operation === "tool-details") {
    const result = journal.toolDetails(session.id, query.toolCallId, { ...(query.agentId ? { agentId: query.agentId } : {}) });
    data = { status: result.status, tool: result.stored?.tool ?? null };
  } else throw new Error("Unknown synthetic history operation");
  return { historyEpoch, data };
}, interactionRead: async session => ({ requests: pendingInteractions.get(session.id) ?? [], incomplete: false }),
  inspectionRead: async (session, kind) => {
    if (kind.shell) {
      inspectionReads.push({ sessionId: session.id, kind: kind.kind, shell: kind.shell });
      return { kind: "tasks", total: 0, truncated: false, rows: [], detail: {
        ...kind.shell, command: { text: "npm run build", redacted: false, truncated: false },
        output: { text: "Basic checks passed\n" + "x".repeat(160), redacted: false, truncated: false }, outputSource: "recent",
      } };
    }
    inspectionReads.push({ sessionId: session.id, kind });
    const saved = inspectionSnapshots.get(`${session.id}:${kind}`);
    if (saved) return saved;
    const common = { kind, truncated: false };
    if (kind === "accounts") return fixtureAccounts(session);
    if (kind === "models") {
      const rows = session.models ?? [{ id: "gpt-fixture", name: "Fixture model" }];
      return { ...common, rows, total: rows.length };
    }
    if (kind === "todos") return { ...common, total: 2, rows: [
      { id: "review", title: `Review ${session.nativeSessionId}`, description: "Compare the recorded source data.", status: "in_progress" },
      { id: "baseline", title: "Keep baseline behavior", status: "done" },
    ] };
    if (kind === "schedules") return { ...common, total: 1, rows: [
      { id: 3, prompt: "Check the fixture status.", recurring: true, intervalMs: 60000, nextRunAt: new Date(Date.now() + 60000).toISOString() },
    ] };
    if (kind === "tasks") return { ...common, total: 2, rows: [
      { id: "agent-1", type: "agent", displayName: `Reviewer ${session.nativeSessionId}`, description: "Review recorded metadata.", status: "running",
        agentType: "explore", resolvedModel: "gpt-fixture", startedAt: "2026-11-08T01:00:00Z" },
      { id: "shell-1", type: "shell", description: "Build frontend", status: "running", startedAt: "2026-11-08T01:00:00Z" },
    ] };
    if (kind === "mcp") return { ...common, total: 2, rows: [
      { id: "github", name: "github-mcp", displayName: "GitHub", enabled: true, status: "connected", source: "builtin", toolsLoaded: true },
      { id: "optional", name: "optional-mcp", enabled: false, status: "disconnected", source: "workspace" },
    ] };
    if (kind === "lsp") return { ...common, total: 1, rows: [
      { id: "typescript", name: "TypeScript", enabled: true, languages: ["typescript"], extensions: [".ts", ".tsx"], sourcePlugin: "language-tools" },
    ] };
    if (kind === "skills") return { ...common, total: 1, rows: [
      { id: "review", name: "review-code", enabled: true, source: "project", description: `Review code in ${session.nativeSessionId}.`,
        commandName: "review-code", userInvocable: true },
    ] };
    if (kind === "context") return { ...common, total: 3, summary: {
      totalTokens: 20000, limit: 100000, promptTokenLimit: 96000, bufferTokens: 4000, compactionThreshold: 76800,
      modelId: "gpt-fixture", modelSource: "selected", compactions: 2,
      categories: { systemPrompt: 3000, customInstructions: 1000, systemTools: 2000, mcpTools: 4000,
        messages: 10000, freeSpace: 76000, buffer: 4000 },
    }, rows: [
      { id: "system", kind: "system", label: "System tools", tokens: 2000 },
      { id: "bash", kind: "toolDefinition", label: "bash", tokens: 500, parentId: "system" },
      { id: "review", kind: "skill", label: "Code review", tokens: 250 },
    ] };
    return { ...common, total: 2, plan: "business", rows: [
      { id: "premium", label: "GitHub Copilot · premium_interactions", quantityKind: "authoritative_budget", observation: "account_snapshot",
        unit: "requests", used: 25, limit: 100, remainingPercentage: 75, unlimited: false },
      { id: "advisory", label: "Work quota", unit: "ai_credits", available: 4321, quantityKind: "advisory_balance",
        monthlyUsed: 12.5, monthlyUnit: "ai_credits", monthlyState: "available", observation: "account_snapshot" },
    ] };
  },
  workspaceCall: async (id, query) => {
    if (!sockets.has(id)) throw new HttpError(409, "Machine is offline");
    const workspace = machineWorkspaces.get(id);
    if (!workspace) throw new HttpError(409, "Machine workspace is not enabled");
    if (query.operation === "agent-settings") {
      const { agent, change, operation } = query;
      const key = `${id}:${agent}`;
      const accounts = agent === "copilot" && id === MACHINE ? [
        { login: "fixture-user", host: "github.com", active: true },
        { login: "other-user", host: "github.example.org", active: false },
      ] : agent === "claude" ? [{ login: "claude@example.org", active: true }] : [];
      const value = agentSettings.get(key) ?? { operation, agent, revision: "0".repeat(64), model: "",
        protocol: agent === "claude" ? "anthropic" : "responses", signedIn: !!accounts.length, accounts,
        access: "account", baseUrl: "", hasKey: false };
      const models = ["fixture-model", "second-model"];
      if (query.test) return { ...value, models };
      if (query.checkLaunch) return { ...value, launchReady: value.access === "api" ? models.includes(value.model) : value.signedIn };
      if (!change) return value;
      if (change.revision !== value.revision) throw new HttpError(409, "Reload settings");
      const { apiKey, clearKey, ...fields } = change;
      const saved = { ...value, ...fields, revision: randomUUID().replaceAll("-", "").repeat(2),
        hasKey: change.access === "api" && !clearKey && (!!apiKey || value.hasKey) };
      agentSettings.set(key, saved);
      return saved;
    }
    if (query.operation === "terminal-open" && query.loginAgent) {
      const { loginAgent, ...terminal } = query;
      return workspace.run(terminal);
    }
    if (query.operation === "session-capabilities") return { operation: query.operation, available: true, background: true, fork: true, resume: true, herdrTargets: true, herdrSessionSelection: true, launchNames: true, root: workspace.root,
      settings: launchSettings.get(id) ?? { revision: 0, tmux: { mode: "isolated" }, defaultLauncher: "tmux",
        defaultModel: null, defaultReasoningEffort: null, defaultContextTier: null },
      launchers: ["tmux", "herdr"].map(id => ({ id, available: true })) };
    if (query.operation === "herdr-sessions") return { operation: query.operation, sessions: [
      { name: "", running: true }, { name: "dev", running: true }, { name: "slow", running: true }, { name: "saved", running: false },
    ] };
    if (query.operation === "herdr-workspaces") return { operation: query.operation, session: query.session,
      running: !["new-server", "saved"].includes(query.session), spaces: ["new-server", "saved"].includes(query.session) ? [] : [
        { id: "w1", name: "Development" }, { id: "w2", name: "Review" }, { id: "wA", name: "Research" },
      ] };
    if (query.operation === "session-launch-settings") {
      if (query.settings.revision !== (launchSettings.get(id)?.revision ?? 0)) throw new HttpError(409, "Launch settings changed");
      const settings = { defaultModel: null, defaultReasoningEffort: null, defaultContextTier: null,
        ...launchSettings.get(id), ...query.settings, revision: query.settings.revision + 1 };
      launchSettings.set(id, settings);
      return { operation: query.operation, settings };
    }
    if (query.operation === "session-open") {
      const directory = await workspace.run({ operation: "directory", path: query.cwd });
      if (query.native) {
        const { agent, revision } = query.native;
        const settings = agentSettings.get(`${id}:${agent}`);
        if (revision !== (settings?.revision ?? "0".repeat(64))) throw new HttpError(400, "Agent settings changed");
        const nativeSessionId = agent === "codex" ? randomUUID() : query.id;
        putSession({ ...sessions().find(session => session.id === PAYMENTS), adapter: agent, machineId: id,
          id: `${id}:${agent}:${nativeSessionId}`, nativeSessionId, generation: "native-session",
          title: `New ${agent} session`, model: settings?.model || "default", cwd: directory.path, activity: "idle" });
        return { operation: query.operation, agent, id: query.id, nativeSessionId, cwd: directory.path,
          launcher: agent === "codex" ? "app-server" : query.launcher, attach: "fixture" };
      }
      putSession({ ...sessions().find(session => session.id === PAYMENTS), id: `${id}:extension:${query.id}`, machineId: id,
        nativeSessionId: query.id, generation: "created-session", title: "New Copilot session", cwd: directory.path, activity: "idle" });
      return rememberLaunch(id, { operation: query.operation, id: query.id, nativeSessionId: query.id, cwd: directory.path, launcher: query.launcher,
        attach: query.launcher === "herdr" ? `herdr --session abr-${query.id}` : `tmux -L abr-${query.id} attach-session` });
    }
    if (query.operation === "session-fork") {
      const source = service.store.getSession(query.source.sessionId);
      if (!source?.connected || source.generation !== query.source.generation || source.machineId !== id) {
        throw new HttpError(409, "Fork source disconnected or changed");
      }
      const nativeSessionId = randomUUID();
      putSession({ ...source, id: `${id}:extension:${nativeSessionId}`, nativeSessionId, generation: "forked-session", title: "Forked Copilot session", activity: "idle" });
      return rememberLaunch(id, { operation: query.operation, id: query.id, nativeSessionId, cwd: source.cwd, launcher: query.launcher,
        attach: query.launcher === "herdr" ? `herdr --session abr-${nativeSessionId}` : `tmux -L abr-${nativeSessionId} attach-session` });
    }
    if (query.operation === "session-recents") return { operation: query.operation, truncated: false, sessions: [
      { nativeSessionId: SAVED_SESSION, title: id === MACHINE ? "Saved native conversation" : "Other machine conversation",
        cwd: workspace.root, modifiedAt: "2026-01-02T03:04:05.000Z", inUse: false },
      { nativeSessionId: "44444444-4444-4444-8444-444444444444", title: "Running outside abr",
        cwd: workspace.root, modifiedAt: "2026-01-01T03:04:05.000Z", inUse: true },
    ] };
    if (query.operation === "session-resume") {
      if (query.source.nativeSessionId !== SAVED_SESSION) throw new HttpError(409, "Unknown saved session");
      const directory = await workspace.run({ operation: "directory", path: query.cwd });
      putSession({ ...sessions().find(session => session.id === PAYMENTS), id: `${id}:extension:${SAVED_SESSION}`, machineId: id,
        nativeSessionId: SAVED_SESSION, generation: "resumed-session", title: "Saved native conversation", cwd: directory.path, activity: "idle" });
      return rememberLaunch(id, { operation: query.operation, id: query.id, nativeSessionId: SAVED_SESSION, cwd: directory.path, launcher: query.launcher,
        attach: query.launcher === "herdr" ? `herdr --session abr-${query.id}` : `tmux -L abr-${query.id} attach-session` });
    }
    if (query.operation === "session-launch-info") return { operation: query.operation, nativeSessionId: query.nativeSessionId,
      launch: launchRecords.get(`${id}:${query.nativeSessionId}`) ?? null };
    return workspace.run(query);
  },
};
async function startFixtureService() {
  const running = await startServer(serviceOptions);
  const handlers = running.server.listeners("request");
  running.server.removeAllListeners("request");
  running.server.on("request", (request, response) => {
    if (request.method === "GET" && request.url === "/test-harness.js") {
      response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
      response.end(harness.code);
      return;
    }
    for (const handler of handlers) handler.call(running.server, request, response);
  });
  return running;
}
let service = await startFixtureService();
const database = new DatabaseSync(join(home, "server.sqlite"));
const sockets = new Map();
let commands = [];
let terminalReads = [];
const terminalContents = new Map();
let deferCommands = false;
let eventBatch = null;
const batchSessions = new Map();
function bindJournal() {
  journal.onChange(change => {
    if (change.type === "events") service.store.notifyHistoryChanged(change.sessionId);
  });
}
bindJournal();

function putSession(session) {
  service.store.putSession(session);
  journal.putSession(session);
}

async function connectMachine(machineId, hostname, inventory = []) {
  const socket = new WebSocket(`${fixtureOrigin.replace("http:", "ws:")}/bridge/daemon`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  await once(socket, "open");
  const registered = once(socket, "message");
  socket.send(JSON.stringify({ type: "snapshot", machineId, hostname, sessions: inventory,
    workspace: true, workspaceVersion: 2, terminalStream: true, browserPreview: true, fileTools: true, gitDiff: true, fileRevisions: true }));
  socket.send(JSON.stringify({ type: "heartbeat" }));
  const message = JSON.parse((await registered)[0].toString());
  if (message.type !== "heartbeat") {
    socket.close();
    throw new Error(`Fixture machine registration failed: ${JSON.stringify(message)}`);
  }
  sockets.set(machineId, socket);
  const previews = new BrowserPreviewChannels({ url: fixtureOrigin, token: TEST_TOKEN });
  socket.on("close", () => previews.close());
  socket.on("close", () => machineWorkspaces.get(machineId)?.disconnectTerminals());
  socket.on("message", (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === "browser-preview") return previews.open(frame);
    if (frame.type === "machine-terminal-control") {
      machineWorkspaces.get(machineId)?.handleTerminal(frame.channelId, frame.command, event => {
        if (socket.readyState !== WebSocket.OPEN) return false;
        socket.send(JSON.stringify({ type: "machine-terminal-output", machineId, channelId: frame.channelId, event }));
        return true;
      });
      return;
    }
    if (frame.type === "terminal-read-request") {
      terminalReads.push({ sessionId: frame.sessionId, generation: frame.generation });
      const session = service.store.getSession(frame.sessionId);
      if (!session || !session.connected || session.generation !== frame.generation) {
        socket.send(JSON.stringify({ ...frame, type: "terminal-read-result", status: "error", httpStatus: 409, error: "Fixture terminal binding changed" }));
      } else {
        const content = terminalContents.get(frame.sessionId) ?? "Current fixture terminal output";
        socket.send(JSON.stringify({ ...frame, type: "terminal-read-result", status: "ok", content: content.slice(-65536),
          capturedAt: new Date().toISOString(), truncated: content.length > 65536 }));
      }
      return;
    }
    if (frame.type !== "command") return;
    commands.push(frame.command);
    if (deferCommands) return;
    if (frame.command.kind === "slash" && frame.command.text.startsWith("/user switch ")) {
      const { id: commandId, sessionId, generation, text } = frame.command;
      const session = service.store.getSession(sessionId), snapshot = fixtureAccounts(session);
      const target = snapshot.rows.find(row => row.accountId === text.slice("/user switch ".length));
      if (!target?.supportsInference || target.switchable === false) {
        socket.send(JSON.stringify({ type: "result", result: { commandId, sessionId, generation, status: "rejected", error: "Account is unavailable." } }));
        return;
      }
      inspectionSnapshots.set(`${sessionId}:accounts`, { ...snapshot, rows: snapshot.rows.map(row => ({ ...row, active: row.accountId === target.accountId })) });
      putSession({ ...session, user: { login: target.login, host: target.host } });
    }
    if (frame.command.kind === "message") {
      const command = frame.command, key = `${command.sessionId}:messages`;
      const snapshot = inspectionSnapshots.get(key);
      if (command.action === "rewind") {
        const all = service.store.sessions().flatMap(session => journal.history(session.id, { after: 0, limit: 1000 }).events);
        const boundary = all.find(entry => entry.event.sessionId === command.sessionId && entry.event.id === command.targetId);
        if (!boundary) throw new Error("Unknown fixture rewind boundary");
        const retained = all.filter(entry => entry.event.sessionId !== command.sessionId || entry.sequence < boundary.sequence);
        journal.close(); journal = new BridgeStore(":memory:"); historyEpoch = randomUUID(); bindJournal();
        for (const session of service.store.sessions()) journal.putSession(session);
        journal.addEvents(retained.map(entry => entry.event));
        putSession({ ...service.store.getSession(command.sessionId), lastResponse: undefined });
        service.store.notifyHistoryChanged(command.sessionId);
      } else if (snapshot) {
        snapshot.rows = command.action === "withdraw" ? snapshot.rows.filter(row => row.id !== command.targetId)
          : snapshot.rows.map(row => row.id === command.targetId ? { ...row, text: command.text } : row);
        snapshot.total = snapshot.rows.length;
      }
    }
    if (frame.command.kind === "respond") {
      const session = service.store.getSession(frame.command.sessionId);
      const pending = pendingInteractions.get(session.id) ?? [];
      const match = pending.find(item => item.requestId === frame.command.requestId && item.fingerprint === frame.command.requestFingerprint);
      if (!match) {
        socket.send(JSON.stringify({ type: "result", result: { commandId: frame.command.id, sessionId: session.id,
          generation: session.generation, status: "rejected", error: "This request is no longer pending." } }));
        return;
      }
      const remaining = pending.filter(item => item !== match);
      pendingInteractions.set(session.id, remaining);
      putSession({ ...session, pendingInteractions: remaining.length, activity: remaining.length ? "waiting_input" : "running" });
    }
    socket.send(JSON.stringify({ type: "result", result: {
      commandId: frame.command.id, sessionId: frame.command.sessionId, generation: frame.command.generation,
      status: frame.command.kind === "prompt" ? "accepted" : "completed",
      ...(frame.command.kind === "prompt" ? { mode: frame.command.mode ?? "auto" } : {}),
      ...(frame.command.kind === "prompt" ? { messageId: `native-${frame.command.id}` } : {}),
      ...(frame.command.kind === "slash" ? { output: `Handled ${frame.command.text} through the slash command API.` } : {}),
    } }));
  });
  socket.on("close", () => {
    if (sockets.get(machineId) === socket) sockets.delete(machineId);
  });
}

async function disconnectMachine(machineId) {
  const socket = sockets.get(machineId);
  if (!socket) throw new Error("Fixture machine is not connected");
  const closed = once(socket, "close");
  socket.close();
  await closed;
}

function event(id, type, content, extra = {}, timestamp = new Date().toISOString()) {
  const session = eventBatch ? batchSessions.get(id) ?? service.store.getSession(id) : service.store.getSession(id);
  if (!session) throw new Error("Fixture session not found");
  if (eventBatch) batchSessions.set(id, session);
  const entry = {
    id: randomUUID(), sessionId: id, generation: session.generation, type,
    timestamp, data: {
      ...(!extra.agentId && session.adapter === "extension" && (type === "assistant.message" || type.startsWith("tool.execution_"))
        ? { model: session.model, modelName: session.modelName } : {}),
      ...(type === "user.message" && !extra.agentId ? { user: session.user } : {}),
      ...(content === undefined ? {} : { content }), ...extra,
    },
  };
  if (Array.isArray(extra.attachments)) imagePayloads.set(entry.id, extra.attachments);
  if (eventBatch) eventBatch.push(entry);
  else journal.addEvent(entry);
}

async function reset(options = {}) {
  launchSettings.clear();
  agentSettings.clear();
  launchRecords.clear();
  const teamsHeaders = { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" };
  const { teamsConnections = [] } = await (await fetch(`${fixtureOrigin}/api/sessions`, { headers: teamsHeaders })).json();
  for (const teams of teamsConnections) if (teams.sessionId) await fetch(`${fixtureOrigin}/api/teams`, { method: "POST", headers: teamsHeaders,
    body: JSON.stringify({ action: "disconnect", sessionId: teams.sessionId, id: randomUUID(), expectedRevision: teams.revision, accountId: teams.accountId }) });
  teamsError = ""; teamsInbox = []; teamsSends.length = 0;
  teamsErrors.clear();
  teamsAccounts = [{ name: "fixture-user@example.com", type: "user", current: true }];
  for (const workspace of machineWorkspaces.values()) workspace.close();
  machineWorkspaces.clear();
  for (const id of [MACHINE, OTHER_MACHINE]) machineWorkspaces.set(id, await MachineWorkspace.create(join(home, `workspace-${id}`)));
  for (const id of [...sockets.keys()]) await disconnectMachine(id);
  await service.close();
  pushes.length = 0;
  await rm(join(home, "web-push.json"), { force: true });
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`DELETE FROM commands; DELETE FROM session_annotations; DELETE FROM session_read_markers; DELETE FROM favorites; DELETE FROM inventory_aliases;
      DELETE FROM project_colors; DELETE FROM message_pins; DELETE FROM inbox;
      DELETE FROM projects;
      DELETE FROM project_records;
      DELETE FROM sessions; DELETE FROM machines; COMMIT;`);
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  service = await startFixtureService();
  commands = [];
  terminalReads = [];
  terminalContents.clear();
  unavailableHistory.clear();
  pendingInteractions.clear();
  journal.close();
  journal = new BridgeStore(":memory:");
  historyEpoch = randomUUID();
  bindJournal();
  deferCommands = options.deferCommands === true;
  await connectMachine(MACHINE, MACHINE_HOSTNAME);
  await connectMachine(OTHER_MACHINE, OTHER_MACHINE_HOSTNAME);
  for (const session of sessions()) putSession({ ...session,
    ...(options.userProfile && session.adapter === "extension" ? { user: options.userProfile } : {}),
  });
  if (options.duplicateSources) {
    const primary = sessions()[0];
    putSession({
      ...primary, id: `${MACHINE}:herdr:payments-pane`, nativeSessionId: "payments-pane", adapter: "herdr", title: "Payments terminal",
      capabilities: { read: true, prompt: false, interrupt: false, terminal: true },
    });
    putSession({
      ...primary, id: `${MACHINE}:process:payments-process`, nativeSessionId: "payments-process", adapter: "process", title: "Payments process",
      capabilities: { read: false, prompt: false, interrupt: false, terminal: false },
    });
  }
  for (let i = 0; i < (options.manySessions ?? 0); i++) {
    putSession({ ...sessions()[0], id: `${MACHINE}:extension:extra-${i}`, nativeSessionId: `extra-${i}`, title: `Build worker ${i}`, pid: 5000 + i,
      ...(options.projectGroups ? { cwd: `/workspace/project-${i % options.projectGroups}` } : {}) });
  }
  eventBatch = [];
  batchSessions.clear();
  if (options.large) {
    for (let i = 0; i < options.large; i++) {
      if (i % 100 === 0) event(PAYMENTS, "user.message", `User workload ${i / 100}`);
      else if (i % 100 === 99) event(PAYMENTS, "assistant.message", `Response ${i} searchable-needle-${i % 7}`, { phase: "final" });
      else if (i % 2 === 1) event(PAYMENTS, "tool.execution_start", undefined, {
        toolCallId: `load-${i}`, toolName: "view", arguments: JSON.stringify({ path: `src/module-${i}.ts`, description: `Inspect marker-${i % 17}` }), detailsCaptured: true,
      });
      else event(PAYMENTS, "tool.execution_complete", undefined, {
        toolCallId: `load-${i - 1}`, success: true, output: `Result ${i} ${"public fixture output ".repeat(15)}`, detailsCaptured: true,
      });
    }
  } else if (options.denseTools) {
    event(PAYMENTS, "user.message", "Dense tool workload start");
    const names = ["view", "bash", "glob", "apply_patch", "task", "rg", "web_fetch", "web_search"];
    for (let index = 0; index < options.denseTools; index++) {
      event(PAYMENTS, "tool.execution_start", undefined, {
        toolCallId: `dense-${index}`, toolName: names[index % names.length],
        arguments: JSON.stringify({ path: `src/dense-${index}.ts`, payload: "Detailed argument payload. ".repeat(20) }),
        detailsCaptured: true,
      });
      event(PAYMENTS, "tool.execution_complete", undefined, {
        toolCallId: `dense-${index}`, success: true,
        output: `Detailed output ${index}: ${"Recorded output payload. ".repeat(20)}`, detailsCaptured: true,
      });
    }
    if (!options.toolTail) event(PAYMENTS, "assistant.message", "Dense tool workload complete", { phase: "final" });
  } else if (options.toolBadges) {
    event(PAYMENTS, "user.message", "Review these tool calls.");
    for (const [index, name] of options.toolBadges.entries()) {
      event(PAYMENTS, "tool.execution_start", undefined, {
        toolCallId: `badge-${index}`, toolName: name, toolDescription: `Inspect ${name}`,
        arguments: JSON.stringify({ description: `Inspect ${name}`, path: `src/fixture-${index}.ts` }), detailsCaptured: true,
      });
      event(PAYMENTS, "tool.execution_complete", undefined, {
        toolCallId: `badge-${index}`, success: index % 3 !== 2,
        output: `Completed output for ${name}`, ...(index % 3 === 2 ? { error: "Fixture failure" } : {}),
        detailsCaptured: true,
      });
    }
    event(PAYMENTS, "assistant.message", "Tool review complete.", { phase: "final" });
  } else if (options.subagents) {
    const agent = { agentId: "review-worker", agentName: "general-purpose", agentDisplayName: "API reviewer", agentDescription: "Review data access and API behavior", parentToolCallId: "launch-review", model: "fixture-worker" };
    event(PAYMENTS, "user.message", "Review the API changes.");
    event(PAYMENTS, "assistant.message", "Delegating a focused review.", { phase: "commentary" });
    event(PAYMENTS, "tool.execution_start", undefined, {
      toolCallId: "launch-review", toolName: "task", arguments: '{"description":"Review API changes","agent_type":"general-purpose"}', detailsCaptured: true,
    });
    event(PAYMENTS, "subagent.started", undefined, { ...agent, toolCallId: "launch-review", agentType: "general-purpose", executionMode: "background" });
    event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId: "launch-review", success: true, output: "Background agent launched", detailsCaptured: true });
    event(PAYMENTS, "user.message", "Inspect the database adapter.", agent);
    event(PAYMENTS, "tool.execution_start", undefined, { ...agent, toolCallId: "child-view", toolName: "view", arguments: '{"path":"src/store.ts"}', detailsCaptured: true });
    event(PAYMENTS, "assistant.message", "Checking query behavior.", { ...agent, phase: "commentary" });
    event(PAYMENTS, "tool.execution_complete", undefined, { ...agent, toolCallId: "child-view", success: true, output: "Source inspected", detailsCaptured: true });
    event(PAYMENTS, "assistant.message", "The review continues in the background.", { phase: "final" });
    event(PAYMENTS, "session.idle", undefined);
  } else if (options.navigationTimes) {
    for (const [index, timestamp] of options.navigationTimes.entries()) {
      if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) throw new Error("Invalid fixture navigation timestamp");
      event(PAYMENTS, "user.message", "Continue", {}, timestamp);
      for (let detail = 0; detail < 30; detail++) {
        event(PAYMENTS, "assistant.message", `Response group ${index + 1}, detail ${detail}. ${"Public fixture explanation. ".repeat(6)}`, {}, timestamp);
      }
    }
  } else if (options.navigation) {
    for (let turn = 1; turn <= 3; turn++) {
      event(PAYMENTS, "user.message", `User request ${turn}`);
      for (let i = 0; i < 350; i++) event(PAYMENTS, "assistant.message", `Turn ${turn} detail ${i}`);
    }
  } else if (options.adjacentReplies) {
    for (let i = 0; i < 45; i++) event(PAYMENTS, "assistant.message", `Earlier message ${i}`);
    for (const [turn, calls] of [16, 18].entries()) {
      const time = seconds => new Date(Date.UTC(2026, 0, 1, 3, 8 + 3 * turn, seconds)).toISOString();
      event(PAYMENTS, "user.message", `Request ${turn + 1}\nPlease make the updated menu more compact.`, {}, time(0));
      for (let i = 0; i < calls; i++) {
        const toolCallId = `turn-${turn}-${i}`;
        event(PAYMENTS, "tool.execution_start", undefined, { toolCallId, toolName: "view" }, time(i * 2 + 1));
        event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId, success: true }, time(i * 2 + 2));
      }
      if (turn === 0) event(PAYMENTS, "assistant.message", "First reply. **Copy ID** now uses the short message identifier, matching the link.", { phase: "final_answer" }, time(84));
    }
  } else if (options.speakerLayout) {
    event(PAYMENTS, "user.message", "Inspect this tool-first turn.");
    for (let index = 0; index < 14; index++) {
      event(PAYMENTS, "tool.execution_start", undefined, { toolCallId: `speaker-${index}`, toolName: index % 2 ? "bash" : "view" });
      event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId: `speaker-${index}`, success: true });
    }
    event(PAYMENTS, "assistant.message", "The tools completed. This reply stays under the same sender.", { phase: "final" });
    event(PAYMENTS, "user.message", "Another request.");
    event(PAYMENTS, "assistant.message", "A second response.", { phase: "final" });
  } else if (options.messageRhythm) {
    event(PAYMENTS, "user.message", "First user request");
    event(PAYMENTS, "assistant.message", "I will inspect the changes.", { phase: "commentary" });
    for (let index = 0; index < 12; index++) {
      event(PAYMENTS, "tool.execution_start", undefined, { toolCallId: `rhythm-${index}`, toolName: index % 2 ? "bash" : "view" });
      event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId: `rhythm-${index}`, success: true });
    }
    event(PAYMENTS, "assistant.message", "The inspection is complete.", { phase: "commentary" });
    event(PAYMENTS, "assistant.message", "Here is the final response.", { phase: "final" });
    event(PAYMENTS, "user.message", "Second user request");
  } else if (options.messageShapes) {
    event(PAYMENTS, "user.message", "Original request");
    event(PAYMENTS, "assistant.message", "", { toolRequests: [{ toolCallId: "shape-tool" }], reasoningText: "never-render-reasoning" });
    event(PAYMENTS, "assistant.message", [{ type: "text", text: "First public chunk." }, { type: "reasoning", text: "never-render-reasoning" }]);
    event(PAYMENTS, "tool.execution_start", undefined, { toolName: "view", toolCallId: "shape-tool" });
    event(PAYMENTS, "tool.execution_complete", undefined, { success: true, toolCallId: "shape-tool" });
    event(PAYMENTS, "assistant.message", "Second public chunk.");
    event(PAYMENTS, "user.message", "Agent routing", { source: "agent-worker" });
    event(PAYMENTS, "user.message", "Subagent instructions", { agentId: "worker-1" });
    event(PAYMENTS, "assistant.message", "Final public chunk.");
    event(PAYMENTS, "user.message", "", { attachments: [{ type: "file", path: "/private/sketch.png" }] });
    event(PAYMENTS, "assistant.message", "Answer for the attachment.");
  } else if (options.smoothHistory) {
    for (let turn = 0; turn < options.smoothHistory; turn++) {
      const label = String(turn).padStart(4, "0");
      event(PAYMENTS, "user.message", `User request ${label}\n\n${"Context for this request. ".repeat(3 + turn % 6)}`);
      event(PAYMENTS, "tool.execution_start", undefined, { toolCallId: `history-tool-${turn}`, toolName: "view", detailsCaptured: true });
      event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId: `history-tool-${turn}`, success: true, output: "Recorded result", detailsCaptured: true });
      const repetitions = options.longMessages && turn % 7 === 0 ? 180 : 12 + turn % 9;
      event(PAYMENTS, "assistant.message", `## Response ${label}\n\n${"Public explanation. ".repeat(repetitions)}End ${label}.`, { phase: "final" });
    }
  } else if (options.history) {
    for (let i = 0; i < options.history; i++) event(PAYMENTS, "assistant.message", `History ${String(i).padStart(4, "0")}`);
  } else {
    event(PAYMENTS, "user.message", "Review the payment retry implementation and its rollout plan.", {}, new Date(Date.now() - 2000).toISOString());
    event(PAYMENTS, "tool.execution_start", undefined, {
      toolCallId: "tool-1", toolName: "bash", arguments: JSON.stringify({ command: "npm test", description: "Run payment tests" }, null, 2), detailsCaptured: true,
    }, new Date(Date.now() - 1400).toISOString());
    event(PAYMENTS, "tool.execution_complete", undefined, {
      toolCallId: "tool-1", success: true, output: "24 tests passed\nNo failures.", detailsCaptured: true,
    }, new Date(Date.now() - 200).toISOString());
    event(PAYMENTS, "assistant.message", "## Retry strategy\n\nThe implementation is ready for review. **Transient failures** use bounded exponential backoff.\n\n| Check | Result |\n| --- | --- |\n| Idempotency key | Preserved |\n| Retry budget | 3 attempts |\n\n```typescript\nconst retryBudget = 3;\nawait processPayment({ idempotencyKey, retryBudget });\n```\n\n- Keep the existing timeout boundary.\n- Ship behind the payment retry flag.\n\n[Runbook](https://example.com/runbook)\n\n<img src=\"https://example.com/unwanted-image\" onerror=\"window.__injected = true\"><script>window.__injected = true</script>\n[unsafe](javascript:window.__injected=true)");
    event(DOCS, "assistant.message", "Documentation build is complete. The preview is ready for review.");
  }
  journal.addEvents(eventBatch);
  eventBatch = null;
  await service.store.flush();
}
await reset();

const control = createServer((request, response) => {
  void (async () => {
    if (request.headers.authorization !== `Bearer ${TEST_TOKEN}`) { response.writeHead(401).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (request.url === "/reset") { inspectionSnapshots.clear(); inspectionReads.length = 0; imagePayloads.clear(); await reset(body); }
    else if (request.url === "/pushes") {
      await service.store.flush();
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(pushes));
      return;
    }
    else if (request.url === "/restart-server") {
      for (const id of [...sockets.keys()]) await disconnectMachine(id);
      await service.close();
      service = await startFixtureService();
    }
    else if (request.url === "/inspection") inspectionSnapshots.set(`${body.id}:${body.snapshot.kind}`, body.snapshot);
    else if (request.url === "/teams") {
      if (body.error !== undefined) {
        if (body.accountId) teamsErrors.set(body.accountId, body.error);
        else teamsError = body.error;
      }
      if (body.message) {
        const accountId = body.accountId ?? (await (await fetch(`${fixtureOrigin}/api/teams`,
          { headers: { authorization: `Bearer ${TEST_TOKEN}` } })).json()).accountId;
        if (!accountId) throw new Error("Choose a connected fixture Teams account");
        teamsInbox.push({ ...body.message, accountId });
      }
      if (body.accounts) teamsAccounts = body.accounts;
    }
    else if (request.url === "/machine") {
      if (typeof body.id !== "string" || typeof body.connected !== "boolean") throw new Error("Invalid fixture machine");
      if (body.connected) {
        const inventory = body.sessions ?? service.store.sessions().filter((session) => session.machineId === body.id);
        await connectMachine(body.id, body.hostname, inventory);
      } else await disconnectMachine(body.id);
    }
    else if (request.url === "/session") {
      const existing = service.store.getSession(body.id);
      if (!existing) throw new Error("Unknown fixture session");
      putSession({ ...existing, ...body.patch, updatedAt: new Date().toISOString() });
    } else if (request.url === "/interactions") {
      const id = body.id ?? PAYMENTS;
      const session = service.store.getSession(id);
      if (!session) throw new Error("Unknown fixture session");
      pendingInteractions.set(id, body.requests ?? []);
      putSession({ ...session, capabilities: { ...session.capabilities, interactions: true },
        pendingInteractions: body.requests?.length ?? 0, activity: body.requests?.length ? "waiting_input" : "running" });
    } else if (request.url === "/events") {
      eventBatch = [];
      batchSessions.clear();
      for (let i = 0; i < (body.count ?? 1); i++) event(body.id ?? PAYMENTS, body.type ?? "assistant.message",
        `${body.prefix ?? "New event"} ${i}`, body.data ?? {}, body.timestamp);
      journal.addEvents(eventBatch);
      eventBatch = null;
    } else if (request.url === "/reply-recovery") {
      const session = service.store.getSession(PAYMENTS), messageId = randomUUID(), replyId = randomUUID(), commandId = randomUUID();
      const entry = (type, data, id = randomUUID()) => ({ id, sessionId: session.id, generation: session.generation,
        type, timestamp: new Date().toISOString(), data });
      journal.addEvents([
        entry("user.message", { content: "Create the worktree once", messageId }),
        entry("assistant.message", { content: body.content ?? `${"Native recorded answer. ".repeat(400)}Recovered worktree reply end.`, phase: "final_answer" }, replyId),
        ...Array.from({ length: body.trailing ?? 0 }, (_, index) => entry("tool.execution_start",
          { toolName: "view", toolCallId: `recovery-tool-${index}` })),
      ]);
      await service.store.addCommand({ id: commandId, sessionId: session.id, generation: session.generation,
        kind: "prompt", text: "Create the worktree once" }, { commandId, sessionId: session.id, generation: session.generation,
        status: "accepted", messageId });
      putSession({ ...session, pid: undefined, title: "Create Worktree for rlb-patch-data", activity: "idle", lastResponse: { id: replyId, completed: true } });
    } else if (request.url === "/native-history") {
      const id = body.id ?? PAYMENTS;
      if (!service.store.getSession(id)) throw new Error("Unknown fixture history source");
      if (body.unavailable === true) unavailableHistory.set(id, body.reason ?? "Copilot native history is unavailable in this fixture.");
      else if (body.unavailable === false) unavailableHistory.delete(id);
      if (body.rotate === true) historyEpoch = randomUUID();
      if (body.replace === true) {
        journal.close();
        journal = new BridgeStore(":memory:");
        historyEpoch = randomUUID();
        bindJournal();
        for (const session of service.store.sessions()) journal.putSession(session);
        event(id, "user.message", "Request from rewritten native history");
        event(id, "assistant.message", "Reply from rewritten native history");
      }
      if (body.notify !== false) service.store.notifyHistoryChanged(id);
    } else if (request.url === "/terminal") {
      if (typeof body.id !== "string" || typeof body.content !== "string") throw new Error("Invalid fixture terminal content");
      terminalContents.set(body.id, body.content);
    } else if (request.url === "/command-result") {
      const saved = await service.store.command(body.commandId);
      if (!saved) throw new Error("Unknown fixture command");
      await service.store.setResult({ commandId: saved.command.id, sessionId: saved.command.sessionId, generation: saved.command.generation,
        status: body.status, ...(body.mode ? { mode: body.mode } : {}), ...(body.error ? { error: body.error } : {}),
        ...(body.output ? { output: body.output } : {}), ...(body.messageId ? { messageId: body.messageId } : {}) });
    } else if (request.url !== "/commands") throw new Error("Unknown fixture action");
    const result = JSON.stringify({ sessions: service.store.sessions(), commands, terminalReads, inspectionReads, teamsSends });
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    response.end(result);
  })().catch((error) => {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: String(error) }));
  });
});
await new Promise((resolve) => control.listen(Number(new URL(CONTROL_URL).port), "127.0.0.1", resolve));
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const workspace of machineWorkspaces.values()) workspace.close();
  for (const socket of sockets.values()) socket.terminate();
  control.closeAllConnections();
  await new Promise((resolve) => control.close(resolve));
  await service.close();
  database.close();
  journal.close();
  await rm(home, { recursive: true, force: true });
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
console.log("Isolated abr browser fixture ready");
