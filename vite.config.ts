import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

const backend = process.env.ABR_DEV_SERVER ?? "http://127.0.0.1:7789";

export default defineConfig({
  root: "web",
  plugins: [solid({ hot: false })],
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
      output: {
        entryFileNames: "assets/app.js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: "assets/[name][extname]",
        codeSplitting: true,
      },
    },
  },
});
