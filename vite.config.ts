import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import solid from "vite-plugin-solid";
import manifest from "./package.json" with { type: "json" };

const backend = process.env.ABR_DEV_SERVER ?? "http://127.0.0.1:7789";
const buildTime = new Date();

export default defineConfig({
  root: "web",
  define: {
    __ABR_WEB_BUILD__: JSON.stringify({ version: manifest.version, builtAt: buildTime.toISOString() }),
  },
  experimental: {
    // Already-installed workers cache the exact URL; a fresh HTML navigation must select the new bundle immediately.
    renderBuiltUrl(filename, { hostType }) {
      if (hostType === "html" && filename === "assets/manifest.webmanifest") return "/manifest.webmanifest";
      if (hostType === "html" && /\.(js|css)$/.test(filename)) return `/${filename}?build=${buildTime.getTime()}`;
    },
  },
  plugins: [
    solid({ hot: false }),
    {
      name: "abr-preserve-manifest-href",
      transformIndexHtml(html) {
        return html.replace(/(<link\b[^>]*\brel=["']manifest["'][^>]*\bhref=["'])[^"']+(["'])/i, "$1/manifest.webmanifest$2");
      },
    },
  ],
  publicDir: false,
  server: {
    proxy: {
      "/api": backend,
      "/sw.js": backend,
      "/manifest.webmanifest": backend,
      "/local-report": backend,
      "/bridge/browser": { target: backend, ws: true },
      "/bridge/machine-terminal": { target: backend, ws: true },
      "/fonts": backend,
    },
  },
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    target: "es2022",
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: {
        index: fileURLToPath(new URL("./web/index.html", import.meta.url)),
        "source-view": fileURLToPath(new URL("./web/src/features/machines/source-view.ts", import.meta.url)),
      },
      preserveEntrySignatures: "exports-only",
      output: {
        entryFileNames: chunk => chunk.name === "source-view" ? "assets/source-view.js" : "assets/app.js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: "assets/[name][extname]",
        codeSplitting: true,
      },
    },
  },
});
