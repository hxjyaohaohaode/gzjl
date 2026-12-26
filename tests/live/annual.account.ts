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
  const response = await page.request.post(path, {
    data,
    headers: { "x-csrf-token": csrfToken },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  if (response.status() !== 204) return response.json();
}

test("year-end invitation respects the active workspace and scopes the report to the signed-in account", async ({
  page: owner,
  browser,
}, info) => {
  const errors: string[] = [];
  owner.on("pageerror", (error) => errors.push(error.message));
  await signIn(owner, "owner@acceptance.test");
  await expect(owner.locator(".annual-entry")).toContainText("团队年度报告");
  const team = owner.frameLocator(".annual-screen iframe");
  await expect(
    team.getByRole("dialog", { name: "团队年度报告已生成" }),
  ).toBeVisible({ timeout: 20_000 });
  await team.getByRole("button", { name: "看个人版" }).click();
  await expect(team.getByRole("button", { name: "看团队版" })).toBeVisible();
  await team.getByRole("button", { name: "看团队版" }).click();
  await expect(
    team.getByRole("dialog", { name: "团队年度报告已生成" }),
  ).toBeVisible();
  await team.getByRole("button", { name: "稍后再看" }).click();
  await expect(owner.locator(".annual-screen")).toHaveCount(0);
  await owner.reload();
  await expect(
    owner.getByRole("navigation", { name: "快速操作" }),
  ).toBeVisible();
  const email = "annual@acceptance.test";
  const invite = await post(owner, "/api/organization/invitations", {
    displayName: "年报验收成员",
    email,
    deliveryMode: "manual",
    orgUnitId: null,
  });
  const token = new URLSearchParams(
    new URL(invite.manualLink).hash.slice(1),
  ).get("token");
  const member = await browser.newPage({
    baseURL: liveOrigin,
    viewport: { width: 360, height: 800 },
    timezoneId: "Asia/Shanghai",
    hasTouch: true,
    reducedMotion: "reduce",
  });
  try {
    member.on("pageerror", (error) => errors.push(error.message));
    await post(member, "/api/auth/invitations/accept", { token, password });
    await signIn(member, email);
    await expect(member.locator(".annual-entry")).toContainText("我的年度报告");
    await member.getByRole("button", { name: "外观设置", exact: true }).click();
    await expect(member.getByLabel("强调色 HEX 值")).toBeVisible();
    await member.keyboard.press("Escape");
    const activity = member.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/annual/2026",
    );
    await member.locator(".annual-entry").click();
    await expect(member).toHaveURL(liveOrigin + "/annual/2026");
    const response = await activity;
    expect(response.ok()).toBeTruthy();
    expect(response.headers()["cache-control"]).toContain("no-store");
    const edition = await response.json();
    expect(edition).toMatchObject({
      year: 2026,
      org: false,
      name: "年报验收成员",
      phase: "live",
      summary: {
        range: { timezone: "Asia/Shanghai" },
        totals: { sessionCount: 0, totalSeconds: 0 },
      },
    });
    expect(Object.keys(edition.usage).sort()).toEqual([
      "days",
      "joinedAt",
      "reviews",
    ]);
    expect(
      (
        await member.request.get("/api/annual/2026?scope=organization")
      ).status(),
    ).toBe(403);
    expect(
      (
        await member.request.get(
          "/api/annual/2026?memberIds=" + edition.membershipId,
        )
      ).status(),
    ).toBe(400);
    expect((await member.request.get("/api/annual/2025")).status()).toBe(404);
    const personal = member.frameLocator(".annual-screen iframe");
    await expect(
      personal.getByRole("dialog", { name: "个人年度报告已生成" }),
    ).toBeVisible();
    await expect(personal.locator("#invite")).toContainText("年报验收成员");
    await member.screenshot({ path: info.outputPath("personal-annual.png") });
    await personal.getByRole("slider").press("Enter");
    await expect(personal.locator("#report")).toHaveAttribute("data-n", "1");
    await personal
      .getByRole("button", { name: "下一幕", exact: true })
      .last()
      .click();
    await expect(personal.locator("#report")).toHaveAttribute("data-n", "10");
    await personal.locator("#save").click();
    await expect(personal.locator("#preview img")).toBeVisible();
    await expect
      .poll(() =>
        personal
          .locator("#preview img")
          .evaluate((img: HTMLImageElement) => [
            img.naturalWidth,
            img.naturalHeight,
          ]),
      )
      .toEqual([1080, 1440]);
    const [download] = await Promise.all([
      member.waitForEvent("download"),
      personal.getByText("保存到设备", { exact: false }).click(),
    ]);
    expect(download.suggestedFilename()).toBe("时序-2026纪念卡.png");
    expect(await download.failure()).toBeNull();
    await personal.getByRole("button", { name: "关闭纪念卡" }).click();
    await personal.getByRole("button", { name: "再看一遍" }).click();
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

test("annual viewer turns the calendar, tears a stub and folds the private page before export", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // Stable story geometry independent of the date, payment status and size of
  // the isolated workspace. The other test exercises the unmodified API.
  await signIn(page, "owner@acceptance.test");
  const response = await page.request.get("/api/annual/2026?scope=self");
  expect(response.ok()).toBeTruthy();
  const edition = await response.json();
  await page.route("**/api/annual/2026?scope=self", async (route) => {
    const dates = ["2026-03-10", "2026-09-23"];
    const byDay = dates.map((date, i) => ({ date, seconds: (i + 1) * 3600 }));
    const work = byDay.map(({ date, seconds }, i) => ({
      id: String(i + 1),
      membershipId: edition.membershipId,
      recordKind: "fact",
      startAt: date + "T05:00:00Z",
      endAt: date + (i ? "T07:00:00Z" : "T06:00:00Z"),
      content: i ? "复测键盘切换" : "整理日历交互记录",
      result: "完成",
      projectLinks: [],
      netSeconds: seconds,
    }));
    await route.fulfill({
      json: {
        ...edition,
        work,
        summary: {
          ...edition.summary,
          byDay,
          totals: { sessionCount: 2, totalSeconds: 10800 },
          byApproval: [{ status: "approved", count: 2, seconds: 10800 }],
        },
      },
    });
  });
  const viewer = page.frameLocator(".annual-screen iframe");
  await viewer
    .getByRole("button", { name: "看个人版" })
    .click({ timeout: 20000 });
  await expect(viewer.getByRole("button", { name: "看团队版" })).toBeVisible();
  await viewer.locator("#start [data-glass-slide=label]").click();
  const report = viewer.locator("#report");
  const next = viewer.locator("#next");
  await expect(report).toHaveAttribute("data-n", "1");
  await expect(viewer.locator(".foldGlyph").first()).toBeAttached();
  await next.click();
  await viewer.locator(".findDay").click();
  await expect(viewer.locator("[data-reel=day]")).toBeVisible();
  await viewer.getByRole("button", { name: "第一天" }).click();
  const result = viewer.locator(".dayResult");
  await expect(result).toContainText("整理日历交互记录");
  await expect(result).toContainText("当天共 1 小时");
  await viewer.getByRole("button", { name: "最忙的一天" }).click();
  await expect(result).toContainText("秋分");
  await expect(result).toContainText("复测键盘切换");
  await page.keyboard.press("Escape");
  await expect(viewer.locator("#daybook")).not.toBeVisible();
  await expect(report).toHaveAttribute("data-n", "4");
  for (const n of [5, 6, 8]) {
    await next.click();
    await expect(report).toHaveAttribute("data-n", String(n));
  }
  await expect(viewer.locator(".tearStub")).toBeAttached();
  await expect(viewer.locator(".tearStub")).toHaveCount(0);
  await expect(viewer.locator(".receipt")).toContainText("已批准工时");
  await next.click();
  await expect(viewer.locator(".farewell canvas")).toBeVisible();
  await expect(report).toHaveAttribute("data-n", "10");
  await expect(viewer.locator(".farewell")).toHaveCount(0);
  const save = viewer.locator("#save");
  await expect(save.locator("[data-glass-drop]")).toBeAttached();
  await save.click();
  await expect(save).toHaveAttribute("data-state", "pending");
  await expect(save).toHaveAttribute("data-state", "success");
  await expect(viewer.locator("#preview img")).toBeVisible();
  await expect(viewer.locator("#preview")).not.toContainText(
    "整理日历交互记录",
  );
  await viewer.getByRole("button", { name: "关闭纪念卡" }).click();
  await viewer.getByRole("button", { name: "退出年度报告" }).click();
  await expect(page.locator(".annual-screen")).toHaveCount(0);
  expect(errors).toEqual([]);
});
