import { agentEndpoint, apiModel, type AgentSettings, type ApiTest } from "../protocol/agent-settings.js";
import { HttpError } from "../shared/service.js";

const invalid = () => new HttpError(400, "Could not list models. Check the API URL, credentials and model-list support.");

async function listModels(baseUrl: string, protocol: AgentSettings["protocol"], key: string) {
  if (!agentEndpoint.safeParse(baseUrl).success) throw invalid();
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  const anthropic = protocol === "anthropic" || protocol === "bearer";
  url.pathname = `${path}${anthropic && !path.endsWith("/v1") ? "/v1" : ""}/models`;
  const headers = new Headers({ accept: "application/json" });
  if (anthropic) headers.set("anthropic-version", "2023-06-01");
  if (key) {
    if (protocol === "anthropic") headers.set("x-api-key", key);
    else headers.set("authorization", `Bearer ${key}`);
  }
  const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(5000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw invalid();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > 1024 * 1024) throw invalid();
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const data = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.data;
  if (!Array.isArray(data)) throw invalid();
  const models = new Set<string>();
  for (const row of data) {
    const model = apiModel.safeParse(row?.id);
    if (model.success && model.data !== key) models.add(model.data);
    if (models.size === 512) break;
  }
  if (!models.size) throw invalid();
  return [...models];
}

export async function inspectAgent(current: AgentSettings, key: string, test?: ApiTest): Promise<AgentSettings> {
  if (test) {
    if (test.revision !== current.revision) throw new HttpError(409, "Agent settings changed. Reload before testing.");
    if (key && !test.apiKey && !test.clearKey && test.baseUrl !== current.baseUrl)
      throw new HttpError(400, "Enter a new API key or remove the saved key before changing the endpoint.");
    const credential = test.clearKey ? "" : test.apiKey ?? key;
    const models = await listModels(test.baseUrl, test.protocol, credential).catch(() => { throw invalid(); });
    return { ...current, models };
  }
  const launchReady = current.access === "account"
    ? current.signedIn === true && !current.apiAuth
    : !!current.model && await listModels(current.baseUrl, current.protocol, key)
      .then(models => models.includes(current.model), () => false);
  return { ...current, launchReady };
}
