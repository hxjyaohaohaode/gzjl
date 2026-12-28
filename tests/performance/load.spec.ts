import { test, expect } from "@playwright/test";

// Use a fresh context and public routes only. Never create accounts or request codes.
test("cold start, public route change and warm return", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  page.on("response", response => {
    if (response.status() >= 400 && new URL(response.url()).pathname.startsWith("/assets/"))
      errors.push(String(response.status()));
  });
  const input = page.locator("input:visible").first();
  for (const phase of ["cold", "warm"]) {
    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(input).toBeVisible({ timeout: 25000 });
    const stats = await page.evaluate(() => {
      const assets = (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
        .filter(r => r.name.includes("/assets/"));
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
      return {
        readyMs: Math.round(performance.now()), ttfbMs: Math.round(nav.responseStart),
        resourceBytes: assets.reduce((n, r) => n + r.transferSize, 0),
        mainBytes: assets.find(r => r.name.includes("/assets/index-") && r.name.endsWith(".js"))?.encodedBodySize,
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    console.log(info.project.name, phase, JSON.stringify(stats));
    expect(stats.overflow).toBeLessThanOrEqual(1);
    if (phase === "cold") {
      const forgot = page.locator('a[href="/forgot-password"]').first();
      const before = Date.now();
      await forgot.click();
      await expect(page).toHaveURL(/forgot-password/);
      await expect(input).toBeVisible();
      console.log(info.project.name, "navigateMs", Date.now() - before);
    }
  }
  expect(errors).toEqual([]);
});
