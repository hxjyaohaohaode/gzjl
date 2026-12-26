import { expect, test, type Page } from "@playwright/test";
import { liveOrigin } from "./runtime.js";

const password = "Acceptance-Only-Password-2026!";

async function signIn(page: Page, email: string) {
  // Keep the year-end invitation test deterministic on every CI date.
  await page.clock.setFixedTime(new Date("2026-12-26T08:00:00Z"));
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(liveOrigin + "/");
  await expect(page.locator(".annual-entry")).toBeVisible();
}

async function post(page: Page, path: string, data: object) {
  const { csrfToken } = await (await page.request.get("/api/auth/csrf")).json();
  const response = await page.request.post(path, { data, headers: { "x-csrf-token": csrfToken } });
  expect(response.ok(), await response.text()).toBeTruthy();
  if (response.status() !== 204) return response.json();
}

test("year-end invitation respects the active workspace and scopes the report to the signed-in account", async ({ page: owner, browser }, info) => {
  const errors: string[] = [];
  owner.on("pageerror", (error) => errors.push(error.message));
  await signIn(owner, "owner@acceptance.test");
  await expect(owner.locator(".annual-entry")).toContainText("团队年度报告");
  const team = owner.frameLocator(".annual-screen iframe");
  await expect(team.getByRole("dialog", { name: "团队年度报告已生成" })).toBeVisible({ timeout: 20_000 });
  await team.getByRole("button", { name: "稍后再看" }).click();
  await expect(owner.locator(".annual-screen")).toHaveCount(0);
  await owner.reload();
  await expect(owner.getByRole("navigation", { name: "快速操作" })).toBeVisible();
  const email = "annual@acceptance.test";
  const invite = await post(owner, "/api/organization/invitations", {
    displayName: "年报验收成员", email, deliveryMode: "manual", orgUnitId: null,
  });
  const token = new URLSearchParams(new URL(invite.manualLink).hash.slice(1)).get("token");
  const member = await browser.newPage({
    baseURL: liveOrigin, viewport: { width: 360, height: 800 },
    timezoneId: "Asia/Shanghai", hasTouch: true, reducedMotion: "reduce",
  });
  try {
    member.on("pageerror", (error) => errors.push(error.message));
    await post(member, "/api/auth/invitations/accept", { token, password });
    await signIn(member, email);
    await expect(member.locator(".annual-entry")).toContainText("我的年度报告");
    await member.getByRole("button", { name: "外观设置", exact: true }).click();
    await expect(member.getByLabel("强调色 HEX 值")).toBeVisible();
    await member.keyboard.press("Escape");
    const activity = member.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/work-reviews/me/activity");
    await member.locator(".annual-entry").click();
    await expect(member).toHaveURL(liveOrigin + "/annual/2026");
    const response = await activity;
    expect(response.ok()).toBeTruthy();
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(Object.keys(await response.json()).sort()).toEqual(["days", "joinedAt", "reviews"]);
    const personal = member.frameLocator(".annual-screen iframe");
    await expect(personal.getByRole("dialog", { name: "个人年度报告已生成" })).toBeVisible();
    await expect(personal.locator("#invite")).toContainText("年报验收成员");
    await member.screenshot({ path: info.outputPath("personal-annual.png") });
    await personal.getByRole("slider").press("Enter");
    await expect(personal.locator("#report")).toHaveAttribute("data-n", "1");
    await personal.getByRole("button", { name: "退出年度报告" }).click();
    await expect(member).toHaveURL(liveOrigin + "/");
    await expect(member.locator(".annual-screen")).toHaveCount(0);
    await expect(owner.locator(".annual-screen")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await member.close();
  }
});
