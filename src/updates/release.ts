import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { releaseVersion } from "../protocol/updates.js";

const run = promisify(execFile);
const repository = "HSPK/abr";
const assetName = "abr-runtime.tar.gz";
const githubRelease = z.object({
  draft: z.literal(false), prerelease: z.literal(false), tag_name: z.string().startsWith("v"),
  assets: z.array(z.object({ name: z.string(), digest: z.string().nullish(), size: z.number() })),
});
const asset = z.object({
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/), size: z.number().int().positive().max(32 * 1024 * 1024),
});

export function parseRelease(input: unknown) {
  const release = githubRelease.safeParse(input);
  if (!release.success) throw new Error("Invalid stable GitHub release.");
  const version = releaseVersion.safeParse(release.data.tag_name.slice(1));
  const file = asset.safeParse(release.data.assets.find(item => item.name === assetName));
  if (!version.success || !file.success) throw new Error("Release version or verified runtime is missing.");
  return { version: version.data, ...file.data };
}
export type Release = ReturnType<typeof parseRelease>;

export async function latestRelease() {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    signal: AbortSignal.timeout(8000), redirect: "error", headers: { accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`GitHub release check failed (HTTP ${response.status}).`);
  return parseRelease(await response.json());
}

export async function verifiedArchive(release: Release, response: Response) {
  if (!response.ok || !response.body) throw new Error(`Runtime download failed (HTTP ${response.status}).`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const hash = createHash("sha256");
  const reader = response.body.getReader();
  while (true) {
    const { value: chunk, done } = await reader.read();
    if (done) break;
    size += chunk.length;
    if (size > release.size) {
      await reader.cancel();
      throw new Error("Runtime exceeds expected size.");
    }
    hash.update(chunk);
    chunks.push(chunk);
  }
  if (size !== release.size || `sha256:${hash.digest("hex")}` !== release.digest) {
    throw new Error("Runtime checksum mismatch.");
  }
  return Buffer.concat(chunks);
}

export async function unpackRuntime(home: string, release: Release) {
  const root = join(home, "releases");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const cwd = await mkdtemp(join(root, `v${release.version}-`));
  const archive = join(cwd, assetName);
  try {
    const response = await fetch(`https://github.com/${repository}/releases/download/v${release.version}/${assetName}`,
      { signal: AbortSignal.timeout(60000) });
    await writeFile(archive, await verifiedArchive(release, response));
    await run("tar", ["--no-same-owner", "-xzf", archive], { cwd, timeout: 15000 });
    await unlink(archive);
    const env = { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: process.env.HOME };
    await run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd, timeout: 180000, env });
    const installed = await run(process.execPath, ["dist/cli.js", "--version"], { cwd, timeout: 10000, env });
    if (installed.stdout.trim() !== release.version) throw new Error("Installed runtime version mismatch.");
    return cwd;
  } catch (error) {
    await rm(cwd, { recursive: true, force: true });
    throw error;
  }
}
