import { defineConfig } from "@playwright/test";
import upgrades from "./playwright.upgrades.config.js";

// The upgrade suite intentionally exhausts the anonymous login limiter.
// Give the two-role recovery flow its own server and in-memory database.
export default defineConfig({ ...upgrades, testDir: "./tests/review", outputDir: "test-results/review" });
