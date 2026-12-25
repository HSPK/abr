import { defineConfig } from "vite";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import solid from "vite-plugin-solid";
import manifest from "./package.json" with { type: "json" };

const backend = process.env.ERGA_DEV_SERVER ?? process.env.ABR_DEV_SERVER ?? "http://127.0.0.1:7789";
const buildTime = new Date();
function gitVersion() {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  try {
    const dirty = Boolean(git("status", "--porcelain", "--untracked-files=normal"));
    const commit = git("log", "-1", "--format=%h");
    return `${commit}${dirty ? "-dirty" : ""}`;
  } catch {
    // Source archives and release packages may not include a Git checkout.
    return undefined;
  }
}

export default defineConfig({
  root: "web",
  define: {
    __ERGA_WEB_BUILD__: JSON.stringify({ version: manifest.version, git: gitVersion(), builtAt: buildTime.toISOString() }),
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
      name: "erga-preserve-manifest-href",
      transformIndexHtml(html) {
        return html.replace(/(<link\b[^>]*\brel=["']manifest["'][^>]*\bhref=["'])[^"']+(["'])/i, "$1/manifest.webmanifest$2");
      },
    },
  ],
  publicDir: false,
  worker: {
    format: "es",
    rolldownOptions: {
      output: { entryFileNames: "assets/[name].js", assetFileNames: "assets/[name][extname]", codeSplitting: false },
    },
  },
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
      input: { index: fileURLToPath(new URL("./web/index.html", import.meta.url)) },
      preserveEntrySignatures: "exports-only",
      output: {
        entryFileNames: "assets/app.js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: "assets/[name][extname]",
        codeSplitting: true,
      },
    },
  },
});
