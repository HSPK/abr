import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { checkComponent, checkComponentStyles } from "./component-rules.mjs";

const violations = [];
const entrypoints = new Set(["cli.ts", "client.ts", "daemon.ts", "protocol.ts", "server.ts"]);
for (const entry of await readdir("src", { withFileTypes: true })) {
  if (entry.isDirectory() && entry.name === "test") {
    violations.push("src/test: keep tests under test/, separate from production sources");
  }
  if (entry.isFile() && entry.name.endsWith(".ts") && !entrypoints.has(entry.name)) {
    violations.push(`src/${entry.name}: place implementations in their architecture directory`);
  }
}
async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await inspect(path);
    else if ([".js", ".jsx", ".mjs", ".cjs"].includes(extname(path))) violations.push(`${path}: use TypeScript`);
    else if ([".ts", ".tsx", ".css", ".html"].includes(extname(path))) {
      const text = await readFile(path, "utf8");
      const lines = text.split("\n").length - Number(text.endsWith("\n"));
      if (lines > 800) violations.push(`${path}: ${lines} lines exceeds 800`);
      if (!path.startsWith(join("web", "src") + sep)) continue;
      const file = relative("web/src", path).split(sep).join("/");
      const report = message => violations.push(`${path}: ${message}`);
      if (file.endsWith(".ts") || file.endsWith(".tsx")) checkComponent(file, text, report);
      if (file.endsWith(".css")) checkComponentStyles(file, text, report);
    }
  }
}
await inspect("web");
if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else console.log("Architecture: stable entrypoints, shared UI boundaries and component ownership, frontend within 800 lines.");
