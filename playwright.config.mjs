import { defineConfig } from "@playwright/test";

const fixtureOrigin = `http://127.0.0.1:${process.env.ERGA_BROWSER_PORT ?? process.env.ABR_BROWSER_PORT ?? 18789}`;

export default defineConfig({
  testDir: "./test/browser",
  testMatch: "**/*.spec.mjs",
  timeout: 30000,
  expect: { timeout: 8000 },
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  outputDir: "test-results",
  use: {
    baseURL: fixtureOrigin,
    viewport: { width: 1440, height: 1000 },
    colorScheme: "light",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "npm run build && node test/browser/server.mjs",
    url: `${fixtureOrigin}/health`,
    reuseExistingServer: false,
    timeout: 120000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
