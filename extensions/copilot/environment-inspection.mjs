import { createHash } from "node:crypto";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const identity = (kind, name) => createHash("sha256").update(JSON.stringify([kind, name])).digest("hex");
function name(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) throw new Error("Invalid SDK entry identity");
  return value;
}
function entries(value) {
  if (!Array.isArray(value)) throw new Error("Missing SDK inventory");
  return value;
}
export function projectEnvironment(kind, value, clean, fields) {
  if (kind === "mcp") {
    const source = entries(value.servers);
    return { total: source.length, rows: source.slice(0, 128).map(item => {
      if (!object(item) || typeof item.enabled !== "boolean") throw new Error("Invalid MCP entry");
      const key = name(item.name), live = object(item.live) ? item.live : {};
      return { id: identity(kind, key), name: clean(key, 256), enabled: item.enabled,
        status: clean(live.status, 64) ?? "not_observed",
        ...fields(item, { displayName: 256, source: 64, sourcePlugin: 128 }),
        ...(typeof live.toolsLoaded === "boolean" ? { toolsLoaded: live.toolsLoaded } : {}),
        ...(typeof live.error === "string" ? { error: clean(live.error, 1024) } : {}) };
    }) };
  }
  if (kind === "skills") {
    const source = entries(value.skills);
    return { total: source.length, rows: source.slice(0, 128).map(item => {
      if (!object(item) || typeof item.enabled !== "boolean") throw new Error("Invalid skill entry");
      const key = name(item.name);
      return { id: identity(kind, key), name: clean(key, 256), enabled: item.enabled,
        ...fields(item, { description: 2048, source: 64, pluginName: 128, commandName: 256 }),
        ...(typeof item.userInvocable === "boolean" ? { userInvocable: item.userInvocable } : {}) };
    }) };
  }
  const configs = entries(value.configs), disabledIds = entries(value.userDisabledServers);
  const inventories = [configs, entries(value.projectServers), entries(value.userServers), entries(value.pluginServers)];
  if (inventories.reduce((count, items) => count + items.length, 0) > 4096 || disabledIds.length > 4096) throw new Error("LSP inventory exceeds the inspection limit");
  const disabled = new Set(disabledIds);
  const combined = new Map();
  for (const item of configs) {
    if (!object(item)) throw new Error("Invalid LSP entry");
    const key = name(item.id);
    combined.set(key, item);
  }
  for (const list of inventories.slice(1)) {
    for (const item of list) {
      if (!object(item)) throw new Error("Invalid LSP entry");
      const key = name(item.id);
      if (!combined.has(key) && (item.disabled === true || disabled.has(key))) combined.set(key, item);
    }
  }
  let truncated = false;
  const rows = [...combined].slice(0, 128).map(([key, item]) => {
    if (typeof item.disabled !== "boolean" || !object(item.fileExtensions)) throw new Error("Invalid LSP configuration");
    const extensions = [], languages = new Set();
    for (const extension in item.fileExtensions) {
      if (!Object.hasOwn(item.fileExtensions, extension)) continue;
      if (extensions.length === 32) { truncated = true; break; }
      const language = item.fileExtensions[extension];
      if (typeof language !== "string") throw new Error("Invalid LSP language");
      extensions.push(clean(extension, 64));
      languages.add(clean(language, 64));
    }
    return { id: identity(kind, key), name: clean(key, 256), enabled: !item.disabled && !disabled.has(key),
      extensions, languages: [...languages],
      ...fields(item, { sourcePlugin: 128 }) };
  });
  const problems = value.userConfigError || value.projectInspectionError || entries(value.projectProblems).length ||
    entries(value.warnings).length || entries(value.pluginWarnings).length;
  return { total: combined.size, rows, truncated, ...(problems ? { notice: "Some LSP configuration has errors or warnings. Review it in the local Copilot CLI." } : {}) };
}
