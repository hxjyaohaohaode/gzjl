import { expect, test, type Page } from "@playwright/test";
import { liveOrigin } from "./runtime.js";

const password = "Acceptance-Only-Password-2026!";

async function signIn(page: Page, email: string) {
  // Keep the year-end invitation test deterministic on every CI date.
  await page.clock.install({ time: new Date("2026-12-26T08:00:00Z") });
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
  await expect(team.getByRole("dialog", { name: "团队年度报告已生成" })).toBeVisible({ timeout: 20_000 });
  await team.locator("#switch").click();
  await team.getByRole("menuitem", { name: "个人年度报告" }).click();
  await expect(team.locator("#switch")).toContainText("个人年度报告");
  await expect(team.locator("#invite canvas.fireSky")).toHaveCount(2);
  await team.locator("#switch").click();
  await team.getByRole("menuitem", { name: "团队年度报告" }).click();
  await expect(team.getByRole("dialog", { name: "团队年度报告已生成" })).toBeVisible();
  await team.getByRole("button", { name: "稍后再看" }).click();
  await expect(owner.locator(".annual-screen")).toHaveCount(0);
  await owner.reload();
  await expect(owner.getByRole("navigation", { name: "快速操作" })).toBeVisible();
  const sibling = await owner.context().newPage();
  const reports: string[] = [];
  sibling.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/annual/2026") reports.push(request.url());
  });
  await sibling.goto(liveOrigin + "/");
  await expect(sibling.locator(".annual-entry")).toBeVisible();
  // The invitation is scheduled 1400 ms after the workspace is idle. Use
  // its own running clock, shared with the first page in this context.
  await sibling.evaluate(() => new Promise<void>((resolve) => window.setTimeout(resolve, 2200)));
  await expect(sibling.locator(".annual-screen")).toHaveCount(0);
  expect(reports).toEqual([]);
  await sibling.locator(".annual-entry").click();
  await expect(sibling).toHaveURL(liveOrigin + "/annual/2026");
  await expect(sibling.frameLocator(".annual-screen iframe").locator("#switch")).toBeVisible();
  expect(reports.length).toBeGreaterThan(0);
  await sibling.close();
  await owner.bringToFront();
  await expect(owner.locator(".annual-screen")).toHaveCount(0);
  const email = "annual@acceptance.test";
  const invite = await post(owner, "/api/organization/invitations", {
    displayName: "年报验收成员",
    email,
    deliveryMode: "manual",
    orgUnitId: null,
  });
  const token = new URLSearchParams(new URL(invite.manualLink).hash.slice(1)).get("token");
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
    await member.locator(".annual-entry").click();
    await expect(member).toHaveURL(liveOrigin + "/annual/2026");
    const prepared = await member.request.get("/api/annual/2026?scope=self", {
      headers: { "x-yearbook-format": "story" },
    });
    expect(prepared.ok()).toBeTruthy();
    const snapshot = await prepared.json();
    expect(snapshot.story).toMatchObject({ name: "年报验收成员", org: false, year: 2026, show: [1, 11] });
    expect(snapshot).not.toHaveProperty("work");
    expect(snapshot.story).not.toHaveProperty("calendar");
    const compact = await member.request.get("/api/annual/2026?scope=self", {
      headers: { "x-yearbook-format": "story-v2" },
    });
    expect((await compact.json()).story).toEqual(snapshot.story);
    const response = await member.request.get("/api/annual/2026?scope=self");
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
    expect(Object.keys(edition.usage).sort()).toEqual(["days", "joinedAt", "reviews"]);
    expect((await member.request.get("/api/annual/2026?scope=organization")).status()).toBe(403);
    expect((await member.request.get("/api/annual/2026?memberIds=" + edition.membershipId)).status()).toBe(
      400,
    );
    expect((await member.request.get("/api/annual/2025")).status()).toBe(404);
    const personal = member.frameLocator(".annual-screen iframe");
    await expect(personal.getByRole("dialog", { name: "个人年度报告已生成" })).toBeVisible();
    await expect(personal.locator("#invite")).toContainText("年报验收成员");
    await member.screenshot({ path: info.outputPath("personal-annual.png") });
    await personal.getByRole("slider").press("Enter");
    await expect(personal.locator("#report")).toHaveAttribute("data-n", "1");
    await personal.getByRole("button", { name: "下一幕", exact: true }).last().click();
    await expect(personal.locator("#report")).toHaveAttribute("data-n", "11");
    await personal.locator("#save").click();
    await expect(personal.locator("#preview img")).toBeVisible();
    await expect
      .poll(() =>
        personal
          .locator("#preview img")
          .evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]),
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
    const dates = ["2026-03-10", "2026-03-11", "2026-03-12", "2026-09-23"];
    const byDay = dates.map((date, i) => ({ date, seconds: i === 3 ? 7200 : 3600 }));
    const work = byDay.map(({ date, seconds }, i) => ({
      id: String(i + 1),
      membershipId: edition.membershipId,
      recordKind: "fact",
      startAt: date + "T05:00:00Z",
      endAt: date + (i === 3 ? "T07:00:00Z" : "T06:00:00Z"),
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
          byHour: [
            { hour: 13, seconds: 14400 },
            { hour: 14, seconds: 3600 },
          ],
          totals: { sessionCount: 4, totalSeconds: 18000 },
          byApproval: [{ status: "approved", count: 4, seconds: 18000 }],
        },
      },
    });
  });
  const viewer = page.frameLocator(".annual-screen iframe");
  await viewer.locator("#switch").click({ timeout: 20000 });
  await viewer.getByRole("menuitem", { name: "个人年度报告" }).click();
  await expect(viewer.locator("#switch")).toContainText("个人年度报告");
  await viewer.locator("#start [data-glass-slide=label]").click();
  const report = viewer.locator("#report");
  const next = viewer.locator("#next");
  await expect(report).toHaveAttribute("data-n", "1");
  await expect(viewer.locator("#tracks .s1")).toContainText("整理日历交互记录");
  await expect(viewer.locator(".s1 .cutout")).toHaveCount(3);
  await expect(viewer.locator(".s1 .flight")).toBeVisible();
  const stage = viewer.locator("#stage");
  const area = await stage.boundingBox();
  if (!area) throw Error("missing stage");
  const x = area.x + area.width / 2,
    y = area.y + area.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 19, { steps: 6 });
  await expect
    .poll(() =>
      stage.evaluate((e) => {
        const objects = [...e.querySelectorAll(".s1 .cutout")];
        return new Set(objects.map((img) => getComputedStyle(img).transform)).size;
      }),
    )
    .toBe(3);
  await expect(stage).toHaveCSS("translate", "none");
  await expect(viewer.locator(".s1")).toHaveCSS("transform", "none");
  await page.mouse.up();
  await next.click();
  await expect(report).toHaveAttribute("data-n", "2");
  const stamp = viewer.locator(".s2");
  const [, month, day] = edition.cutoff.split("-").map(Number);
  const range = `3 月 10 日 — ${month} 月 ${day} 日`;
  await expect(stamp.locator(".eyeline")).toHaveText(range);
  await expect(stamp).toHaveAttribute("data-stamp", "waiting");
  await expect(stamp.locator(".seal")).toHaveCSS("opacity", "0");
  await expect(stamp.locator("[data-prop='stamp']")).toHaveCSS("opacity", "0");
  await expect(stamp.locator("[data-count]")).toHaveText("5");
  await expect(stamp).toHaveAttribute("data-stamp", "rest");
  await expect(stamp.locator(".seal")).toBeVisible();
  await next.click();
  await expect(report).toHaveAttribute("data-n", "5");
  await expect(viewer.locator(".s5 .projectSlip")).toBeVisible();
  await next.click();
  await expect(report).toHaveAttribute("data-n", "4");
  await expect(viewer.locator(".memoryWheel")).toBeVisible();
  const calendar = viewer.locator(".s4");
  await expect(calendar.locator("[data-reel]")).toHaveCount(3);
  await expect(calendar).toHaveAttribute("data-date-landed", "true");
  await expect(calendar.locator(".eyeline")).toHaveCSS("opacity", "0");
  const date = await calendar.locator("[data-reel]").evaluateAll((cols) =>
    cols.map((col) => {
      const labels = [...col.querySelectorAll<HTMLElement>("[data-reel-window] [data-reel-item]")];
      return labels.find((row) => row.style.transform.includes("translate3d(0px, 0px, 0px)"))?.textContent;
    }),
  );
  expect(date).toEqual(["2026", "9月", "23"]);
  await expect(calendar.locator(".titleLine")).toHaveCSS("opacity", "1");
  await expect(viewer.locator(".s4")).toContainText("秋分");
  await expect(viewer.locator(".s4")).toContainText("复测键盘切换");
  await expect(viewer.locator(".findDay,#daybook,#instruction,.active-ribbon")).toHaveCount(0);
  for (const n of [3, 6, 8]) {
    await next.click();
    await expect(report).toHaveAttribute("data-n", String(n));
    if (n === 3) {
      await expect(viewer.locator(".deskClock")).toHaveText("1300");
      await expect(viewer.locator(".hourMark")).toHaveCount(24);
    }
    if (n === 6) {
      await expect(viewer.locator(".workSheets .logTotal")).toContainText("4");
      await expect(viewer.locator(".s6 .inscription")).toContainText("辛苦");
    }
  }
  await expect(viewer.locator(".tearStub")).toBeAttached();
  await expect(viewer.locator(".tearStub")).toHaveCount(0);
  await expect(viewer.locator(".bill[data-stowed=true] .walletFront")).toContainText("已收入年度卡包");
  await expect(viewer.locator(".receipt")).toContainText("已批准工时");
  await expect(viewer.locator(".receipt .ticketEnd")).toHaveText(range);
  await next.click();
  await expect(report).toHaveAttribute("data-n", "9");
  await expect(viewer.locator(".wholePage")).toBeVisible();
  await next.click();
  await expect(viewer.locator(".farewell canvas")).toBeVisible();
  await expect(report).toHaveAttribute("data-n", "10");
  await expect(viewer.locator(".farewell")).toHaveCount(0);
  await expect(viewer.locator(".s10 img[data-prop=letter]")).toBeVisible();
  await expect(viewer.locator(".foldGlyph").first()).toBeAttached();
  await expect(viewer.locator(".s10")).toContainText("辛苦");
  // Capture both PNG headers as they are drawn, including idle pre-encoding.
  // The last work entry is in September, well before this edition's cutoff.
  await report.evaluate((node) => {
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      if (this.canvas.width === 1080 && this.canvas.height === 1440) {
        if (x === 1015 && y === 101) node.dataset.cardRange = text;
        if (x === 115 && y === 365) node.dataset.stubRange = text;
      }
      return original.call(this, text, x, y, maxWidth);
    };
  });
  await next.click();
  await expect(report).toHaveAttribute("data-n", "11");
  await expect(viewer.locator(".s11")).not.toContainText("隐去");
  const save = viewer.locator("#save");
  await expect(save.locator("[data-glass-drop]")).toBeAttached();
  await save.click();
  // A fast encoder can finish within one frame. Observe the actual transition
  // without requiring a synthetic wait in the product.
  await expect(save).toHaveAttribute("data-state", /pending|success/);
  await expect(save.locator("[data-glass-label]")).toHaveCSS("visibility", "hidden");
  await expect(save.locator("[data-glass-drop]")).toHaveCSS("visibility", "hidden");
  await expect(save).toHaveAttribute("data-state", "success");
  await expect(viewer.locator("#preview .cardSlide img")).toHaveCount(2);
  const printed = "2026.03.10   —   " + edition.cutoff.replaceAll("-", ".");
  await expect(report).toHaveAttribute("data-card-range", printed);
  await expect(report).toHaveAttribute("data-stub-range", printed);
  await expect(viewer.locator("#preview .cardSlide img").first()).toBeVisible();
  await expect(viewer.getByRole("tablist", { name: "选择卡片" })).toBeVisible();
  await expect(viewer.getByRole("tab", { name: "年度纪念卡" })).toHaveAttribute("aria-selected", "true");
  await expect(viewer.locator("#preview")).not.toContainText("整理日历交互记录");
  await expect(viewer.locator("html[data-sweep],.saveWave")).toHaveCount(0);
  const cards = viewer.locator("#preview .cardSlide");
  const deck = await viewer.locator(".cardDeck").boundingBox();
  if (!deck) throw Error("missing preview stage");
  // Both prints must be within the viewport after settling, including on
  // a narrow phone, and the side print must itself be a usable target.
  const side = async (index: number) =>
    cards.nth(index).evaluate((node) => {
      const box = node.getBoundingClientRect();
      const centred = Math.abs(box.x + box.width / 2 - innerWidth / 2) < 1;
      return (
        !node.hasAttribute("hidden") &&
        box.width > 15 &&
        box.left >= 0 &&
        box.right <= innerWidth &&
        !centred
      );
    });
  await expect.poll(() => side(1)).toBe(true);
  const middle = deck.y + deck.height / 2;
  await page.mouse.move(deck.x + deck.width * 0.8, middle);
  await page.mouse.down();
  await page.mouse.move(deck.x + deck.width * 0.28, middle, { steps: 10 });
  const widths = await cards.evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().width));
  expect(widths.every((w) => w > deck.width * 0.45 && w < deck.width * 0.96)).toBe(true);
  await page.mouse.up();
  await expect(viewer.getByRole("tab", { name: "账单存根" })).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => side(0)).toBe(true);
  await cards.first().click();
  await expect(viewer.getByRole("tab", { name: "年度纪念卡" })).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => side(1)).toBe(true);
  await viewer.getByRole("tab", { name: "账单存根" }).click();
  await expect(viewer.getByRole("tab", { name: "账单存根" })).toHaveAttribute("aria-selected", "true");
  await expect(viewer.locator("#preview a")).toHaveAttribute("download", "时序-2026账单存根.png");
  await expect(viewer.locator("#preview .cardSlide img").last()).toBeVisible();
  await expect.poll(() => side(0)).toBe(true);
  const [stub] = await Promise.all([page.waitForEvent("download"), viewer.locator("#preview a").click()]);
  expect(stub.suggestedFilename()).toBe("时序-2026账单存根.png");
  expect(await stub.failure()).toBeNull();
  await viewer.getByRole("tab", { name: "账单存根" }).press("ArrowLeft");
  await expect(viewer.getByRole("tab", { name: "年度纪念卡" })).toHaveAttribute("aria-selected", "true");
  await expect(viewer.locator("#preview a")).toHaveAttribute("download", "时序-2026纪念卡.png");
  await viewer.getByRole("button", { name: "关闭纪念卡" }).click();
  await viewer.getByRole("button", { name: "退出年度报告" }).click();
  await expect(page.locator(".annual-screen")).toHaveCount(0);
  expect(errors).toEqual([]);
});
