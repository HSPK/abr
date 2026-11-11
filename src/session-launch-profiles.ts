import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

export function sessionManagerName(nativeId: string) {
  // Managers append socket filenames beneath this name; keep below Unix socket path limits.
  return `abr-${createHash("sha256").update(nativeId).digest("hex").slice(0, 20)}`;
}

export const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const claimStart = [
  "const fs=require('node:fs'),path=require('node:path');",
  "try{const p=process.argv[1],f=fs.openSync(p,'wx',0o600);fs.writeFileSync(f,'started');fs.fsyncSync(f);fs.closeSync(f);",
  "const d=fs.openSync(path.dirname(p),'r');fs.fsyncSync(d);fs.closeSync(d);}",
  "catch{console.error('This session launch cannot be repeated.');process.exit(1);}",
].join("");

async function privateFile(path: string, value: string, mode: number) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
}

export async function launchWrapper(directory: string, nativeId: string, cwd: string, executable: string, args: string[], env: Record<string, string>) {
  const wrapper = join(directory, `${nativeId}.sh`);
  const started = join(directory, `${nativeId}.started`);
  await privateFile(wrapper, [
    "#!/bin/sh",
    `cd ${shellQuote(cwd)} || exit 1`,
    ...Object.entries(env).map(([key, value]) => `export ${key}=${shellQuote(value)}`),
    `${shellQuote(process.execPath)} -e ${shellQuote(claimStart)} ${shellQuote(started)} || exit 1`,
    `exec ${[executable, ...args].map(shellQuote).join(" ")}`,
    "",
  ].join("\n"), 0o700);
  return wrapper;
}

export async function herdrProfile(directory: string, nativeId: string, cwd: string, wrapper: string) {
  const config = join(directory, `${nativeId}.toml`);
  await privateFile(config, [
    "onboarding = false", "[terminal]", `default_shell = ${JSON.stringify(wrapper)}`,
    'shell_mode = "non_login"', `new_cwd = ${JSON.stringify(cwd)}`,
    "[session]", "resume_agents_on_restore = false",
    "[experimental]", "pane_history = false",
    "[update]", "version_check = false", "manifest_check = false",
    "[advanced]", "scrollback_limit_bytes = 131072", "",
  ].join("\n"), 0o600);
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
  return config;
}

export async function managerWrapper(directory: string, nativeId: string, executable: string, args: string[], env: Record<string, string>) {
  const path = join(directory, `${nativeId}.manager.sh`);
  await privateFile(path, ["#!/bin/sh", `exec /usr/bin/env -i ${Object.entries(env).map(([key, value]) => shellQuote(`${key}=${value}`)).join(" ")} ${[executable, ...args].map(shellQuote).join(" ")}`, ""].join("\n"), 0o700);
  return path;
}
