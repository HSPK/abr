export const TEST_TOKEN = "abr-browser-fixture-not-a-production-credential";
export const TEST_LOGIN_TOKEN = "BrowserOnly-fixture_NotAProductionCredential+/==";
export const CONTROL_URL = `http://127.0.0.1:${process.env.ABR_BROWSER_CONTROL_PORT ?? 18790}`;
export const MACHINE = "11111111-1111-4111-8111-111111111111";
export const OTHER_MACHINE = "22222222-2222-4222-8222-222222222222";
export const MACHINE_HOSTNAME = "dev-workstation";
export const OTHER_MACHINE_HOSTNAME = "review-node";
export const PAYMENTS = `${MACHINE}:extension:payments`;
export const DOCS = `${MACHINE}:extension:docs`;
export const SAVED_SESSION = "33333333-3333-4333-8333-333333333333";
export const REVIEW = `${OTHER_MACHINE}:herdr:review`;
export async function expandSessionProjects(page) {
  await page.locator("#app").waitFor({ state: "visible" });
  for (const toggle of await page.locator("#session-list .project-toggle").all()) {
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  }
}

export async function setCompletionWatch(page, enabled) {
  const inventory = await (await page.request.get("/api/sessions")).json();
  const previous = inventory.annotations[PAYMENTS] ?? { name: "", tags: [], revision: 0 };
  await Promise.all([
    page.waitForResponse(async response => response.request().method() === "GET" &&
      new URL(response.url()).pathname === "/api/sessions" && response.ok() &&
      (await response.json()).annotations[PAYMENTS]?.notifyWhenFinish === enabled),
    page.request.put(`/api/sessions/${encodeURIComponent(PAYMENTS)}/annotations`, {
      headers: { origin: new URL(page.url()).origin }, data: { ...previous, notifyWhenFinish: enabled },
    }).then(response => {
      if (!response.ok()) throw new Error(`Completion fixture update failed: HTTP ${response.status()}`);
    }),
  ]);
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

export async function expandBoardProjects(page) {
  await page.getByRole("button", { name: "Board options", exact: true }).click();
  await page.getByRole("dialog", { name: "Board options", exact: true }).getByRole("button", { name: "Restore all cards", exact: true }).click();
  await page.getByRole("button", { name: "Close Board options", exact: true }).click();
}
export async function savedBoardPreferences(page) {
  return page.evaluate(() => {
    const workspace = JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.boardWorkspace;
    return workspace?.tabs.find(tab => tab.id === workspace.activeId)?.preferences;
  });
}

export const INPUT_CAPABILITIES = {
  images: true,
  modes: ["auto", "enqueue", "immediate"],
  defaultMode: "auto",
  slashCommands: [
    { name: "help", description: "List supported remote commands", usage: "/help" },
    { name: "model", description: "Inspect or change the model", usage: "/model [id]" },
    { name: "status", description: "Inspect the current session", usage: "/status" },
    { name: "compact", description: "Summarize conversation history", usage: "/compact [focus instructions]" },
    { name: "every", description: "Schedule a recurring prompt", usage: "/every [interval prompt | stop <id>]" },
    { name: "loop", description: "Schedule a recurring prompt", usage: "/loop [interval prompt | stop <id>]" },
    { name: "after", description: "Schedule a one-shot prompt", usage: "/after [delay prompt | stop <id>]" },
    { name: "usage", description: "Show session usage", usage: "/usage" },
  ],
};

export function sessions() {
  const make = (machineId, adapter, nativeSessionId, title, activity, overrides = {}) => ({
    id: `${machineId}:${adapter}:${nativeSessionId}`, machineId, adapter, nativeSessionId, title, activity,
    generation: "generation-1", cwd: `/workspace/${nativeSessionId}`, pid: 4200,
    connected: true, updatedAt: new Date().toISOString(),
    ...(adapter === "extension" ? { user: { login: "fixture-user", displayName: "Fixture User", host: "github.example" }, model: "gpt-fixture", modelName: "Fixture model" } : {}),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false, input: INPUT_CAPABILITIES,
      inspection: ["todos", "schedules", "tasks", "quota", "mcp", "lsp", "skills", "context", "models"] }, ...overrides,
  });
  return [
    make(MACHINE, "extension", "payments", "Payments API", "running", { pid: 4201, cwd: "/workspace/services/payments-api" }),
    make(MACHINE, "extension", "docs", "Documentation build", "idle", { pid: 4202 }),
    make(OTHER_MACHINE, "herdr", "review", "Migration review", "waiting_permission", {
      pid: 4203, capabilities: { read: true, prompt: false, interrupt: false, terminal: true },
    }),
    make(OTHER_MACHINE, "extension", "archive", "Archive cleanup", "idle", { connected: false, pid: 4204 }),
    make(MACHINE, "process", "worker", "Worker process", "unknown", {
      pid: 4205, capabilities: { read: false, prompt: false, interrupt: false, terminal: false },
    }),
  ];
}
