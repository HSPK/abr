import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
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
  server: endpointSchema,
});
export type Config = z.infer<typeof configSchema>;
const extensionSettingsSchema = z.object({ version: z.literal(1), captureToolDetails: z.boolean() });
export type ExtensionSettings = z.infer<typeof extensionSettingsSchema>;

export function configHome(): string {
  return process.env.ABR_HOME ?? join(homedir(), ".config", "abr");
}

export async function loadConfig(home = configHome()): Promise<Config> {
  try {
    const path = join(home, "config.json");
    await requirePrivate(path, false);
    await requirePrivate(home, true);
    return configSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("abr is not initialized. Run `abr init` first.");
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
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error(`Invalid abr ${directory ? "directory" : "configuration file"}: ${path}`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(`abr credentials require private permissions: ${path} (use ${directory ? "0700" : "0600"})`);
  }
  if (process.getuid && info.uid !== process.getuid()) throw new Error(`abr configuration must be owned by the current user: ${path}`);
}

export function endpointUrl(endpoint: { host: string; port: number }): string {
  const host = endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host;
  return `http://${host}:${endpoint.port}`;
}

export async function readTokenFile(path: string): Promise<string> {
  await requirePrivate(path, false);
  const token = (await readFile(path, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Token file must contain a 64-character abr hexadecimal token");
  return token;
}

export async function loadExtensionSettings(home = configHome()): Promise<ExtensionSettings> {
  const path = join(home, "extension-settings.json");
  await requirePrivate(home, true);
  try {
    await requirePrivate(path, false);
    return extensionSettingsSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 1, captureToolDetails: false };
    if (error instanceof SyntaxError) throw new Error("Invalid abr extension settings JSON");
    throw error;
  }
}

export async function setToolDetailCapture(enabled: boolean, home = configHome()): Promise<void> {
  await loadExtensionSettings(home);
  const path = join(home, "extension-settings.json");
  const temporary = join(home, `.extension-settings-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify({ version: 1, captureToolDetails: enabled })}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    });
  }
}
