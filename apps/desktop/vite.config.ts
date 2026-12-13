import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { daemonProxy } from "./daemon-proxy.ts";

const DEV_PORT = 1420;
const PREVIEW_PORT = 4173;

// Tauri expects a fixed dev port and must not clear the terminal (it prints Rust errors there).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Generated protocol types/routes, consumed from source (no workspace install needed).
      "@ccx/protocol": fileURLToPath(new URL("../../packages/protocol/src/index.ts", import.meta.url)),
    },
  },
  clearScreen: false,
  server: {
    port: DEV_PORT,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
    proxy: daemonProxy([DEV_PORT]),
  },
  preview: { port: PREVIEW_PORT, strictPort: true, proxy: daemonProxy([PREVIEW_PORT]) },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 1024,
  },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
