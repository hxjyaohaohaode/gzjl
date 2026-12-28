import { expect, test, type Page } from "@playwright/test";
import { wizardStep } from "./workspace-flows.js";

// A controlling worker bypasses Playwright API fixtures on WebKit. Exercise it separately below.
test.use({ serviceWorkers: "block" });

const memberId = "00000000-0000-4000-8000-000000000002";
const roleId = "00000000-0000-4000-8000-000000000004";
const record = (index: number) => ({ id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`, content: `界面对比工作 ${index}`, result: `已完成第 ${index} 项核对`, startAt: "2026-10-12T09:00:00+08:00", endAt: "2026-10-12T10:00:00+08:00", netSeconds: 3600, timezone: "Asia/Shanghai", source: "manual", recordKind: "fact", submissionStatus: "draft", approvalStatus: "not_requested", version: 1, visibility: "management_only", blockers: "", nextStep: "", breaks: [], projectLinks: [], primaryProjectNodeId: null, parallelWork: false });
const records = Array.from({ length: 13 }, (_, index) => record(index));
const reportId = "00000000-0000-4000-8000-000000000111";
const report = { id: reportId, title: "可追溯的界面对比报告", summary: "这份报告用于界面验收，不调用模型。", sourceCount: 0, generatedAt: "2026-10-12T10:00:00+08:00", structuredOutput: { highlights: ["核对卡片与弹窗"], risks: ["需要检查长文本"], suggestions: ["逐项追溯事实"] } };

async function workspace(page: Page) {
  await page.clock.install({ time: new Date("2026-10-12T12:00:00+08:00") });
  await page.routeWebSocket("**/api/realtime", (socket) => socket.send(JSON.stringify({ type: "realtime.ready" })));
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url()), path = url.pathname;
    const json = path === "/api/me" ? { user: { id: "user", membershipId: memberId, organizationId: "org", displayName: "交互验收", timezone: "Asia/Shanghai", isOwner: true }, permissions: ["work.view_own", "work.view_full_scope", "members.manage", "work.review", "payroll.view_own", "analytics.view_team"].map((permission) => ({ permission, scopeKind: "organization", scopeId: null })) }
      : path === "/api/auth/csrf" ? { csrfToken: "interaction-test-token" }
      : path === "/api/timer" ? { timer: null }
      : path === "/api/work-sessions" ? { items: [...records, { ...record(30), recordKind: "plan", content: "未来计划不计热力" }], nextCursor: null }
      : path === "/api/analytics/summary" ? { totals: { totalSeconds: 46800 }, byDay: [{ date: "2026-10-12", seconds: 46800 }] }
      : path === "/api/work-lifecycle/me" ? { period: { id: null, name: "本月", startsAt: "2026-10-01T00:00:00+08:00", endsAt: "2026-11-01T00:00:00+08:00", cutoffAt: null, timezone: "Asia/Shanghai" }, counts: {}, plans: [], activePlan: null, attention: [] }
      : path === "/api/evidence/capabilities" ? { fileUploads: { available: false }, references: { text: true, url: true } }
      : path === "/api/organization/invitation-delivery-capabilities" ? { manual: { available: true }, email: { available: false }, phone: { available: false } }
      : path === "/api/ai/chat-capabilities" ? { efforts: [] }
      : path === "/api/ai/reports" ? { items: [{ job: { id: reportId, taskType: "weekly_summary", status: "succeeded", scope: {}, queuedAt: report.generatedAt }, report }] }
      : path === `/api/ai/reports/${reportId}` ? { report, sources: [], stale: false, inputTruncated: false }
      : { items: [], nextCursor: null, unreadCount: 0 };
    await route.fulfill({ json });
  });
}

test("heatmap supports keyboard focus, fixed readouts and full day drilldown without including plans", async ({ page }) => {
  await workspace(page); await page.goto("/");
  const pulseReadout = page.locator(".fx-pulse-chart figcaption button");
  await expect(pulseReadout).toBeVisible();
  expect((await pulseReadout.boundingBox())!.height).toBeLessThanOrEqual(44);
  expect((await pulseReadout.locator("svg").boundingBox())!.height).toBeLessThanOrEqual(20);
  const grid = page.getByRole("grid", { name: "日期与小时工作热力" });
  const heatSurface = page.locator(".fx-heat-surface"), originalSize = await heatSurface.boundingBox();
  const cell = grid.getByRole("gridcell", { name: /2026-10-12 09:00，13 条/ });
  await cell.click(); await expect(cell).toHaveAttribute("aria-selected", "true");
  await cell.press("ArrowRight");
  await expect(grid.getByRole("gridcell", { name: /2026-10-12 10:00，0 条/ })).toBeFocused();
  // Leaving the grid with the pointer must not erase its keyboard selection.
  await page.mouse.move(0, 0);
  await grid.getByRole("gridcell", { name: /2026-10-12 10:00，0 条/ }).press("Escape");
  await expect(heatSurface.locator(".fx-heat-detail .fx-chart-empty")).toBeVisible();
  const emptySize = await heatSurface.boundingBox();
  expect(Math.abs(originalSize!.height - emptySize!.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(originalSize!.width - emptySize!.width)).toBeLessThanOrEqual(1);
  // Real pointer movement resumes hover preview after keyboard navigation.
  await cell.hover();
  await expect(heatSurface.locator(".fx-heat-records li")).toHaveCount(3);
  await page.getByRole("button", { name: "查看全天", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "2026-10-12 · 全天工作记录" });
  await expect(dialog.locator(".fx-day-record")).toHaveCount(13);
  await expect(dialog).not.toContainText("未来计划不计热力");
  await dialog.getByRole("button", { name: /界面对比工作 0/ }).click();
  await expect(page).toHaveURL(new RegExp(`record=${records[0]!.id}`));
});

test("work cards page and filter the collection while details expand only on demand", async ({ page }) => {
  await workspace(page); await page.goto("/work");
  await expect(page.locator(".work-record-entry")).toHaveCount(8);
  await expect(page.locator(".work-record-entry .fx-disclosure-detail")).toHaveCount(0);
  await page.getByRole("navigation", { name: "工作记录分页" }).getByRole("button", { name: "下一页" }).click();
  await expect(page.locator(".work-record-entry")).toHaveCount(6);
  await page.getByRole("searchbox", { name: "搜索工作记录" }).fill("界面对比工作 12");
  await expect(page.locator(".work-record-entry")).toHaveCount(1);
  await page.locator(".work-record-entry > .fx-disclosure-head").click();
  await expect(page.locator(".work-record-entry .fx-disclosure-detail")).toHaveAttribute("aria-hidden", "false");
  await expect(page.getByText("已完成第 12 项核对", { exact: true })).toBeVisible();
  await page.locator(".work-record-entry > .fx-disclosure-head").click();
  await expect(page.locator(".work-record-entry .fx-disclosure-detail")).toHaveAttribute("inert", "");
  await expect(page.locator(".work-record-entry .fx-disclosure-detail")).toHaveCount(0);
});

test("work wizard validates time first, retains long input and traps focus inside the viewport", async ({ page }) => {
  await workspace(page); await page.goto("/work");
  const opener = page.getByRole("button", { name: "手工录入", exact: true }); await opener.click();
  const dialog = page.getByRole("dialog", { name: "补录一段真实工作" });
  await dialog.getByLabel("结束时间", { exact: true }).fill("");
  await dialog.getByRole("button", { name: "下一步", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("结束须晚于开始");
  await dialog.getByLabel("开始时间", { exact: true }).fill("2026-10-12T07:00");
  await dialog.getByLabel("结束时间", { exact: true }).fill("2026-10-12T08:00");
  await wizardStep(page, 1);
  const text = "完整描述工作内容与结果，检查长文字换行和保留。".repeat(100);
  await dialog.getByLabel("工作内容", { exact: true }).fill(text);
  await dialog.getByLabel("工作结果", { exact: true }).fill(text);
  await wizardStep(page, 2); await dialog.getByLabel("本段文字证据", { exact: true }).fill("可核对的文字证据");
  await wizardStep(page, 4); await expect(dialog.locator(".fx-work-review")).toContainText(text);
  await expect(page.locator("#root")).toHaveAttribute("inert", "");
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await dialog.getByRole("button", { name: "关闭补录一段真实工作" }).press("Shift+Tab");
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape"); await expect(dialog).toHaveCount(0); await expect(opener).toBeFocused();
  await opener.click(); await expect(page.getByLabel("工作内容", { exact: true })).toHaveValue(text);
  await expect(page.locator(".work-editor-preview")).toHaveCount(0);
});

test("permission panorama queries current assignments and excludes expired or inactive candidates", async ({ page }) => {
  await workspace(page);
  const members = ["有效审核人", "过期审核人", "已停用审核人"].map((name,index) => ({ membership: { id: `member-${index}`, status: index === 2 ? "inactive" : "active", version: 1 }, user: { displayName: name }, positionTitle: "研发工程师", unitName: "研发组", isOwner: false, professionalIdentities: [], accessRoles: [{ roleId, roleName: "工时审核", scopeKind: "organization", scopeId: null, expiresAt: index === 1 ? "2020-01-01T00:00:00Z" : null }] }));
  await page.route("**/api/organization", (route) => route.fulfill({ json: { organization: { id: "org", name: "测试组织" }, units: [], roles: [{ id: roleId, name: "工时审核", kind: "manager", description: "审核工时" }], members, professionalIdentities: [] } }));
  await page.route("**/api/organization/permission-overview", (route) => route.fulfill({ json: { organizationId: "org", bindings: [{ roleId, permission: "work.review", description: "work.review" }] } }));
  await page.goto("/organization"); await expect(page.locator(".fx-member-card")).toHaveCount(3);
  await page.getByRole("tab", { name: "权限全景", exact: true }).click();
  await page.getByRole("button", { name: "谁能审核工时？", exact: true }).click();
  const answer = page.getByRole("region", { name: "真实权限查询" });
  await expect(answer).toContainText("有效审核人"); await expect(answer).not.toContainText("过期审核人"); await expect(answer).not.toContainText("已停用审核人");
  await page.getByRole("searchbox", { name: "权限全景查询" }).fill("审核工时");
  await expect(page.locator(".fx-orbit-node")).toHaveCount(1);
  await page.locator(".fx-orbit-node").press("Escape");
  await expect(page.getByRole("searchbox", { name: "权限全景查询" })).toHaveValue("");
});

test("AI shortcuts send directly, stay available while typing and report routes preserve the cited identity", async ({ page }) => {
  await workspace(page); let submitted: Record<string,unknown> | null = null;
  await page.route("**/api/ai/reports", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submitted = route.request().postDataJSON(); await route.fulfill({ status: 202, json: { job: { id: "job" } } });
  });
  await page.goto("/ai"); const input = page.getByRole("textbox", { name: "向 AI 提问" });
  const mobile=page.viewportSize()!.width<=760;
  const menu=page.getByRole("button",{name:"更多",exact:true});
  const shortcut=page.getByRole("button",{name:"总结今日",exact:true});
  const composerHeight=await input.evaluate(element=>element.closest("form")!.clientHeight);
  await expect(mobile?menu:shortcut).toBeVisible();
  await input.fill("先整理一段新问题");
  await expect(mobile?menu:shortcut).toBeVisible();
  expect(await input.evaluate(element=>element.closest("form")!.clientHeight)).toBe(composerHeight);
  await input.fill("");
  if(mobile)await menu.click();
  await shortcut.click();
  await expect.poll(() => submitted).toMatchObject({ taskType: "assistant_chat", scope: "self", question: expect.stringContaining("总结今日") });
  if(mobile){
    await menu.click();
    await page.getByRole("dialog").getByRole("link",{name:"报告历史",exact:true}).click();
  }else await page.getByRole("navigation", { name: "AI 工作区导航" }).getByRole("link", { name: "报告历史" }).click();
  await expect(page.getByRole("heading", { name: report.title })).toBeVisible();
  await page.goto("/ai/reports/00000000-0000-4000-8000-000000000999");
  await expect(page.getByRole("heading", { name: "当前报告不可用" })).toBeVisible();
  await expect(page.getByRole("heading", { name: report.title })).toHaveCount(0);
});

test("adaptive topbar hides downwards and returns on upward scrolling or idle", async ({ page }) => {
  await workspace(page); await page.goto("/work");
  await page.locator(".work-record-entry > .fx-disclosure-head").first().click();
  await expect(page.locator(".work-record-entry .fx-disclosure-detail").first()).toHaveAttribute("aria-hidden", "false");
  const bar = page.locator(".app-topbar");
  await page.mouse.wheel(0,600); await expect(bar).toHaveClass(/is-auto-hidden/);
  await page.mouse.wheel(0,-150); await expect(bar).not.toHaveClass(/is-auto-hidden/);
  await page.mouse.wheel(0,300); await expect(bar).toHaveClass(/is-auto-hidden/);
  await expect(bar).not.toHaveClass(/is-auto-hidden/, { timeout: 3500 });
});

test("AI navigation retains its frame and draft while only the panel changes and errors stay beside the action", async ({ page }) => {
  await workspace(page);
  await page.route("**/api/ai/reports", (route) => route.request().method() === "POST" ? route.fulfill({ status: 400, json: { message: "请先配置并启用组织 AI 模型" } }) : route.fallback());
  await page.goto("/ai?conversation=retained_topic");
  const narrow = page.viewportSize()!.width < 1024;
  const title = await (narrow ? page.locator(".app-topbar") : page.getByRole("heading", { name: "AI 工作洞察", exact: true })).elementHandle();
  const nav = page.getByRole("navigation", { name: "AI 工作区导航",includeHidden:true }), navigation = await (narrow ? page.locator("#chat-toolbar-host") : nav).elementHandle();
  const frame = await page.locator(".fx-page-content").elementHandle();
  await page.getByLabel("向 AI 提问", { exact: true }).fill("切换页面仍需保留的完整提问");
  const viaMenu=async(name:string)=>{
    if(page.viewportSize()!.width<=760 && await page.locator(".ai-chat-viewport").isVisible()){
      await page.getByRole("button",{name:"更多",exact:true}).click();
      await page.getByRole("dialog").getByRole("link",{name,exact:true}).click();
    }else await nav.getByRole("link",{name,exact:true}).click();
  };
  await viaMenu("报告历史");
  await expect(page).toHaveURL(/conversation=retained_topic/);
  await expect(page.getByRole("heading", { name: report.title })).toBeVisible();
  expect(await title!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await navigation!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await frame!.evaluate((element) => element.isConnected && !element.hasAttribute("inert"))).toBe(true);
  await viaMenu("新建分析");
  await page.getByRole("button", { name: "月度回顾", exact: true }).click();
  await expect(page.locator(".fx-ai-selection")).toContainText("月度回顾");
  await page.getByRole("button", { name: "生成所选洞察" }).click();
  await expect(page.locator(".ai-compose-card").getByRole("alert")).toContainText("请先配置并启用");
  await nav.getByRole("link", { name: "对话", exact: true }).click();
  await expect(page.getByLabel("向 AI 提问", { exact: true })).toHaveValue("切换页面仍需保留的完整提问");
  await viaMenu("新建分析");
  await expect(page.getByRole("button", { name: "月度回顾", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("notification filters use organization-day boundaries and long messages never widen the panel", async ({ page }, info) => {
  await workspace(page);
  const notifications = [{ id: "new", title: "新的工作提醒", body: "今天需要核对工作", createdAt: "2026-10-12T01:00:00Z" }, { id: "older", title: "审批需要补充材料", body: `审批正文 ${"https://example.test/long".repeat(40)}`, createdAt: "2026-10-03T01:00:00Z" }].map((item) => ({ ...item, severity: "warning", actionUrl: null, readAt: null }));
  let search: URLSearchParams | undefined;
  await page.route("**/api/notifications**", (route) => {
    const params = new URL(route.request().url()).searchParams; search = params;
    return route.fulfill({ json: { items: notifications.filter((item) => (!params.get("q") || `${item.title} ${item.body}`.includes(params.get("q")!)) && (!params.get("from") || item.createdAt >= params.get("from")!) && (!params.get("to") || item.createdAt < params.get("to")!)) } });
  });
  await page.goto("/ai"); await page.getByRole("button", { name: /通知，2 条未读/ }).click();
  const panel = page.locator(".fx-notification-center");
  await expect(panel).toBeVisible();
  const filters = await panel.locator(".fx-notification-filters").boundingBox();
  expect(filters!.height).toBeLessThanOrEqual(info.project.name.startsWith("mobile") ? 98 : 76);
  await page.screenshot({ path: info.outputPath("notification.png"), animations: "disabled", scale: "css" });
  await panel.getByLabel("搜索通知内容").fill("审批");
  await panel.getByLabel("通知开始日期").fill("2026-10-01");
  await panel.getByLabel("通知结束日期").fill("2026-10-05");
  await expect.poll(() => search?.get("from")).toBe("2026-09-30T16:00:00.000Z");
  await expect.poll(() => search?.get("to")).toBe("2026-10-05T16:00:00.000Z");
  await expect(panel.locator(".fx-notification-item")).toHaveCount(1);
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await panel.locator(".fx-notification-detail summary").click();
  await expect(panel.locator(".fx-notification-detail p")).toHaveText(notifications[1]!.body);
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});

test("manager timing and the daily swimlane appear above the team content and follow its filters", async ({ page }, testInfo) => {
  await workspace(page);
  const teamRecords = records.map((item, index) => ({
    id: item.id, membershipId: memberId, displayName: "可见协作者", content: item.content,
    result: item.result, projectName: index % 2 ? "接口项目" : "视觉项目",
    timing: { startAt: item.startAt, endAt: item.endAt, netSeconds: item.netSeconds },
  }));
  const members = [{ membershipId: memberId, displayName: "可见协作者", avatarUrl: null, positionTitle: "开发", professionalIdentities: [], projectNames: ["接口项目", "视觉项目"], lastActivity: teamRecords[0] }];
  let feedProject = "";
  let timelineDate = "";
  await page.route("**/api/team-activity?**", (route) => {
    feedProject = new URL(route.request().url()).searchParams.get("project") ?? "";
    return route.fulfill({ json: { scope: "organization", canViewTiming: true, members, items: teamRecords.filter((item) => !feedProject || item.projectName === feedProject) } });
  });
  await page.route("**/api/team-activity/timeline?**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    timelineDate = params.get("date") ?? "";
    const project = params.get("project");
    const items = teamRecords.filter((item) => timelineDate === "2026-10-12" && (!project || item.projectName === project));
    return route.fulfill({ json: { items: items.map(({ timing, ...content }) => ({ ...content, ...timing })), totals: [{ membershipId: memberId, daySeconds: items.length * 3600, monthSeconds: 456300 }] } });
  });
  await page.goto("/team");
  await expect(page.locator(".team-activity-item")).toHaveCount(8);
  const chart = page.getByRole("region", { name: "每日工作流水图" });
  const blocks = chart.locator(".fx-swim-block");
  await expect(blocks).toHaveCount(13);
  const totals = chart.locator(".fx-swim-lane .fx-swim-totals");
  await expect(totals).toHaveText("13:00 / 126:45");
  const width = await totals.evaluate(el => ({ displayed: el.clientWidth, content: el.scrollWidth }));
  expect(width.displayed).toBeLessThan(116);
  expect(width.content).toBeLessThanOrEqual(width.displayed + 1);
  expect(await page.locator(".fx-team-feed-list").evaluate((element) => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
  const [first, second] = await Promise.all([blocks.nth(0).boundingBox(), blocks.nth(1).boundingBox()]);
  expect(first!.y + first!.height).toBeLessThanOrEqual(second!.y);
  expect(await chart.evaluate((node) => Boolean(node.compareDocumentPosition(document.querySelector(".team-activity-feed")!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  const frame = await page.locator(".fx-page-content").elementHandle();
  await page.getByLabel("筛选动态项目").selectOption("接口项目");
  await expect.poll(() => feedProject).toBe("接口项目");
  await expect(page.locator(".team-activity-item")).toHaveCount(6);
  await expect(chart.locator(".fx-swim-block")).toHaveCount(6);
  await expect(chart.locator(".fx-swim-lane .fx-swim-totals")).toHaveText("6:00 / 126:45");
  expect(await frame!.evaluate((element) => element.isConnected)).toBe(true);

  await page.locator(".team-activity-summary").first().click();
  const detail = page.getByRole("region", { name: "完整工作内容" });
  await expect(detail).toContainText("净工时");
  await expect(detail).toContainText(/09:00.*10:00/);
  const block = chart.locator(".fx-swim-block").first();
  await block.focus();
  await expect(page.getByRole("tooltip")).toContainText("已完成第");
  await block.press("Enter");
  const dialog = page.getByRole("dialog", { name: "可见协作者 · 工作动态" });
  await expect(dialog).toContainText(/09:00.*10:00/);
  await expect(dialog).toContainText("净工时 1 小时");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByLabel("流水图日期").fill("2026-10-11");
  await expect.poll(() => timelineDate).toBe("2026-10-11");
  await expect(chart.getByText("当天没有符合条件的工作记录。")).toBeVisible();
  await expect(page.locator(".team-activity-item")).toHaveCount(6);
  await page.getByLabel("流水图日期").fill("2026-10-12");
  await expect(chart.locator(".fx-swim-block")).toHaveCount(6);
  await expect(chart).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("team-timeline.png") });
});

test("member inspector uses compact retained sections rather than one long form", async ({ page }) => {
  await workspace(page);
  await page.route("**/api/organization", (route) => route.fulfill({ json: { organization: { id: "org", name: "测试组织" }, units: [], roles: [], professionalIdentities: [{ id: "identity", name: "产品设计", description: "设计协作标签" }], members: [{ membership: { id: memberId, status: "active", version: 1, orgUnitId: null, joinedAt: null }, user: { displayName: "分区验证成员", avatarUrl: null }, positionTitle: "设计", unitName: null, isOwner: false, professionalIdentities: [], accessRoles: [] }] } }));
  await page.goto("/organization"); await page.locator(".fx-member-card").click();
  const dialog = page.getByRole("dialog", { name: "分区验证成员 · 人员详情与编辑" });
  await dialog.getByLabel("岗位名称").fill("保留未保存的岗位内容");
  const tabs = dialog.getByRole("tablist", { name: "人员详情分区" });
  await tabs.getByRole("tab", { name: "专业身份", exact: true }).click();
  await expect(dialog.getByLabel("岗位名称")).not.toBeVisible();
  await dialog.getByLabel("产品设计").check();
  await tabs.getByRole("tab", { name: "访问权限", exact: true }).click();
  await tabs.getByRole("tab", { name: "岗位归属", exact: true }).click();
  await expect(dialog.getByLabel("岗位名称")).toHaveValue("保留未保存的岗位内容");
  await tabs.getByRole("tab", { name: "专业身份", exact: true }).click();
  await expect(dialog.getByLabel("产品设计")).toBeChecked();
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});

test("pulse floating readout follows keyboard selection and closes without obscuring the page", async ({ page }) => {
  await workspace(page); await page.goto("/");
  const figure = page.locator(".fx-pulse-chart");
  await figure.press("End"); await expect(page.getByRole("tooltip")).toContainText("2026-10-12");
  const tip = page.getByRole("tooltip"), box = await tip.boundingBox();
  expect(box!.width).toBeLessThanOrEqual(page.viewportSize()!.width - 16); expect(box!.x).toBeGreaterThanOrEqual(0);
  await figure.press("Escape"); await expect(tip).toHaveCount(0);
  await expect(page.locator(".fx-pulse-cursor")).toHaveCount(0);
});

test("structure canvas selects the hierarchy with keys and pulses the actual ancestor path", async ({ page }) => {
  await workspace(page);
  const projectId = "00000000-0000-4000-8000-000000000201", branchId = "00000000-0000-4000-8000-000000000202", rootId = "00000000-0000-4000-8000-000000000203", childId = "00000000-0000-4000-8000-000000000204";
  const nodes = [{ id: rootId, parentId: null, title: "画布上级" }, { id: childId, parentId: rootId, title: "画布子节点" }].map((node,index) => ({ ...node, projectId, branchId, type: "task", status: "in_progress", progress: "20", progressMode: "manual", weight: "1", version: 1, sortOrder: index, description: "", startAt: null, dueAt: null }));
  await page.route(`**/api/projects/${projectId}/tree`, (route) => route.fulfill({ json: { project: { id: projectId, key: "CANVAS", name: "画布验收项目" }, branches: [{ id: branchId, name: "主线", isDefault: true }], nodes, nodeAssignees: [], edges: [{ id: "delivery", sourceNodeId: childId, targetNodeId: rootId, type: "depends_on", label: "交付依据" }] } }));
  await page.goto(`/projects/${projectId}`);
  const root = page.locator(`.react-flow__node[data-id="${rootId}"]`);
  await expect(root).toBeVisible(); const position = await root.getAttribute("style");
  await root.focus(); await root.press("ArrowDown");
  await expect(page.locator(`.react-flow__node[data-id="${childId}"] .project-flow-node`)).toHaveClass(/is-selected/);
  await expect(page.locator(".project-hierarchy-active")).toHaveCount(1);
  await expect(page.locator(".project-path-pulse")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "聚焦节点", exact: true })).toBeEnabled();
  await page.getByRole("complementary", { name: "画布子节点 节点详情" }).getByRole("button", { name: "关闭", exact: true }).click();
  // The phone viewport virtualizes the parent after centering its child. Reveal
  // the complete tree before comparing node positions, independently of panning.
  await page.getByRole("button", { name: "查看全貌", exact: true }).click();
  await expect(root).toBeVisible();
  expect(await root.getAttribute("style")).toBe(position);
});

test("project canvas opens at a readable scale and retains every node in its overview and orientation controls", async ({ page }) => {
  await workspace(page);
  const projectId = "00000000-0000-4000-8000-000000000401", branchId = "00000000-0000-4000-8000-000000000402", rootId = "00000000-0000-4000-8000-000000000403";
  const nodes = [{ id: rootId, parentId: null, title: "项目交付主线" }, ...Array.from({ length: 7 }, (_, index) => ({ id: `00000000-0000-4000-8000-${String(index + 410).padStart(12, "0")}`, parentId: rootId, title: `第 ${index + 1} 个需要完整阅读的项目节点` }))]
    .map((item, index) => ({ ...item, projectId, branchId, type: "task", status: "in_progress", progress: "45", progressMode: "manual", weight: "1", version: 1, sortOrder: index, description: "", startAt: null, dueAt: null }));
  await page.route(`**/api/projects/${projectId}/tree`, (route) => route.fulfill({ json: { project: { id: projectId, key: "READ", name: "可读画布验收项目" }, branches: [{ id: branchId, name: "主线", isDefault: true }], nodes, nodeAssignees: [], edges: nodes.slice(1).map((item, index) => ({ id: `delivery-${index}`, sourceNodeId: item.id, targetNodeId: rootId, type: "depends_on", label: "前置交付" })) } }));
  await page.goto(`/projects/${projectId}`);
  const canvas = page.locator(".project-canvas"), root = page.locator(`.react-flow__node[data-id="${rootId}"]`);
  await expect(root).toBeVisible();
  await expect(page.getByLabel("当前缩放比例")).toHaveText("100%");
  const dimensions = await root.evaluate((element) => ({ width: element.clientWidth, height: element.clientHeight, cardWidth: element.querySelector(".project-flow-node")!.clientWidth, font: Number.parseFloat(getComputedStyle(element.querySelector(".project-flow-node-title")!).fontSize) }));
  expect(dimensions.width).toBe(272); expect(dimensions.height).toBe(200);
  expect(Math.abs(dimensions.width - dimensions.cardWidth)).toBeLessThanOrEqual(2); expect(dimensions.font).toBeGreaterThanOrEqual(14);
  await page.getByRole("button", { name: "查看全貌", exact: true }).click();
  await expect.poll(async () => Number.parseInt(await page.getByLabel("当前缩放比例").innerText(), 10)).toBeLessThan(100);
  await expect(page.locator(".project-flow-node")).toHaveCount(nodes.length);
  await expect(page.locator(".project-edge-label")).toHaveCount(0);
  await page.getByRole("button", { name: /节点关联/ }).click();
  await expect(page.locator(".project-edge-label")).toHaveCount(7);
  await expect(page.locator(".project-edge-label").first()).toContainText("依赖 · 前置交付");
  await page.getByRole("button", { name: "可读视图", exact: true }).click();
  await expect(page.getByLabel("当前缩放比例")).toHaveText("100%");
  const alternate = page.viewportSize()!.width <= 640 ? "横向" : "纵向";
  await page.getByRole("group", { name: "画布排布方向" }).getByRole("button", { name: alternate, exact: true }).click();
  await expect(canvas).toHaveAttribute("data-direction", alternate === "横向" ? "horizontal" : "vertical");
  await expect(root).toBeVisible();
  expect(await canvas.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await root.locator(".project-node-collapse").click();
  await expect(page.locator(".project-flow-node")).toHaveCount(1);
  await expect(root.locator(".project-node-collapse")).toHaveAttribute("aria-expanded", "false");
  await root.locator(".project-node-collapse").click();
  await expect(root.locator(".project-node-collapse")).toHaveAttribute("aria-expanded", "true");
});

test("creating an analysis refreshes its accepted job before opening the report panel", async ({ page }) => {
  await workspace(page); let created = false;
  const id = "00000000-0000-4000-8000-000000000301";
  await page.route("**/api/ai/reports", (route) => {
    if (route.request().method() === "POST") { created = true; return route.fulfill({ status: 202, json: { job: { id } } }); }
    return route.fulfill({ json: { items: created ? [{ job: { id, taskType: "weekly_summary", status: "queued", scope: {}, queuedAt: "2026-10-12T12:00:00+08:00" }, report: null }] : [] } });
  });
  await page.goto("/ai/compose"); await page.getByRole("button", { name: "生成所选洞察" }).click();
  await expect(page).toHaveURL(new RegExp(`/ai/reports/${id}`));
  await expect(page.getByRole("heading", { name: "报告任务", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "当前报告不可用" })).toHaveCount(0);
});

test("compact headers, unobstructed shortcuts and sticky browser settings at the review viewport", async ({ page }, info) => {
  if (info.project.name === "chromium") await page.setViewportSize({ width: 1227, height: 889 });
  await workspace(page);
  await page.goto("/");
  await expect(page.locator(".home-shortcuts a")).toHaveCount(3);
  await expect(page.locator(".onboarding-path")).not.toHaveAttribute("open", "");
  await expect(page.locator(".home-focus-card")).toBeInViewport();
  for (const link of await page.locator(".home-shortcuts a").all()) {
    expect(await link.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)) && element.scrollWidth <= element.clientWidth;
    })).toBe(true);
  }
  await page.screenshot({ path: info.outputPath("compact-home.png"), scale: "css", animations: "disabled" });
  await page.locator(".home-shortcuts a").first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.goto("/calendar");
  await expect(page.locator(".calendar-audit-card input")).toBeVisible();
  await expect(page.locator(".calendar-audit-card [data-ui=card-header]")).toHaveCount(0);
  await page.goto("/notification-preferences");
  await expect(page.locator(".fx-device-settings")).toBeVisible();
  await expect(page.locator(".app-page-title, .app-page-description")).toHaveCount(0);
  await expect(page.locator("main h1")).toHaveClass(/sr-only/);
  await expect(page.locator(".fx-category-settings [aria-pressed]").first()).toBeVisible();
  if (info.project.name === "chromium") {
    await page.evaluate(() => window.scrollTo(0, 320));
    await expect.poll(() => page.locator(".fx-device-settings").evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBe(72);
    await page.evaluate(() => window.scrollTo(0, 560));
    await expect.poll(() => page.locator(".fx-device-settings").evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBe(72);
  } else {
    const header = page.locator('.fx-device-settings > [data-ui="card-header"]');
    for (const scroll of [320, 620]) {
      await page.evaluate((y) => window.scrollTo(0, y), scroll);
      await expect.poll(() => header.evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBe(60);
    }
  }
  await expect(page.locator(".app-topbar")).not.toHaveClass(/is-auto-hidden/);
  await page.screenshot({ path: info.outputPath("notifications.png"), scale: "css", animations: "disabled" });
  await page.goto("/ai");
  if (page.viewportSize()!.width < 1024) {
    await expect(page.locator(".app-topbar .chat-toolbar button")).toHaveCount(3);
    await expect(page.locator(".app-page-header")).toHaveCount(0);
  } else {
    await expect(page.locator(".app-page-actions .workspace-section-link")).toHaveText(["对话", "报告历史", "新建分析", "工作记忆"]);
  }
  await expect(page.getByLabel("向 AI 提问", { exact: true })).toBeInViewport();
  await expect(page.locator(".ai-chat-card [data-ui=card-header]")).toHaveCount(0);
  const transcript = page.locator(".ai-chat-transcript");
  expect(await transcript.evaluate((el) => Math.abs(el.clientWidth - el.closest(".fx-page-content")!.clientWidth))).toBeLessThan(6);
  await page.screenshot({ path: info.outputPath("chat.png"), scale: "css", animations: "disabled" });
});

test("compact review is open and still requires explicit confirmation after each draft edit", async ({ page }, info) => {
  await workspace(page);
  if (!info.project.name.startsWith("mobile")) await page.setViewportSize({ width: 1227, height: 889 });
  await page.route("**/api/work-policy", route => route.fulfill({ json: { manualEntryLookbackDays: 7, timezone: "Asia/Shanghai", monthlyDeadlineEnabled: true, followingMonth: true, deadlineDay: 3, deadlineTime: "18:00" } }));
  await page.route("**/api/work-reviews/me?**", route => route.fulfill({ json: { draft: "核对十一月工作记录" } }));
  await page.goto("/work");
  const review = page.getByRole("region", { name: "提交规则与周期复核" });
  await expect(review.locator("details")).toHaveCount(0);
  await expect(review).toContainText("次月 3 日");
  const action = review.getByRole("button", { name: "生成本人可校对回顾" });
  await expect(action).toBeVisible();
  await review.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("review.png"), animations: "disabled", scale: "css" });
  await action.click();
  const save = review.getByRole("button", { name: "保存已校对回顾" });
  await expect(save).toBeDisabled();
  await review.getByRole("checkbox").check();
  await expect(save).toBeEnabled();
  await review.getByLabel("校对工作回顾").fill("再次调整草稿");
  await expect(save).toBeDisabled();
  await review.getByRole("checkbox").check();
  const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
  expect(download.suggestedFilename()).toContain("已校对工作回顾");
});

test("chat effort, measured usage, queue clock, folded submit and retry use actual request state", async ({ page }, info) => {
  await workspace(page);
  const mobile = info.project.name.startsWith("mobile");
  await page.setViewportSize(mobile ? { width: 360, height: 800 } : { width: 1227, height: 889 });
  await page.route("**/api/ai/chat-capabilities", route => route.fulfill({ json: { efforts: ["low", "medium", "high", "xhigh"] } }));
  const scope = { question: "汇总本月的投入与项目进展", conversationId: "primary", scope: "self", effort: "high", historyPool:37,windowTokens:1000000, usageDetails:{cachedInputTokens:1010,reasoningTokens:91} };
  const job = { id: reportId, taskType: "assistant_chat", status: "completed", queuedAt: "2026-10-12T11:58:00+08:00", startedAt: "2026-10-12T11:58:01+08:00", completedAt: "2026-10-12T11:58:04+08:00", scope, inputTokens: 1236, outputTokens: 364, sourceSummary: { historyCount:2, sourceCount:9,coverage:{computed:47,details:8} } };
  const running = { ...job, id: "active", status: "running", scope: { ...scope, question: "哪些事项还需要跟进？" }, queuedAt: "2026-10-12T11:59:59+08:00", startedAt: "2026-10-12T12:00:00+08:00", completedAt: null, inputTokens: null, outputTokens: null };
  const requests: Array<Record<string,unknown>> = [];
  await page.route("**/api/ai/reports**", route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { items: [{ job: running, report: null }, { job, report: { ...report, summary: "本月已核对 3 个项目，目前有 2 项工作等待确认。" } }] } });
    requests.push(route.request().postDataJSON());
    return requests.length === 1 ? route.fulfill({ status: 400, json: { message: "发送失败，请重试" } }) : route.fulfill({ status: 202, json: { job: { id: "accepted" } } });
  });
  await page.goto("/ai?conversation=primary");
  await expect(page.locator(".lattice i")).toHaveCount(9);
  await page.locator(".chat-meter button").click();
  await expect(page.locator(".chat-breakdown")).toContainText("引用历史 2 轮");
  await expect(page.locator(".chat-breakdown")).toContainText(/1,?236/);
  await expect(page.locator(".chat-meter button")).toContainText(/1,?600/);
  await expect(page.locator(".chat-breakdown")).toContainText(/输入中缓存命中 1,?010/);
  await expect(page.locator(".chat-breakdown")).toContainText("输出中推理 91");
  await expect(page.locator(".chat-breakdown")).toContainText("核算 47 条 · 附明细 8 条");
  await expect(page.locator(".chat-breakdown")).toContainText("引用历史 2 轮 / 可选 37 轮");
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({path:info.outputPath("token-receipt.png"),scale:"css",animations:"disabled"});
  const input = page.getByRole("textbox", { name: "向 AI 提问" });
  const initial = (await input.boundingBox())!.height;
  expect(initial).toBeLessThan(45);
  await input.fill("工作内容\n".repeat(11));
  expect((await input.boundingBox())!.height).toBeGreaterThan(initial);
  await input.fill("请列出下一步的任务");
  await page.getByRole("button", { name: "思考强度，默认" }).click();
  const slider = page.getByRole("slider", { name: "思考强度" });
  await slider.press("End");
  await expect(slider).toHaveAttribute("aria-valuetext", "超高");
  await expect(page.locator(".effort-panel")).toBeInViewport({ ratio: 1 });
  await expect.poll(async () => {
    const panel = (await page.locator(".effort-panel").boundingBox())!;
    return panel.y + panel.height <= (await input.boundingBox())!.y;
  }).toBe(true);
  await page.screenshot({ path: info.outputPath("effort.png"), animations: "disabled", scale: "css" });
  await page.getByRole("button", { name: "高", exact: true }).click();
  await expect(page.getByRole("button", { name: "思考强度，高" })).toBeVisible();
  if (mobile) expect((await page.locator(".ai-chat-input-surface").boundingBox())!.y + (await page.locator(".ai-chat-input-surface").boundingBox())!.height).toBeLessThan((await page.locator(".app-mobile-nav").boundingBox())!.y);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("conversation.png"), animations: "disabled", scale: "css" });
  await input.press("Control+Enter");
  await expect(page.getByRole("button", { name: "重试发送" })).toBeVisible();
  await expect(input).toHaveValue("请列出下一步的任务");
  await page.getByRole("button", { name: "重试发送" }).click();
  await expect(input).toHaveValue("");
  await expect(page.locator(".fold-send")).toHaveAttribute("data-stage", "fly");
  await expect(page.locator(".fold-send")).toHaveAttribute("data-stage", "done");
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ effort: "high", question: "请列出下一步的任务" });
  await page.getByRole("button", { name: "新建对话", exact: true }).click();
  await expect(page.getByRole("button", { name: "思考强度，默认" })).toBeVisible();
});

test("branch selection retains its route, separate fold control and keyboard tab switching", async ({ page }, info) => {
  await workspace(page);
  if (!info.project.name.startsWith("mobile")) await page.setViewportSize({ width: 1227, height: 889 });
  const units = [["root", null, "研发中心"], ["design", "root", "产品设计组"], ["child", "design", "移动体验组"], ["other", "root", "交付组"]].map(([id, parentId, name]) => ({ id, parentId, name, version: 1, description: null, leaderMembershipId: null, sortOrder: 1 }));
  await page.route("**/api/organization", route => route.fulfill({ json: { organization: { id: "org", name: "测试组织" }, units, roles: [], professionalIdentities: [], members: [] } }));
  await page.goto("/organization");
  const tabs = page.getByRole("tablist", { name: "组织视图" });
  await expect(tabs.locator("[role=tab]")).toHaveCount(4);
  expect(await tabs.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await tabs.getByRole("tab", { name: "组织树" }).click();
  const branch = page.getByRole("button", { name: "收起产品设计组的子单元" });
  await branch.click();
  await expect(page.locator(".organization-branch-fold[inert]")).toHaveCount(1);
  await page.getByRole("button", { name: "展开产品设计组的子单元" }).click();
  await page.screenshot({ path: info.outputPath("organization.png"), animations: "disabled", scale: "css" });
  await page.locator(".organization-tree-node").filter({ hasText: "移动体验组" }).click();
  await expect(page.locator(".organization-tree-item[data-trail]")).toHaveCount(3);
  const details = page.getByRole("dialog", { name: /移动体验组.*详情与编辑/ });
  await expect(details).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await tabs.getByRole("tab", { name: "组织树" }).press("ArrowRight");
  await expect(tabs.getByRole("tab", { name: "成员" })).toHaveAttribute("aria-selected", "true");
});

test("glass rail commits one drag destination and leaves normal link clicks intact", async ({ page }, info) => {
  await workspace(page);
  const mobile = info.project.name.startsWith("mobile");
  await page.setViewportSize(mobile ? { width: 813, height: 889 } : { width: 1227, height: 889 });
  await page.goto("/ai");
  const nav = page.getByRole("navigation", { name: mobile ? "移动端主导航" : "AI 工作区导航" });
  const from = nav.getByRole("link").first(), to = nav.getByRole("link").nth(1);
  await expect(to).toBeVisible();
  await expect(page.locator(".ai-chat-viewport")).toBeVisible();
  await from.press("ArrowRight");
  await expect(to).toBeFocused();
  await expect(page).toHaveURL(/\/ai$/);
  const a = (await from.boundingBox())!, b = (await to.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 10 });
  await expect(to).toHaveAttribute("data-preview", "true");
  await page.mouse.up();
  await expect(to).toHaveAttribute("aria-current", "page");
  await expect(nav).toHaveAttribute("data-lens", "");
  await expect(page.locator(".fx-page-content:not([inert])")).toContainText(mobile ? "手工录入" : report.title);
  await page.screenshot({ path: info.outputPath("glass.png"), animations: "disabled", scale: "css" });
  await from.click();
  await expect(from).toHaveAttribute("aria-current", "page");
});

test("a press raises the lens without moving link targets, including a short tap and reduced motion", async ({ page }, info) => {
  await workspace(page);
  await page.setViewportSize({ width: info.project.name.startsWith("mobile") ? 390 : 1227, height: 889 });
  const mobile=info.project.name.startsWith("mobile");
  await page.goto(mobile?"/ai/reports":"/ai");
  const rail = page.getByRole("navigation", { name: "AI 工作区导航" });
  const link = rail.getByRole("link",{name:mobile?"报告历史":"对话",exact:true});
  await expect(link).toBeVisible();
  const rect = (await link.boundingBox())!;
  const lift = () => rail.evaluate(node => Number(node.style.getPropertyValue("--lift")));
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await expect.poll(lift).toBeGreaterThan(.82);
  expect(await link.boundingBox()).toEqual(rect);
  expect(await rail.evaluate(node => parseFloat(node.style.getPropertyValue("--lens-h")))).toBeGreaterThan(rect.height + 8);
  await page.mouse.up();
  await expect.poll(lift).toBe(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.mouse.down();
  await expect(rail).toHaveAttribute("data-lifted", "true");
  await page.mouse.up();
  expect(await lift()).toBe(0);
});

test("manual entry opens with a visible spring and closes without an interactive ghost", async ({ page }) => {
  await workspace(page);
  await page.goto("/work");
  const opener = page.getByRole("button", { name: "手工录入", exact: true });
  await expect(opener).toBeVisible();
  await page.evaluate(() => {
    const root = document.documentElement;
    const watch = () => {
      const dialog = document.querySelector<HTMLElement>('[data-workspace-dialog="true"]');
      if (dialog) {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(dialog).transform);
        const sheet = matchMedia("(max-width: 600px)").matches;
        if (sheet ? matrix.f > 12 : matrix.a < .99) root.dataset.seenSpring = "yes";
        if ((sheet ? Math.abs(matrix.f) < .5 : matrix.a >= 1) && root.dataset.seenSpring) { root.dataset.landed = "yes"; return; }
      }
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  });
  await opener.click();
  await expect(page.locator("html")).toHaveAttribute("data-landed", "yes");
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  await expect(page.locator(".fx-dialog-backdrop")).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "补录一段真实工作" });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(el => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform);
    return [matrix.a, matrix.f];
  })).toEqual([1, 0]);
});

test("chat uses the full mobile typing width, top tools, readable navigation and live usage graphics", async ({page})=>{
  await workspace(page);
  const stats={count:4,chats:2,unknown:0,input:300,output:100,favorite:"assistant_chat",
    bins:[{label:0,input:200,output:80,count:3},{label:1,input:100,output:20,count:1}]};
  await page.route("**/api/assistant/usage",route=>route.fulfill({json:{today:stats,month:{...stats,input:400},year:stats}}));
  await page.setViewportSize({width:422,height:889});
  await page.goto("/ai");
  const field=page.getByLabel("向 AI 提问",{exact:true});
  await expect(field).toBeVisible();
  await expect(page.locator(".app-page-header")).toHaveCount(0);
  const longQuestion="根据我的日历，列出需要核对的问题。".repeat(135);
  await field.fill(longQuestion);
  await expect(field).toHaveValue(longQuestion);
  await field.fill("核对这条记录还有哪些问题，列出下一步安排。".repeat(6));
  for(const width of [320,360,390,422,768]){
    await page.setViewportSize({width,height:889});
    const frame=(await page.locator(".ai-chat-input-surface").boundingBox())!;
    const input=(await field.boundingBox())!;
    const controls=(await page.locator(".ai-chat-compose-footer").boundingBox())!;
    expect(input.width/frame.width).toBeGreaterThan(.90);
    expect(input.y+input.height).toBeLessThanOrEqual(controls.y+1);
    expect(controls.y+controls.height).toBeLessThanOrEqual((await page.locator(".app-mobile-nav").boundingBox())!.y+1);
  }
  await page.setViewportSize({width:422,height:889});
  await page.getByRole("button",{name:"更多",exact:true}).click();
  const tools = page.getByRole("dialog",{name:"更多工具"});
  await expect(tools).toBeVisible();
  await expect.poll(async()=>(await tools.boundingBox())?.y).toBeLessThan(80);
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"对话记录",exact:true}).click();
  await page.getByText("我的 AI 用量",{exact:false}).click();
  await expect(page.getByRole("img",{name:"输入 400，输出 100"})).toBeVisible();
  await page.getByRole("button",{name:"今天",exact:true}).click();
  await expect(page.getByRole("img",{name:"输入 300，输出 100"})).toBeVisible();
  const trend=page.getByRole("slider",{name:"查看用量趋势"});
  await expect(trend).toHaveAttribute("aria-valuetext","1时 · 1 次 · 120 tokens");
  await trend.press("ArrowLeft");
  await expect(trend).toHaveAttribute("aria-valuetext","0时 · 3 次 · 280 tokens");
  await page.keyboard.press("Escape");
  const rail=page.getByRole("navigation",{name:"移动端主导航"});
  await rail.getByRole("link",{name:"项目",exact:true}).click();
  await expect(page).toHaveURL(/projects/);
  const tab=rail.getByRole("link",{name:"今日",exact:true});
  await tab.click();
  await expect(page.locator(".fx-page-content")).toHaveCSS("opacity","1");
  await expect(page.locator(".fx-page-content")).toHaveCSS("filter","none");
  expect(await rail.locator("a svg").count()).toBe(await rail.locator("a").count());
  expect(await rail.locator("[data-label-only]").count()).toBe(0);
  await page.getByRole("button",{name:"打开导航",exact:true}).click();
  await expect(page.locator(".app-nav-link svg").first()).toBeVisible();
  expect(await page.locator(".app-nav-link [data-label-only]").count()).toBe(0);
});

test("glass chat keeps first and last messages readable across scroll, keyboard and draft changes", async ({ page }, info) => {
  await workspace(page);
  const conversationId = "chat_verify_scroll";
  const turns = Array.from({length: 9}, (_, n) => ({
    job: { id: "test-" + n, taskType:"assistant_chat", status:"succeeded", queuedAt:report.generatedAt,
      scope: {scope:"self",conversationId,question: "第 " + (9-n) + " 轮 · 这个月的交付与之前有什么联系？"} },
    report: {...report, summary:("先对照上次的交付记录，再检查这次修改的内容和测试结果。涉及同一模块，可以是后续维护。\n\n").repeat(6)+"第 "+(9-n)+" 轮结束。"},
  }));
  await page.route("**/api/ai/reports**", route => route.fulfill({json:{items:turns}}));
  await page.goto("/ai?conversation="+conversationId);
  const feed = page.getByRole("region", {name:"对话内容"});
  const field = page.getByLabel("向 AI 提问",{exact:true});
  const dock = page.locator(".ai-chat-dock");
  await expect(feed.locator(".ai-chat-answer")).toHaveCount(turns.length);
  const position = () => feed.evaluate(el => {
    const box = (selector:string) => document.querySelector(selector)!.getBoundingClientRect();
    const head = box(".app-topbar"), header = document.querySelector(".app-page-header")?.getBoundingClientRect();
    const last = box(".ai-chat-thread > :last-child"), first = box(".ai-chat-thread > :first-child");
    const input = box(".ai-chat-dock"), bar = box(".app-mobile-nav");
    return {
      top:Math.round(el.getBoundingClientRect().top),
      bottom:Math.round(el.getBoundingClientRect().bottom),
      screen: Math.round((visualViewport?.height ?? innerHeight)+(visualViewport?.offsetTop ?? 0)),
      headGap:first.top-Math.max(head.bottom,header?.bottom??0),
      footGap:input.top-last.bottom,
      dockGap:(bar.height?bar.top:innerHeight)-input.bottom,
      distance: el.scrollHeight-el.clientHeight-el.scrollTop,
      pageOverflow: document.documentElement.scrollWidth-document.documentElement.clientWidth,
    };
  });
  await expect.poll(async () => Math.abs((await position()).distance)).toBeLessThan(3);
  await expect.poll(async () => (await position()).footGap).toBeGreaterThan(5);
  const end = await position();
  expect(Math.abs(end.top)).toBeLessThanOrEqual(2);
  expect(Math.abs(end.bottom-end.screen)).toBeLessThanOrEqual(2);
  expect(end.pageOverflow).toBeLessThanOrEqual(0);
  expect(end.dockGap).toBeGreaterThan(2);
  const baseline = (await dock.boundingBox())!;
  await page.screenshot({path:info.outputPath("reading-end.png"),scale:"css",animations:"disabled"});
  await feed.evaluate(el=>{el.scrollTop=0;});
  const jump=page.getByRole("button",{name:"回到最新消息"});
  await expect(jump).toBeVisible();
  await expect.poll(async () => (await position()).headGap).toBeGreaterThan(3);
  expect(Math.abs((await dock.boundingBox())!.y-baseline.y)).toBeLessThan(2);
  await page.screenshot({path:info.outputPath("reading-start.png"),scale:"css",animations:"disabled"});
  await field.fill("对照本月的工时和上个月已完成的功能，说明这次返修新增的工作。\n".repeat(8));
  await expect.poll(async () => (await position()).headGap).toBeGreaterThan(3);
  await jump.click();
  await expect.poll(async () => Math.abs((await position()).distance)).toBeLessThan(3);
  await expect.poll(async () => (await position()).footGap).toBeGreaterThan(5);
  if (page.viewportSize()!.width < 1024) {
    const original = page.viewportSize()!;
    await field.focus();
    await page.setViewportSize({width:original.width,height:390});
    await expect(page.locator(".app-mobile-nav")).toBeHidden();
    await expect.poll(async () => (await position()).footGap).toBeGreaterThan(3);
    await expect.poll(async () => (await position()).dockGap).toBeGreaterThan(0);
    await page.screenshot({path:info.outputPath("short-screen.png"),scale:"css",animations:"disabled"});
    await page.setViewportSize(original);
    await field.blur();
    await expect(page.locator(".app-mobile-nav")).toBeVisible();
    await expect.poll(async () => (await position()).footGap).toBeGreaterThan(3);
  }
});

test("device push distinguishes vendor failure, retry and subscription state from category preferences", async ({page}, info) => {
  await workspace(page);
  const endpoint = "https://push.example.test/only-this-device";
  await page.addInitScript(({endpoint})=>{
    let allowed=false;
    let registered=false;
    let attempts=0;
    const sub = { endpoint, unsubscribe:async()=>{registered=false;return true;},
      toJSON:()=>({endpoint,keys:{p256dh:"p256dh",auth:"auth"}}) };
    const registration = { active:{},pushManager:{
      getSubscription:async()=>registered?sub:null,
      subscribe:async()=>{
        attempts++;
        if(attempts<=2) throw new DOMException("Registration failed - push service error","AbortError");
        registered=true;return sub;
      },
    }};
    Object.defineProperty(navigator,"serviceWorker",{configurable:true,value:{
      register:async()=>registration,ready:Promise.resolve(registration),getRegistration:async()=>registration,
    }});
    Object.defineProperty(window,"PushManager",{configurable:true,value:class{}});
    Object.defineProperty(window,"Notification",{configurable:true,value:{
      get permission(){return allowed?"granted":"default";},
      requestPermission:async()=>{allowed=true; return "granted";},
    }});
  },{endpoint});
  let active=false;
  let preferenceWrites=0;
  const calls:string[]=[];
  const { createHash } = await import("node:crypto");
  const hash=createHash("sha256").update(endpoint).digest("hex");
  await page.route("**/api/notification-preferences**",route=>{
    if(route.request().method()!=="GET")preferenceWrites++;
    return route.fulfill({json:{items:[],emailConfigured:true,emailVerified:true}});
  });
  await page.route("**/api/push/configuration",route=>route.fulfill({json:{
    available:true, publicKey:Buffer.from([4,...Array(64).fill(1)]).toString("base64url"),
    activeSubscriptions: active?[{endpointHash:hash}]:[{endpointHash:"different-browser"}],
  }}));
  await page.route("**/api/push/subscriptions",route=>{
    expect(route.request().postDataJSON().endpoint).toBe(endpoint);
    calls.push(route.request().method());
    active=route.request().method()==="POST";return route.fulfill({json:{}});
  });
  await page.goto("/notification-preferences");
  const button=(name:string)=>page.getByRole("button",{name,exact:true});
  await button("启用本设备推送").click();
  await expect(page.getByText(/无法连接浏览器的推送服务/)).toBeVisible();
  await expect(page.getByText(/Registration failed/i)).toHaveCount(0);
  await expect(button("关闭本设备推送")).toHaveCount(0);
  expect(calls).toEqual([]);
  await page.screenshot({path:info.outputPath("push-retry.png"),scale:"css",animations:"disabled"});
  await button("重试连接").click();
  await expect(button("关闭本设备推送")).toBeEnabled();
  await expect(page.getByText(/无法连接浏览器的推送服务/)).toHaveCount(0);
  expect(calls).toEqual(["POST"]);
  await button("关闭本设备推送").click();
  await expect(button("启用本设备推送")).toBeEnabled();
  expect(calls).toEqual(["POST","DELETE"]);
  expect(preferenceWrites).toBe(0);
});

test("long team topics stay inside their columns and can be opened at every width", async({page},info)=>{
  await workspace(page);
  await page.route("**/api/me",async route=>{
    await route.fulfill({json:{user:{id:"owner",membershipId:memberId,organizationId:"org",displayName:"测试负责人",timezone:"Asia/Shanghai",isOwner:true},
      permissions:["work.view_own","work.view_full_scope","ai.team_analysis","analytics.view_team"].map(permission=>({permission,scopeKind:"organization",scopeId:null}))}});
  });
  const title="跨月份的原有模块交付与返修记录".repeat(13)+"_branch_"+"ABC".repeat(41);
  const latest={id:reportId,version:1,content:title,project:"数据平台",node:"导出",date:"2026-12-26"};
  const usual={records:15,sufficient:false,medianSeconds:6000,overnight:1,lagSeconds:50};
  await page.route("**/api/ai/work-history**",route=>route.fulfill({json:{
    assignments:[],records:15,windowDays:180,through:"2026-12-27",zone:"Asia/Shanghai",months:[],
    people:[{id:"m1",name:"样例同事",recentTopics:[{name:title,count:15}],earlierTopics:[],
      related:[],latest,from:"2026-11-15",to:latest.date,daily:{active:10,medianSeconds:10000,medianRecords:1},
      startsByHour:Array(24).fill(1),usual,recent:usual,months:[],locked:10}],
  }}));
  await page.goto("/ai/memory/team");
  const preview=page.locator(".ws-members button span");
  await expect(preview).toContainText(title);
  const fits=async()=>expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  for(const width of [1153,1024,390,320]){
    await page.setViewportSize({width,height:844});
    await fits();
    const row=await preview.boundingBox();
    expect(row!.height).toBeLessThan(60);
    expect(row!.width).toBeLessThan(width);
  }
  await page.screenshot({path:info.outputPath("team-narrow.png"),scale:"css",animations:"disabled"});
  await page.getByRole("button",{name:/样例同事/}).click();
  await expect(page.locator(".ws-current .ws-ref a")).toContainText(title);
  await fits();
});

test.describe("service worker", () => {
  test.use({ serviceWorkers: "allow" });
  test("installed shell activates a real worker and provides usable home screen assets", async ({page})=>{
    const manifest=await (await page.request.get("/manifest.webmanifest")).json();
    expect(manifest.display).toBe("standalone");
    for(const size of [192,512]){
      const icon=manifest.icons.find((i:{sizes:string})=>i.sizes===size+"x"+size);
      const image=await page.request.get(icon.src);
      expect(image.headers()["content-type"]).toContain("image/png");
      const buffer=await image.body();
      expect([buffer.readUInt32BE(16),buffer.readUInt32BE(20)]).toEqual([size,size]);
    }
    await page.goto("/login");
    await expect(page.locator("link[rel=apple-touch-icon]")).toHaveCount(1);
    await page.evaluate(async()=>{
      await navigator.serviceWorker.register("/sw.js",{scope:"/"});
    });
    await expect.poll(()=>page.evaluate(async()=>{
      const reg=await navigator.serviceWorker.getRegistration("/");
      return [reg?.active?.state,reg && new URL(reg.scope).pathname];
    })).toEqual(["activated","/"]);
  });
});
