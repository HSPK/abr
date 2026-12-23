import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import manifest from "../package.json" with { type: "json" };

const repo = "HSPK/abr";
const tag = `v${manifest.version}`;
const archive = "dist/abr-runtime.tar.gz";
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
const files = run("git", "ls-files", "src", "extensions/copilot", "web/assets").split("\n")
  .filter(path => !path.startsWith("src/") || path.endsWith(".ts") && !path.endsWith(".d.ts"))
  .map(path => path.replace(/^src\/(.*)\.ts$/, "dist/$1.js"));
run("tar", "-czf", archive, "package.json", "package-lock.json", "docs/skills/abr/SKILL.md", "docs/session-context/AGENTS.md", "dist/web", "web/manifest.webmanifest",
  "web/terminal-surface.html", "web/file-preview-surface.html", ...files);
const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
console.log(`${tag} ${commit}  sha256:${digest}  ${archive}`);
if (publish) {
  const notes = process.env.ABR_RELEASE_NOTES;
  console.log(run("gh", "release", "create", tag, archive, "--repo", repo, "--target", commit, "--title", `abr ${tag}`,
    "--latest", ...(notes ? ["--notes", notes] : ["--generate-notes"])));
}
