import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { configHome } from "../../extensions/copilot/config-home.mjs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

const endpointSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
});
export const configSchema = z.object({
  version: z.literal(1),
  machineId: z.string().uuid(),
  daemon: endpointSchema,
  server: endpointSchema.extend({ loginTokenFile: z.string().refine(isAbsolute, "Login token file must be an absolute path").optional() }),
});
export type Config = z.infer<typeof configSchema>;
const extensionSettingsSchema = z.object({
  version: z.literal(1), captureToolDetails: z.boolean(), autoAgents: z.boolean().optional(),
});
export type ExtensionSettings = z.infer<typeof extensionSettingsSchema>;

export { configHome };

/** Resolve database placement without moving credentials or extension settings. */
export async function storageHome(home = configHome()): Promise<string> {
  const override = process.env.ERGA_STORAGE_HOME ?? process.env.ABR_STORAGE_HOME;
  if (override !== undefined) {
    if (!isAbsolute(override)) throw new Error("ERGA_STORAGE_HOME must be an absolute directory");
    return override;
  }
  const path = join(home, "storage.json");
  try {
    await requirePrivate(home, true);
    await requirePrivate(path, false);
    const settings = z.object({ version: z.literal(1), directory: z.string().refine(isAbsolute) })
      .parse(JSON.parse(await readFile(path, "utf8")));
    return settings.directory;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return home;
    throw error;
  }
}

/** Atomically persist the verified database location, leaving credentials intact. */
export async function setStorageHome(directory: string, home = configHome()): Promise<void> {
  if (!isAbsolute(directory)) throw new Error("Storage directory must be absolute");
  await requirePrivate(home, true);
  const temporary = join(home, `.storage-${randomUUID()}.tmp`);
  try {
    const descriptor = await open(temporary, "wx", 0o600);
    try {
      await descriptor.writeFile(`${JSON.stringify({ version: 1, directory }, null, 2)}\n`);
      await descriptor.sync();
    } finally { await descriptor.close(); }
    await rename(temporary, join(home, "storage.json"));
    const parent = await open(home, "r");
    try { await parent.sync(); } finally { await parent.close(); }
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    });
  }
}

export async function loadConfig(home = configHome()): Promise<Config> {
  try {
    const path = join(home, "config.json");
    await requirePrivate(path, false);
    await requirePrivate(home, true);
    return configSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("erga is not initialized. Run `erga init` first.");
    }
    throw error;
  }
}

export async function initialize(home = configHome()): Promise<Config> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await requirePrivate(home, true);
  const config: Config = {
    version: 1,
    machineId: randomUUID(),
    daemon: { host: "127.0.0.1", port: 7788, token: randomBytes(32).toString("hex") },
    server: { host: "127.0.0.1", port: 7789, token: randomBytes(32).toString("hex") },
  };
  const path = join(home, "config.json");
  try {
    await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(path, 0o600);
    return config;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return loadConfig(home);
    }

    throw error;
  }
}

export async function requirePrivate(path: string, directory: boolean): Promise<void> {
  const info = await stat(path);
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error(`Invalid erga ${directory ? "directory" : "configuration file"}: ${path}`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(`erga credentials require private permissions: ${path} (use ${directory ? "0700" : "0600"})`);
  }
  if (process.getuid && info.uid !== process.getuid()) throw new Error(`erga configuration must be owned by the current user: ${path}`);
}

export function endpointUrl(endpoint: { host: string; port: number }): string {
  const host = endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host;
  return `http://${host}:${endpoint.port}`;
}

export async function readTokenFile(path: string): Promise<string> {
  await requirePrivate(path, false);
  const token = (await readFile(path, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Token file must contain a 64-character erga hexadecimal token");
  return token;
}

export async function readLoginTokenFile(path: string): Promise<string> {
  await requirePrivate(path, false);
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(4097);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > 4096) throw new Error("Login token file must not exceed 4096 bytes");
    const token = bytes.subarray(0, length).toString("utf8").trim();
    if (token.length < 32 || token.length > 1024 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
      throw new Error("Login token file must contain one 32-1024 character ASCII bearer token");
    }
    return token;
  } finally { await file.close(); }
}

export async function loadExtensionSettings(home = configHome()): Promise<ExtensionSettings> {
  const path = join(home, "extension-settings.json");
  await requirePrivate(home, true);
  try {
    await requirePrivate(path, false);
    return extensionSettingsSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 1, captureToolDetails: false };
    if (error instanceof SyntaxError) throw new Error("Invalid erga extension settings JSON");
    throw error;
  }
}

export async function setToolDetailCapture(enabled: boolean, home = configHome()): Promise<void> {
  await updateExtensionSettings({ captureToolDetails: enabled }, home);
}

export async function setAutoAgents(enabled: boolean, home = configHome()): Promise<void> {
  await updateExtensionSettings({ autoAgents: enabled }, home);
}

async function updateExtensionSettings(patch: Partial<Omit<ExtensionSettings, "version">>, home: string) {
  const settings = await loadExtensionSettings(home);
  await writeSettings(home, "extension-settings", { ...settings, ...patch });
}

export async function writeSettings(home: string, name: "extension-settings" | "browser-preview", settings: object) {
  const path = join(home, `${name}.json`);
  const temporary = join(home, `.${name}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(settings)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    });
  }
}
