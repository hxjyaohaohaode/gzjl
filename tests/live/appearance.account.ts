import { expect, test, type Page } from "@playwright/test";

async function signIn(page: Page) {
  await page.bringToFront();
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "登录工作台" })).toBeVisible();
  await page.getByLabel("邮箱或手机号").fill("owner@acceptance.test");
  await page.getByLabel("密码", { exact: true }).fill("Acceptance-Only-Password-2026!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.locator(".app-shell")).toBeVisible();
  // Each independent profile gets its own invitation on the live server's
  // fixed December date. Dismiss it while that page is still in front.
  const invitation = page.locator("dialog.annual-screen[open]");
  const later = invitation.frameLocator("iframe").getByRole("button", { name: "稍后再看" });
  await expect(later).toBeVisible({ timeout: 20_000 });
  await later.click();
  await expect(invitation).toHaveCount(0);
}

test("account palette follows a second independent browser session and survives reload", async ({ page, browser, baseURL }) => {
  const second = await browser.newPage({ baseURL: baseURL!, viewport: { width: 390, height: 844 } });
  const accent = (tab: Page) => tab.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim());
  try {
    await page.addInitScript(() => localStorage.setItem("workbench-accent", "#1f765c"));
    await signIn(page);
    await expect.poll(async () => (await (await page.request.get("/api/me")).json()).appearance?.accent).toBe("#1f765c");
    await second.addInitScript(() => localStorage.setItem("workbench-accent", "#ffaa33"));
    await signIn(second);
    await expect.poll(() => accent(second)).toBe("#1f765c");
    await page.bringToFront();
    await page.getByRole("button", { name: "外观设置" }).click();
    const hex = page.getByLabel("强调色 HEX 值");
    await hex.fill("#ffffff");
    await hex.fill("#bf1254");
    await page.getByRole("button", { name: "深色", exact: true }).click();
    await expect.poll(() => accent(second)).toBe("#bf1254");
    await expect(second.locator("html")).toHaveAttribute("data-theme", "dark");
    await second.reload();
    await expect.poll(() => accent(second)).toBe("#bf1254");
    await expect(second.locator("dialog.annual-screen[open]")).toHaveCount(0);
    const { csrfToken } = await (await second.request.get("/api/auth/csrf")).json();
    const headers = { "x-csrf-token": csrfToken };
    const update = (data: object) => second.request.patch("/api/auth/appearance", { headers, data });
    const accountId = (await (await second.request.get("/api/me")).json()).user.id;
    expect((await update({ accountId, accent: "red" })).status()).toBe(400);
    expect((await update({ accountId: crypto.randomUUID(), theme: "dark" })).status()).toBe(409);
    expect((await (await update({ accountId, accent: "#eeeeee", initialize: true })).json()).accent).toBe("#bf1254");
    await update({ accountId, accent: "#1f765c" });
    await expect.poll(() => accent(page)).toBe("#1f765c");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await hex.fill("#125599");
    await page.reload();
    await expect.poll(() => accent(page)).toBe("#125599");
    await expect.poll(() => accent(second)).toBe("#125599");
    await second.evaluate((id) => sessionStorage.setItem(`workbench-palette-draft:${id}`,
      JSON.stringify({ revision: 0, accent: "#000000" })), accountId);
    await second.reload();
    await expect.poll(() => accent(second)).toBe("#125599");
  } finally { await second.close(); }
});
