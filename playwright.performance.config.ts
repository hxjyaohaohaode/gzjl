import { defineConfig } from "@playwright/test";
import base from "./playwright.config.js";
const origin = new URL(process.env.PLAYWRIGHT_PERF_ORIGIN ?? "http://127.0.0.1:5173");
export default defineConfig({
  testDir: "./tests/performance", timeout: 90000, workers: 2, retries: 0,
  outputDir: "test-results/performance", reporter: "list",
  use: { baseURL: origin.origin, navigationTimeout: 42000, actionTimeout: 20000 },
  projects: (base.projects ?? []).map((p, i) => ({
    name: p.name ?? (i ? "mobile" : "desktop"), use: { ...p.use, viewport: i ? { width: 390, height: 844 } : { width: 1440, height: 900 } },
  })),
});
