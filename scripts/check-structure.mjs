import { readdir, readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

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
      if (path.startsWith(join("web", "src", "components") + sep) && [".ts", ".tsx"].includes(extname(path))) {
        const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
        for (const statement of source.statements) {
          if ((!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) ||
              !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
          const target = statement.moduleSpecifier.text;
          if (!target.startsWith(".")) continue;
          const destination = relative(resolve("web/src/features"), resolve(dirname(path), target));
          if (destination !== ".." && !destination.startsWith(`..${sep}`) && !isAbsolute(destination)) {
            violations.push(`${path}: shared components must not import feature code (${target})`);
          }
        }
      }
    }
  }
}
await inspect("web");
if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else console.log("Architecture: stable backend entrypoints, feature-independent UI components, TypeScript frontend within 800 lines.");
