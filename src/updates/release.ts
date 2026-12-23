import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { releaseVersion } from "../protocol/updates.js";

const run = promisify(execFile);
const repository = "HSPK/erga";
const assetName = "erga-runtime.tar.gz";
export const preparationTimeoutMs = 300000;
const githubRelease = z.object({
  draft: z.literal(false), prerelease: z.literal(false), tag_name: z.string().startsWith("v"),
  assets: z.array(z.object({ name: z.string(), digest: z.string().nullish(), size: z.number() })),
});
const asset = z.object({
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/), size: z.number().int().positive().max(32 * 1024 * 1024),
});
const updateAsset = asset.extend({ name: z.string().regex(/^erga-update-[0-9a-f]{64}\.tar\.gz$/) });

export const webEntries = ["app.js", "index.css"];

// The compact archive is valid for exactly one set of omitted bytes and one full release.
export async function updateArchiveName(source: string, digest: string, stage?: { directory: string; managed: boolean }) {
  const names = (await readdir(source)).filter(name => !webEntries.includes(name)).sort();
  if (!names.length || names.length > 512) throw new Error("Unexpected Web asset count.");
  const key = createHash("sha256").update(digest);
  let total = 0;
  if (stage) await mkdir(stage.directory, { recursive: true });
  for (const name of names) {
    const path = join(source, name);
    // Only immutable managed installs may share inodes. Hash the staged inode,
    // not a path that might have been replaced between reading and linking.
    const target = stage && join(stage.directory, name);
    if (target && stage.managed) await link(path, target);
    const input = target && stage.managed ? target : path;
    const info = await lstat(input);
    total += info.size;
    if (!info.isFile() || total > 64 * 1024 * 1024) throw new Error("Unexpected Web asset.");
    const bytes = await readFile(input);
    key.update(JSON.stringify([name, createHash("sha256").update(bytes).digest("hex")]));
    if (target && !stage.managed) await writeFile(target, bytes, { flag: "wx" });
  }
  return `erga-update-${key.digest("hex")}.tar.gz`;
}

export function parseRelease(input: unknown) {
  const release = githubRelease.safeParse(input);
  if (!release.success) throw new Error("Invalid stable GitHub release.");
  const version = releaseVersion.safeParse(release.data.tag_name.slice(1));
  const file = asset.safeParse(release.data.assets.find(item => item.name === assetName));
  if (!version.success || !file.success) throw new Error("Release version or verified runtime is missing.");
  const update = updateAsset.safeParse(release.data.assets.find(item => item.name.startsWith("erga-update-")));
  return { version: version.data, ...file.data,
    ...(update.success && update.data.size < file.data.size && { update: update.data }) };
}
export type Release = ReturnType<typeof parseRelease>;

async function githubRead<T>(stage: string, timeouts: [number, number], request: (signal: AbortSignal) => Promise<Response>,
  read: (response: Response) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(timeouts[attempt ? 1 : 0]);
    try {
      const response = await request(signal);
      if (attempt || ![502, 503, 504].includes(response.status)) return await read(response);
      await response.body?.cancel();
    } catch (cause) {
      const timeout = signal.aborted || cause instanceof Error && cause.name === "TimeoutError";
      const network = cause instanceof TypeError && cause.cause instanceof Error && "code" in cause.cause &&
        ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(String(cause.cause.code));
      if (!timeout && !network) throw cause;
      if (attempt) throw new Error(timeout ? `${stage} timed out after two attempts.`
        : `${stage} interrupted twice. Check the network connection.`, { cause });
    }
    await delay(500);
  }
}

export function latestRelease() {
  return githubRead("GitHub release check", [8000, 8000],
    signal => fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
      signal, redirect: "error", headers: { accept: "application/vnd.github+json" },
    }), async response => {
      if (!response.ok) throw new Error(`GitHub release check failed (HTTP ${response.status}).`);
      return parseRelease(await response.json());
    });
}

export async function verifiedArchive(release: Release, response: Response) {
  if (!response.ok || !response.body) throw new Error(`Runtime download failed (HTTP ${response.status}).`);
  const bytes = Buffer.allocUnsafe(release.size);
  let size = 0;
  const hash = createHash("sha256");
  const reader = response.body.getReader();
  while (true) {
    const { value: chunk, done } = await reader.read();
    if (done) break;
    if (size + chunk.length > release.size) {
      await reader.cancel();
      throw new Error("Runtime exceeds expected size.");
    }
    hash.update(chunk);
    bytes.set(chunk, size);
    size += chunk.length;
  }
  if (size !== release.size || `sha256:${hash.digest("hex")}` !== release.digest) {
    throw new Error("Runtime checksum mismatch.");
  }
  return bytes;
}

class MissingUpdateArchive extends Error {}

export function downloadRuntime(release: Release, compact = false) {
  const update = compact ? release.update : undefined;
  const url = `https://github.com/${repository}/releases/download/v${release.version}/${update?.name ?? assetName}`;
  // A retry starts from byte zero with a new hash, never a partial archive.
  return githubRead("Runtime download", [60000, 90000], signal => fetch(url, { signal }), async response => {
    if (update && (response.status === 404 || response.status === 410)) {
      await response.body?.cancel();
      throw new MissingUpdateArchive();
    }
    return verifiedArchive(update ? { version: release.version, ...update } : release, response);
  });
}

const prepared = z.object({
  directory: z.string().regex(/^v\d+\.\d+\.\d+-[a-zA-Z0-9]+$/),
  digest: asset.shape.digest, environment: z.string(), dependencies: z.string(),
});
type Prepared = z.infer<typeof prepared>;
const environment = `${process.platform}-${process.arch}-${process.version}-${process.versions.modules}`;

async function lastPrepared(root: string) {
  try {
    const entry = prepared.parse(JSON.parse(await readFile(join(root, ".prepared.json"), "utf8")));
    if (entry.environment !== environment) return;
    const path = join(root, entry.directory);
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) return;
    if ((await lstat(join(path, "dist/cli.js"))).isFile() && (await lstat(join(path, "node_modules"))).isDirectory()) return entry;
  } catch { /* A missing or incomplete cache is a cold install. */ }
}

async function dependencyKey(cwd: string) {
  const hash = createHash("sha256");
  for (const file of ["package.json", "package-lock.json"]) {
    const manifest = JSON.parse(await readFile(join(cwd, file), "utf8"));
    // A patch release changes the root version, not the resolved dependency versions.
    delete manifest.version;
    if (manifest.packages?.[""]) delete manifest.packages[""].version;
    hash.update(JSON.stringify(manifest));
  }
  return hash.digest("hex");
}

async function stageDownload(cwd: string, release: Release, previous?: Prepared) {
  const update = release.update;
  if (update) {
    const directory = join(cwd, "dist/web/assets");
    const source = previous ? join(dirname(cwd), previous.directory, "dist/web/assets") : join(import.meta.dirname, "../web/assets");
    const name = await updateArchiveName(source, release.digest, { directory, managed: !!previous }).catch(() => null);
    if (name === update.name) {
      try {
        return await downloadRuntime(release, true);
      } catch (error) {
        if (!(error instanceof MissingUpdateArchive)) throw error;
      }
    }
    // Never overlay a full archive on files linked to the previous installation.
    await rm(directory, { recursive: true, force: true });
  }
  return downloadRuntime(release);
}

async function install(root: string, release: Release, deadline: number, previous?: Prepared) {
  const cwd = await mkdtemp(join(root, `v${release.version}-`));
  const archive = join(cwd, assetName);
  let stage = "Runtime download";
  try {
    const bytes = await stageDownload(cwd, release, previous);
    stage = "Runtime extraction";
    await writeFile(archive, bytes);
    await run("tar", ["--no-same-owner", "-xzf", archive], { cwd, timeout: 15000 });
    await unlink(archive);
    const env = { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: process.env.HOME };
    stage = "Dependency installation";
    const dependencies = await dependencyKey(cwd);
    // Leave time for the version check and reply within the coordinator's preparation window.
    const remaining = () => {
      const timeout = Math.min(180000, Math.floor(deadline - performance.now() - 20000));
      if (timeout <= 0) throw new Error("Preparation timed out before dependency installation.");
      return timeout;
    };
    const modules = join(cwd, "node_modules");
    // Hard links survive removal of the previous release. Never run npm on a linked tree.
    const linked = previous?.dependencies === dependencies && await run("cp",
      ["-al", "--", join(root, previous.directory, "node_modules"), modules], { cwd, timeout: remaining(), env })
      .then(() => true, async () => {
        await rm(modules, { recursive: true, force: true });
        return false;
      });
    if (!linked) {
      await run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--prefer-offline", "--no-update-notifier"],
        { cwd, timeout: remaining(), env });
      if (process.platform === "linux") {
        const prebuilds = join(modules, "node-pty", "prebuilds");
        for (const target of ["darwin-arm64", "darwin-x64", "win32-arm64", "win32-x64"]) {
          await rm(join(prebuilds, target), { recursive: true, force: true });
        }
      }
    }
    stage = "Installed runtime check";
    const installed = await run(process.execPath, ["dist/cli.js", "--version"], { cwd, timeout: 10000, env });
    if (installed.stdout.trim() !== release.version) throw new Error("Installed runtime version mismatch.");
    return { directory: basename(cwd), digest: release.digest, environment, dependencies };
  } catch (error) {
    await rm(cwd, { recursive: true, force: true });
    if (error instanceof Error && "code" in error) {
      const reason = "killed" in error && error.killed ? "timed out" : "failed";
      throw new Error(`${stage} ${reason}. Check the service log.`, { cause: error });
    }
    throw error;
  }
}

// flock locks the open file description shared with the child. Closing the
// parent's descriptor (including on a crash) releases it without a stale lock.
function lockDirectory(fd: number, deadline: number) {
  const seconds = Math.floor((deadline - performance.now()) / 1000) - 2;
  if (seconds <= 0) throw new Error("Preparation timed out.");
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn("flock", ["-w", String(seconds), "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
    child.once("error", () => resolve(false));
    child.once("exit", code => {
      if (code === 1) reject(new Error("Timed out waiting for another update."));
      else resolve(code === 0);
    });
  });
}

export async function unpackRuntime(home: string, release: Release, deadline: number) {
  const root = resolve(home, "releases");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const handle = await open(root, "r");
  try {
    const info = await handle.stat();
    const shared = process.platform === "linux" && info.uid === process.getuid?.() && !(info.mode & 0o077) &&
      await lockDirectory(handle.fd, deadline);
    const previous = shared ? await lastPrepared(root) : undefined;
    if (previous?.digest === release.digest && previous.directory.startsWith(`v${release.version}-`)) {
      return join(root, previous.directory);
    }
    const entry = await install(root, release, deadline, previous);
    const directory = join(root, entry.directory);
    if (shared) {
      const receipt = join(directory, ".prepared.json");
      await writeFile(receipt, JSON.stringify(entry), { mode: 0o600, flag: "wx" });
      await rename(receipt, join(root, ".prepared.json"));
    }
    return directory;
  } finally {
    await handle.close();
  }
}
