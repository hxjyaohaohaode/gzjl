import { liveOrigin } from "./tests/live/runtime.js";
import { defineConfig, devices } from "@playwright/test";
import live from "./playwright.live.config.js";

// Start another isolated runtime so all nine browser configurations do not
// deliberately exhaust the real login rate limit of the same localhost IP.
export default defineConfig({
  ...live,
  // Focused engine regressions share only this isolated runtime. The regular
  // live suite already uses its ten permitted logins across five viewports.
  testMatch: ["**/*.spec.ts", "**/*.engines.ts"],
  outputDir: "test-results/engines",
  use: { baseURL: liveOrigin, timezoneId: "Asia/Shanghai", actionTimeout: 15_000, navigationTimeout: 30_000, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    // The palette test needs a pristine account. WebKit runs its copy in
    // playwright.accounts.config.ts with a separate database and login quota.
    { name: "firefox-desktop", testMatch: ["**/*.spec.ts", "**/*.engines.ts", "**/appearance.account.ts"], use: { ...devices["Desktop Firefox"], browserName: "firefox", viewport: { width: 1440, height: 900 } } },
    { name: "webkit-mobile", use: { ...devices["iPhone 13"], browserName: "webkit" } },
  ],
});
