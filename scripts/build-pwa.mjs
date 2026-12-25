import { build } from "vite";
import { fileURLToPath } from "node:url";

await build({
  configFile: false, logLevel: "warn",
  build: {
    outDir: "dist/web", emptyOutDir: false, target: "es2022",
    lib: { entry: fileURLToPath(new URL("../web/service-worker.ts", import.meta.url)), formats: ["iife"], name: "ErgaWorker", fileName: () => "sw.js" },
    rolldownOptions: { output: { codeSplitting: false } },
  },
});
console.log("PWA worker built.");
