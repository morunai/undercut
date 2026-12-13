import { defineConfig } from "@playwright/test";

/**
 * GUI e2e against the REAL daemon and the REAL claude (e2e/live.spec.ts, docs/acceptance/desktop.md):
 *
 *   CCX_LIVE_E2E=1 bunx playwright test -c e2e/live.config.ts
 *
 * The spec starts its own sandbox (daemon, tmux server, Vite dev in live mode) and stops it afterwards, so there is
 * no webServer here.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "live.spec.ts",
  outputDir: "../test-results/live",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  timeout: 15 * 60_000,
  use: {
    baseURL: "http://localhost:1420",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
    channel: "chrome",
    trace: "retain-on-failure",
    actionTimeout: 15_000,
  },
});
