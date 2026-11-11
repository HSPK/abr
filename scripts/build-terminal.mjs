import { build } from "vite";
import { fileURLToPath } from "node:url";

await build({
  configFile: false,
  logLevel: "warn",
  build: {
    outDir: "dist/web/assets",
    emptyOutDir: false,
    target: "es2022",
    cssCodeSplit: false,
    lib: {
      entry: fileURLToPath(new URL("../web/src/features/machines/terminal-surface.ts", import.meta.url)),
      formats: ["es"],
      fileName: () => "terminal-runtime.js",
      cssFileName: "terminal-surface",
    },
    rolldownOptions: { output: { codeSplitting: false } },
  },
});
console.log("Terminal surface built.");
