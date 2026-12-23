import { constants, existsSync } from "node:fs";
import { link, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { version } from "../shared/version.js";
import { extensionVersionSchema } from "../protocol.js";

export interface ExtensionOptions {
  scope?: "user" | "project";
  projectDir?: string;
  force?: boolean;
}

const managedFiles = ["version.json", "config-home.mjs", "message-content.mjs", "message-images.mjs", "citations.mjs", "image-input.mjs", "tool-details.mjs", "event-data.mjs", "input.mjs", "host-lifecycle.mjs", "message-controls.mjs", "interactions.mjs", "interaction-reads.mjs", "context-inspection.mjs", "environment-inspection.mjs", "session-inspection.mjs", "runtime.mjs", "extension.mjs"] as const;

function source(name: string): URL {
  return new URL(`../../extensions/copilot/${name}`, import.meta.url);
}

function extensionPath(options: ExtensionOptions): string {
  if (options.scope !== undefined && options.scope !== "user" && options.scope !== "project") {
    throw new Error("Extension scope must be user or project");
  }
  const home = options.scope === "project" ? join(resolve(options.projectDir ?? process.cwd()), ".github")
    : process.env.COPILOT_HOME ?? join(homedir(), ".copilot");
  if (!home.trim()) throw new Error("COPILOT_HOME must not be empty");
  const root = join(resolve(home), "extensions");
  // Installing a second copy would register each Copilot session twice.
  const legacy = join(root, "abr", "extension.mjs");
  return existsSync(legacy) ? legacy : join(root, "erga", "extension.mjs");
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function installedContents(path: string): Promise<Buffer | undefined> {
  try {
    if (!(await lstat(dirname(path))).isDirectory()) throw new Error(`Refusing a linked extension directory: ${dirname(path)}`);
    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`Refusing a non-regular extension file: ${path}`);
    return await readFile(path);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

export async function installExtension(options: ExtensionOptions = {}): Promise<string> {
  const path = extensionPath(options);
  const directory = dirname(path);
  const files = await Promise.all(managedFiles.map(async (name) => {
    const target = join(directory, name);
    const contents = await readFile(source(name));
    const previous = await installedContents(target);
    if (previous && !previous.equals(contents) && !options.force) {
      throw new Error(`Extension differs from erga's bundled version: ${target}; use --force to replace it`);
    }
    return { path: target, contents, unchanged: previous?.equals(contents) ?? false };
  }));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Refusing a linked extension directory: ${directory}`);
  for (const file of files) {
    if (!file.unchanged) await installFile(file.path, file.contents, options.force ?? false);
  }
  return path;
}

async function installFile(path: string, contents: Buffer, force: boolean): Promise<void> {
  const directory = dirname(path);
  const temporary = join(directory, `.extension-${randomUUID()}.tmp`);
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    if (force) {
      await installedContents(path);
      await rename(temporary, path);
    } else {
      try {
        await link(temporary, path);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST") ||
            !(await installedContents(path))?.equals(contents)) throw error;
      }
    }
  } finally {
    await unlink(temporary).catch((error: unknown) => { if (!missing(error)) throw error; });
  }
}

export async function extensionStatus(options: ExtensionOptions = {}) {
  const path = extensionPath(options);
  const [contents, bundled] = await Promise.all([
    Promise.all(managedFiles.map(name => installedContents(join(dirname(path), name)))),
    Promise.all(managedFiles.map(name => readFile(source(name)))),
  ]);
  const fingerprint = (files: Buffer[]) => {
    const hash = createHash("sha256").update("abr-extension-bundle-v1");
    files.forEach((file, index) => hash.update(`\0${managedFiles[index]}\0${file.length}\0`).update(file));
    return hash.digest("hex");
  };
  const files = contents.filter((file): file is Buffer => file !== undefined);
  const installed = files.length === managedFiles.length;
  const installedFingerprint = installed ? fingerprint(files) : null;
  const bundledFingerprint = fingerprint(bundled);
  const upToDate = installedFingerprint === bundledFingerprint;
  const manifestVersion = (file: Buffer): string => {
    const manifest: unknown = JSON.parse(file.toString("utf8"));
    if (!manifest || typeof manifest !== "object" || !("version" in manifest)) throw new Error("Missing extension version");
    return extensionVersionSchema.parse(manifest.version);
  };
  const bundledVersion = manifestVersion(bundled[0]!);
  let installedVersion: string | null = null;
  let versionError: string | null = null;
  if (contents[0]) {
    try { installedVersion = manifestVersion(contents[0]); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      versionError = "Installed version.json is invalid; update the extension to restore its version metadata.";
    }
  }
  return { path, installed, abrVersion: version, bundledVersion, installedVersion, versionError,
    upToDate, bundledFingerprint, installedFingerprint,
    missingFiles: managedFiles.filter((_name, index) => contents[index] === undefined) };
}

export async function removeExtension(options: ExtensionOptions = {}): Promise<void> {
  const path = extensionPath(options);
  const paths: string[] = [];
  for (const name of managedFiles) {
    const target = join(dirname(path), name);
    const contents = await installedContents(target);
    if (!contents) continue;
    if (!options.force && !contents.equals(await readFile(source(name)))) {
      throw new Error(`Extension has local changes: ${target}; use --force to remove it`);
    }
    paths.push(target);
  }
  for (const target of paths.reverse()) {
    await unlink(target).catch((error: unknown) => { if (!missing(error)) throw error; });
  }
}
