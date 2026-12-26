import { defineConfig, devices } from "@playwright/test";
import engines from "./playwright.engines.config.js";
import live from "./playwright.live.config.js";

// Keep both sign-ins for the annual report away from the rate-limit
// assertions in upgrades, and let WebKit initialize a fresh owner palette.
export default defineConfig({
  ...live,
  outputDir: "test-results/accounts",
  use: { ...engines.use },
  projects: [
    {
      name: "chromium-annual",
      testMatch: "**/annual.account.ts",
      use: { ...live.use, viewport: { width: 390, height: 844 }, hasTouch: true },
    },
    {
      name: "webkit-appearance",
      testMatch: "**/appearance.account.ts",
      use: { ...devices["iPhone 13"], browserName: "webkit" },
    },
  ],
});
