import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readlink, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { requirePrivate } from "../shared/config.js";

const files = [".claude-plugin/plugin.json", "hooks/hooks.json", "hooks/register.ts"];

function fingerprint(contents: Buffer[]) {
  const hash = createHash("sha256");
  contents.forEach((bytes, i) => hash.update(`${files[i]}:${bytes.length}:`).update(bytes));
  return hash.digest("hex");
}

// Link only immutable copies in erga's private home, never a mutable checkout.
export async function manageClaudeMod(home: string, enabled: boolean, config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")) {
  const root = resolve(home, "claude-mod");
  const skills = resolve(config, "skills");
  const path = join(skills, "erga");
  const previous = await readlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    if (error.code === "EINVAL") return null;
    throw error;
  });
  if (previous === null || previous && (dirname(previous) !== root || !/^[a-f0-9]{64}$/.test(basename(previous)))) {
    if (!enabled) return;
    throw new Error(`Existing Claude skill left unchanged: ${path}`);
  }
  if (!enabled) {
    if (previous) await unlink(path);
    return;
  }
  const contents = await Promise.all(files.map(file => readFile(new URL(`../../extensions/claude/${file}`, import.meta.url))));
  const directory = join(root, fingerprint(contents));
  await mkdir(root, { recursive: true, mode: 0o700 });
  await requirePrivate(root, true);
  if (!(await lstat(root)).isDirectory()) throw new Error("Unexpected Claude Mod directory link");
  await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(directory)).isDirectory()) throw new Error("Unexpected Claude Mod version link");
  for (const [index, file] of files.entries()) {
    const target = join(directory, file);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (!(await lstat(dirname(target))).isDirectory()) throw new Error("Unexpected Claude Mod subdirectory link");
    try { await writeFile(target, contents[index]!, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await lstat(target)).isFile() ||
          !(await readFile(target)).equals(contents[index]!)) throw new Error(`Cannot verify Claude Mod file: ${target}`);
    }
  }
  if (directory === previous) return;
  await mkdir(skills, { recursive: true, mode: 0o700 });
  if (!previous) return symlink(directory, path, "dir");
  const temporary = join(skills, `.erga-${randomUUID()}`);
  await symlink(directory, temporary, "dir");
  try {
    if (await readlink(path) !== previous) throw new Error("Claude skill changed during update");
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
}
