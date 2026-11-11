import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";

const violations = [];
async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await inspect(path);
    else if ([".js", ".jsx", ".mjs", ".cjs"].includes(extname(path))) violations.push(`${path}: use TypeScript`);
    else if ([".ts", ".tsx", ".css", ".html"].includes(extname(path))) {
      const text = await readFile(path, "utf8");
      const lines = text.split("\n").length - Number(text.endsWith("\n"));
      if (lines > 800) violations.push(`${path}: ${lines} lines exceeds 800`);
    }
  }
}
await inspect("web");
if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else console.log("Frontend structure: TypeScript sources, all files within 800 lines.");
