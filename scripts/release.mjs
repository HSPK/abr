import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { updateArchiveName, webEntries } from "../dist/updates/release.js";
import manifest from "../package.json" with { type: "json" };

const repo = "HSPK/erga";
const tag = `v${manifest.version}`;
const archive = "dist/erga-runtime.tar.gz";
const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8" }).trim();
const publish = process.argv.includes("--publish");
const commit = run("git", "rev-parse", "HEAD");
if (publish) {
  if (run("git", "status", "--porcelain") || run("gh", "api", `repos/${repo}/commits/main`, "--jq", ".sha") !== commit) {
    throw new Error("Commit changes and push this exact revision to main first.");
  }
  const last = run("gh", "release", "list", "--repo", repo, "--exclude-drafts", "--exclude-pre-releases",
    "--limit", "1", "--json", "tagName", "--jq", ".[0].tagName // empty");
  if (last && !(await import("../dist/protocol/updates.js")).newer(manifest.version, last.slice(1))) {
    throw new Error("Run npm run release:version before each formal deployment.");
  }
}
const files = run("git", "ls-files", "src", "extensions/copilot", "extensions/claude", "web/assets").split("\n")
  .filter(path => !path.startsWith("src/") || path.endsWith(".ts") && !path.endsWith(".d.ts"))
  .map(path => path.replace(/^src\/(.*)\.ts$/, "dist/$1.js"));
const common = ["LICENSE", "package.json", "package-lock.json", "docs/skills/erga/SKILL.md", "docs/session-context/AGENTS.md",
  "docs/claude-code.md", "docs/codex.md", "docs/teams-bridge.md", "docs/teams-manifest.json",
  "web/manifest.webmanifest", "web/terminal-surface.html", "web/file-preview-surface.html", "web/interactive-preview-surface.html", ...files];
function pack(path, web) {
  run("tar", "-czf", path, ...common, ...web);
  const bytes = readFileSync(path);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  console.log(`${tag} ${commit}  ${digest}  ${bytes.length} bytes  ${path}`);
  return digest;
}
const digest = pack(archive, ["dist/web"]);
const update = `dist/${await updateArchiveName("dist/web/assets", digest)}`;
pack(update, [...readdirSync("dist/web").filter(name => name !== "assets").map(name => `dist/web/${name}`),
  ...webEntries.map(name => `dist/web/assets/${name}`)]);
for (const name of readdirSync("dist")) {
  if (/^erga-update-[0-9a-f]{64}\.tar\.gz$/.test(name) && `dist/${name}` !== update) unlinkSync(`dist/${name}`);
}
if (publish) {
  const notes = process.env.ERGA_RELEASE_NOTES ?? process.env.ABR_RELEASE_NOTES;
  console.log(run("gh", "release", "create", tag, archive, `${update}#Automatic update (requires matching local Web assets)`,
    "--repo", repo, "--target", commit, "--title", `erga ${tag}`,
    "--latest", ...(notes ? ["--notes", notes] : ["--generate-notes"])));
}
