import { build } from "vite";
import { fileURLToPath } from "node:url";

// The server serves fixed entry URLs, not shared chunks between the two editors.
await build({
  configFile: false,
  logLevel: "warn",
  build: {
    outDir: "dist/web/assets",
    emptyOutDir: false,
    target: "es2022",
    rolldownOptions: {
      input: fileURLToPath(new URL("../web/src/features/machines/source-view.ts", import.meta.url)),
      preserveEntrySignatures: "strict",
      output: { entryFileNames: "source-view.js", codeSplitting: false },
    },
  },
});
