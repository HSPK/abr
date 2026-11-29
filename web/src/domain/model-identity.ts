export type ModelProvider = "openai" | "gemini" | "claude" | "grok" | "copilot";

const OPENAI_PATTERN = /\b(?:openai|chatgpt|codex|gpt|o[134])\b|\bgpt[-.\s\d]|\bo[134][-.\s]/;
const GEMINI_PATTERN = /\bgemini\b|gemini[-.\s\d]/;
const CLAUDE_PATTERN = /\b(?:claude|anthropic)\b|claude[-.\s\d]/;
const GROK_PATTERN = /\b(?:grok|xai)\b|grok[-.\s\d]/;

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 512) : undefined;
}

function matchProvider(value: string | undefined): ModelProvider {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!normalized) return "copilot";
  if (OPENAI_PATTERN.test(normalized)) return "openai";
  if (GEMINI_PATTERN.test(normalized)) return "gemini";
  if (CLAUDE_PATTERN.test(normalized)) return "claude";
  if (GROK_PATTERN.test(normalized)) return "grok";
  return "copilot";
}

export function resolveModelProvider(model?: string, modelName?: string): ModelProvider {
  const fromModel = matchProvider(model);
  if (fromModel !== "copilot") return fromModel;
  return matchProvider(modelName);
}

export function resolveModelDisplayName(
  model?: string,
  modelName?: string,
  catalog?: readonly { id: string; name: string }[],
): string | undefined {
  const explicit = cleanText(modelName);
  if (explicit) return explicit;
  const modelId = cleanText(model);
  if (!modelId) return undefined;
  if (catalog?.length) {
    const entry = catalog.find((item) => item.id === modelId);
    const catalogName = cleanText(entry?.name);
    if (catalogName) return catalogName;
  }
  return modelId;
}
