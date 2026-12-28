import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config.js";

// Run separately from CI's Chromium-only installation on machines with all engines.
export default defineConfig({
  ...base,
  grep: /device push|glass chat|installed shell|long team topics/,
  timeout: 55_000,
  expect: { timeout: 10_000 },
  projects: [
    ...base.projects!,
    { name: "gecko", use: { ...devices["Desktop Firefox"] } },
    { name: "mobile-webkit", use: { ...devices["iPhone 13"] } },
    ...(process.platform === "win32" ? [{
      name: "edge", use: { ...devices["Desktop Edge"], channel: "msedge" },
    }] : []),
  ],
});
