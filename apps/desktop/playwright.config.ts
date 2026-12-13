import { defineConfig } from "@playwright/test";

// Screenshots of the web build (vite preview) against the mock daemon. SPEC §10: UI PRs attach these.
export default defineConfig({
  testDir: "e2e",
  outputDir: "test-results",
  fullyParallel: false,
  reporter: "list",
  use: {
    baseURL: "http://localhost:4173",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
    // System Chrome: avoids a separate Playwright browser download.
    channel: "chrome",
  },
  webServer: {
    command: "bun run build && bun run preview",
    url: "http://localhost:4173",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
