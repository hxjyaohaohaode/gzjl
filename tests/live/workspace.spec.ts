import { liveOrigin } from "./runtime.js";
import { expect, test, type Page, type APIRequestContext } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApprovalCards, openWorkCards, wizardStep } from "../e2e/workspace-flows.js";
import { workspaceRouteFamily } from "../../apps/web/src/workspace-route-family.js";

const password = "Acceptance-Only-Password-2026!";
async function call(client: APIRequestContext, method: string, path: string, data?: unknown) {
  const headers: Record<string, string> = {};
  if (method !== "GET") headers["x-csrf-token"] = (await (await client.get("/api/auth/csrf")).json()).csrfToken;
  const response = await client.fetch(path, { method, headers, ...(data === undefined ? {} : { data }) });
  expect(response.ok(), `${method} ${path}: ${await response.text()}`).toBeTruthy();
  return response.status() === 204 ? undefined : response.json();
}
async function login(page: Page, email: string) {
  await page.bringToFront();
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  await page.getByLabel("邮箱或手机号").fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(liveOrigin + "/");
  // The isolated API uses a fixed December date. Finish each profile's actual
  // invitation before switching windows or replacing the home document.
  const invitation = page.locator("dialog.annual-screen[open]");
  const later = invitation.frameLocator("iframe").getByRole("button", { name: "稍后再看" });
  await expect(later).toBeVisible({ timeout: 20_000 });
  await later.click();
  await expect(invitation).toHaveCount(0);
}

// Track the current document's fetch lifetime, including body completion and
// cancellation. A protocol-level Request can outlive the document that issued
// it, particularly after rapid refetches of /api/me. This observer lives and
// dies with the document. No request, response, status or deadline is mocked.
async function trackDocumentReads(page: Page) {
  await page.addInitScript(() => {
    const active = new Map<number, string>();
    let sequence = 0, changed = performance.now();
    const track = (label: string) => {
      const number = ++sequence;
      active.set(number, label);
      changed = performance.now();
      return () => {
        if (active.delete(number)) changed = performance.now();
      };
    };
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const req = input instanceof Request ? input : null;
      const url = new URL(req?.url ?? String(input), location.href);
      const response = original(input, init);
      if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return response;
      const done = track((init?.method ?? req?.method ?? "GET") + " " + url.pathname);
      void response.then(res => res.clone().arrayBuffer()).then(done, done);
      return response;
    };
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      const done = track("XHR");
      this.addEventListener("loadend", done, { once: true });
      try { send.call(this, body); }
      catch (error) { done(); throw error; }
    };
    Object.defineProperty(window, "__currentApiReads", {
      value: () => active.size ? [...active.values()] : performance.now() - changed >= 300 ? [] : ["finishing refresh"],
    });
  });
  return async (path?: string) => {
    await page.bringToFront();
    await expect.poll(() => page.evaluate(() =>
      (window as Window & typeof globalThis & { __currentApiReads: () => string[] }).__currentApiReads()), {
      message: "Finish current API reads before replacing the workspace document",
      intervals: [100, 150, 200],
    }).toEqual([]);
    if (path) await page.goto(path);
    else await page.reload();
  };
}

async function visitWorkspaceRoute(page: Page, path: string) {
  if (new URL(page.url()).pathname === path) return;
  const frame = await page.locator(".app-shell").elementHandle();
  if (path === "/ai/reports" && page.viewportSize()!.width < 1024 && await page.locator(".ai-chat-viewport").isVisible()) {
    await page.getByRole("button",{name:"对话记录",exact:true}).click();
    await expect(page.getByRole("dialog").getByRole("link",{name:"报告历史",exact:true})).toBeVisible();
  }
  const contentLink = page.locator(`main a[href="${path}"]:visible, [role="dialog"] a[href="${path}"]:visible, dialog a[href="${path}"]:visible`).first();
  if (await contentLink.count()) {
    await contentLink.click();
  } else {
    if (page.viewportSize()!.width < 1024) await page.getByRole("button", { name: "打开导航", exact: true }).click();
    await page.locator(`.app-sidebar a[href="${path}"]`).click();
  }
  await expect(page).toHaveURL(liveOrigin + path);
  await expect(page.locator("#main-content .fx-page-content:not([inert])")).toHaveAttribute("data-workspace", workspaceRouteFamily(path));
  await expect(page.locator('#main-content > [data-ui="orientation"], #main-content nav[aria-label="当前位置"]')).toHaveCount(0);
  await expect(page.locator("#main-content .fx-page-content[inert], #main-content .fx-region-host > [inert]")).toHaveCount(0);
  expect(await frame!.evaluate((element) => element.isConnected), `${path} preserves the application frame`).toBe(true);
}

test("real API, database and file bytes connect the employee and management workspaces", async ({ page: owner, browser }, testInfo) => {
  // This scenario includes persisted business flows and 46 route audits through
  // real navigation and its entrance/exit motion. Give WebKit a bounded total budget; individual
  // action and assertion timeouts remain unchanged.
  test.setTimeout(testInfo.project.use.browserName === "webkit" ? 360_000 : 240_000);
  const errors: string[] = [];
  const inspectErrors = (page: Page) => {
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("response", (response) => { if (response.status() >= 500 && response.url().includes("/api/")) errors.push(`${response.status()} ${response.url()}`); });
  };
  inspectErrors(owner);
  const loadOwner = await trackDocumentReads(owner);
  await login(owner, "owner@acceptance.test");
  const suffix = testInfo.project.name.replaceAll("-", "");
  const employeeEmail = `${suffix}@acceptance.test`;
  const invitation = await call(owner.request, "POST", "/api/organization/invitations", { displayName: `验收员工${suffix}`, email: employeeEmail, deliveryMode: "manual", orgUnitId: null });
  const employeeContext = await browser.newContext({ baseURL: liveOrigin, viewport: owner.viewportSize(), timezoneId: "Asia/Shanghai", isMobile: testInfo.project.use.isMobile ?? false, hasTouch: testInfo.project.use.hasTouch ?? false });
  const employee = await employeeContext.newPage();
  inspectErrors(employee);
  const loadEmployee = await trackDocumentReads(employee);
  const relayedPaths = new Set<string>();
  const uploadSuffix = process.env.TEST_RESUMABLE === "1" ? "parts/0" : "upload";
  employee.on("response", (response) => {
    if (response.request().method() === "PUT" && response.status() === (process.env.TEST_RESUMABLE === "1" ? 200 : 204)) relayedPaths.add(new URL(response.url()).pathname);
  });
  try {
    const token = new URLSearchParams(new URL(invitation.manualLink).hash.slice(1)).get("token");
    expect(token).toBeTruthy();
    await call(employee.request, "POST", "/api/auth/invitations/accept", { token, password });
    await login(employee, employeeEmail);
    const me = await call(employee.request, "GET", "/api/me");
    expect(me.permissions.some((grant: { permission: string }) => grant.permission === "project.manage")).toBe(false);
    expect((await employee.request.get("/api/approvals")).status()).toBe(403);
    await call(owner.request, "PUT", `/api/payroll/members/${me.user.membershipId}/plan`, { name: "验收时薪", type: "hourly", baseAmount: "100.00", effectiveFrom: new Date(Date.now() - 7 * 86400_000).toISOString(), rules: [] });
    const created = await call(owner.request, "POST", "/api/projects", { key: `P${suffix}`, name: `全链路验收${suffix}` });
    const projectId = created.project.id;
    const { node } = await call(owner.request, "POST", `/api/projects/${projectId}/nodes`, { branchId: created.branch.id, parentId: created.root.id, title: "手机和桌面真实交付任务", type: "task", progressMode: "manual", sortOrder: 1 });
    await Promise.all([loadOwner(`/projects/${projectId}`), loadEmployee("/projects")]);
    await employee.getByRole("button", { name: `加入项目 全链路验收${suffix}` }).click();
    await employee.getByRole("link").filter({ hasText: `全链路验收${suffix}` }).click();
    await employee.getByText("手机和桌面真实交付任务", { exact: true }).first().click();
    await employee.getByRole("button", { name: "认领此节点" }).click();
    await expect(employee.getByText("你已认领此节点，可在添加工作记录时同步完成度。")).toBeVisible();
    await expect.poll(async () => (await call(owner.request, "GET", `/api/projects/${projectId}/tree`)).nodeAssignees.some((item: { membershipId: string }) => item.membershipId === me.user.membershipId)).toBe(true);
    const secondProject = await call(owner.request, "POST", "/api/projects", { key: "Q" + suffix, name: "第二项目" + suffix });
    const secondNode = (await call(owner.request, "POST", "/api/projects/" + secondProject.project.id + "/nodes", { branchId: secondProject.branch.id, parentId: secondProject.root.id, title: "跨项目同步验收", type: "task", progressMode: "manual", sortOrder: 1 })).node;
    await call(employee.request, "POST", "/api/projects/" + secondProject.project.id + "/members/self", {});
    // Joining a project broadcasts a refresh. Navigate like a member instead
    // of unloading the old document while that refresh is arriving in WebKit.
    await employee.bringToFront();
    const closeDetails = employee.getByRole("button", { name: "关闭节点详情", exact: true });
    if (await closeDetails.isVisible()) {
      await employee.keyboard.press("Escape");
      await expect(closeDetails).toBeHidden();
    }
    await visitWorkspaceRoute(employee, "/work");
    await employee.getByRole("button", { name: "手工录入" }).click();
    await wizardStep(employee, 1);
    await employee.getByLabel("工作内容").fill(`真实验收交付${suffix}`);
    await wizardStep(employee, 2);
    const selectWorkFiles = async (files: { name: string; mimeType: string; buffer: Buffer }[]) => {
      const chooser = employee.waitForEvent("filechooser");
      await employee.locator(".work-direct-file").click();
      await (await chooser).setFiles(files);
    };
    const imageName = "断线验收-真实字节.png";
    await selectWorkFiles([{ name: imageName, mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tOIAAAAASUVORK5CYII=", "base64") }]);
    await expect(employee.getByRole("img", { name: `待上传图片：${imageName}` })).toBeVisible();
    await selectWorkFiles([
      { name: "交付说明.txt", mimeType: "text/plain", buffer: Buffer.from("手机工时附件验收") },
      { name: "误选.txt", mimeType: "text/plain", buffer: Buffer.from("remove") },
      { name: "空文件.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) },
    ]);
    await expect(employee.getByRole("alert")).toContainText("是空文件");
    await employee.getByRole("button", { name: "移除文件 误选.txt" }).click();
    await expect(employee.locator(".evidence-local-preview header strong")).toHaveText([imageName, "交付说明.txt"]);
    await wizardStep(employee, 3);
    await employee.getByLabel("关联项目（可选）", { exact: true }).selectOption(projectId);
    await employee.getByLabel("关联 手机和桌面真实交付任务", { exact: true }).check();
    await employee.getByLabel("更新 手机和桌面真实交付任务 的进度").check();
    await employee.getByRole("button", { name: "75%", exact: true }).click();
    await expect(employee.getByLabel("手机和桌面真实交付任务完成度", { exact: true })).toHaveValue("75");
    await employee.getByLabel("关联项目（可选）", { exact: true }).selectOption(secondProject.project.id);
    await employee.getByLabel("关联 跨项目同步验收", { exact: true }).check();
    await employee.getByLabel("更新 跨项目同步验收 的进度").check();
    await employee.getByLabel("跨项目同步验收完成度", { exact: true }).fill("50");
    await wizardStep(employee, 4);
    await expect(employee.locator(".fx-work-review")).toContainText(`${imageName}、交付说明.txt`);
    await employee.getByRole("button", { name: "保存云端计划" }).click();
    await expect(employee.getByRole("alert")).toContainText("已有待保存的证据");
    expect(await employee.locator("form").filter({ has: employee.getByRole("button", { name: "保存真实工时草稿" }) }).locator("input, textarea, select").evaluateAll((fields) => fields.filter((field) => !(field as HTMLInputElement).checkValidity()).map((field) => ({ html: field.outerHTML, error: (field as HTMLInputElement).validationMessage })))).toEqual([]);
    await employee.getByRole("button", { name: "保存真实工时草稿" }).click();
    await expect(employee.getByText("已保存 1 段工作。", { exact: true })).toBeVisible();
    const { items: records } = await call(employee.request, "GET", "/api/work-sessions?limit=10");
    const record = records.find((item: { content: string }) => item.content === `真实验收交付${suffix}`);
    const proof = await call(employee.request, "GET", `/api/work-sessions/${record.id}/attachments`);
    expect(proof.items).toHaveLength(2);
    const png = proof.items.find((item: { originalName: string }) => item.originalName === imageName);
    const note = proof.items.find((item: { originalName: string }) => item.originalName === "交付说明.txt");
    expect(png).toMatchObject({ status: "available", kind: "file" });
    expect(relayedPaths.has(`/api/attachments/${png.id}/versions/${png.version}/${uploadSuffix}`)).toBe(true);
    expect(note).toMatchObject({ status: "available", kind: "file" });
    expect(await (await employee.request.get(`/api/attachments/${note.id}/open?mode=download`)).text()).toBe("手机工时附件验收");
    const tree = await call(owner.request, "GET", `/api/projects/${projectId}/tree`);
    expect(Number(tree.nodes.find((item: { id: string }) => item.id === node.id).progress)).toBe(75);
    const secondTree = await call(owner.request, "GET", "/api/projects/" + secondProject.project.id + "/tree");
    expect(Number(secondTree.nodes.find((item: { id: string }) => item.id === secondNode.id).progress)).toBe(50);
    expect(record.projectLinks).toHaveLength(2);
    await openWorkCards(employee);
    await employee.getByRole("button", { name: "提交审核", exact: true }).click();
    await expect.poll(async () => (await call(owner.request, "GET", "/api/approvals")).items.some((item: { session: { id: string } }) => item.session.id === record.id)).toBe(true);
    const teamDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(record.startAt));
    const teamQuery = new URLSearchParams({ q: record.content });
    const timelinePath = `/api/team-activity/timeline?date=${teamDate}&${teamQuery}`;
    const employeeFeed = await call(employee.request, "GET", `/api/team-activity?${teamQuery}`);
    expect(employeeFeed).toMatchObject({ canViewTiming: false, items: [expect.objectContaining({ id: record.id, content: record.content })] });
    expect(employeeFeed.items[0]).not.toHaveProperty("timing");
    expect((await employee.request.get(timelinePath)).status()).toBe(403);
    const adminTimeline = await call(owner.request, "GET", timelinePath);
    expect(adminTimeline.items).toEqual([expect.objectContaining({ id: record.id, netSeconds: record.netSeconds })]);
    expect(new Date(adminTimeline.items[0].startAt).toISOString()).toBe(new Date(record.startAt).toISOString());
    await loadOwner("/approvals");
    await openApprovalCards(owner);
    await owner.getByRole("button", { name: "查看工作与附件" }).click();
    await expect(owner.getByText(imageName, { exact: true }).first()).toBeVisible();
    const downloaded = await owner.request.get(`/api/attachments/${png.id}/open?mode=download`);
    expect(downloaded.ok()).toBe(true);
    expect((await downloaded.body()).toString("base64")).toBe("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tOIAAAAASUVORK5CYII=");
    await owner.getByRole("button", { name: "批准", exact: true }).click();
    await expect.poll(async () => (await call(owner.request, "GET", "/api/approvals")).items.length).toBe(0);
    await loadEmployee();
    await expect(employee.getByText("已批准", { exact: true }).first()).toBeVisible();
    const payroll = await call(employee.request, "GET", "/api/payroll/me");
    expect(payroll.livePreview).toBeTruthy();
    expect(Number(payroll.livePreview.approvedSeconds)).toBeGreaterThan(0);
    const search = await call(employee.request, "GET", `/api/search?q=${encodeURIComponent(`真实验收交付${suffix}`)}`);
    expect(JSON.stringify(search)).toContain(record.id);

    // Reimbursements must travel through evidence and approval without adding work.
    const management = await call(owner.request, "GET", "/api/payroll/management");
    const period = management.periods.find((item: { automatic: boolean; startsAt: string; endsAt: string }) => item.automatic && Date.parse(item.startsAt) <= Date.now() && Date.parse(item.endsAt) > Date.now());
    expect(period).toBeTruthy();
    // The employee just reloaded /work to verify persistence. Follow the
    // real navigation link so the socket's first reconciliation can finish
    // on that same document, even if it starts after the last HTTP read.
    // The owner still exercises a direct link to the settlement period.
    await Promise.all([visitWorkspaceRoute(employee, "/reimbursements"), loadOwner("/payroll-management/periods")]);
    await expect(owner.getByRole("heading", { name: "月度薪资", exact: true })).toBeVisible();
    await expect(owner.getByText("新建结算周期", { exact: true })).toHaveCount(0);
    await expect(owner.getByRole("button", { name: "计算并查看薪资总览" })).toHaveCount(0);
    await employee.getByRole("button", { name: "申请报销", exact: true }).click();
    const claimTitle = `交通报销${suffix}${"InvoiceNumber12345".repeat(5)}`;
    await employee.getByLabel("报销事项", { exact: true }).fill(claimTitle);
    await employee.getByLabel("发生日期").fill(new Date().toISOString().slice(0, 10));
    await employee.getByLabel("报销金额").fill("128.35");
    await employee.getByLabel("用途说明").fill("隔离环境的客户现场交通凭证验收");
    await employee.getByRole("button", { name: "保存草稿并添加凭证" }).click();
    const claimHeading = employee.locator(".reimbursement-summary strong").filter({ hasText: claimTitle });
    await expect(claimHeading).toBeVisible();
    expect(await claimHeading.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await employee.getByRole("button", { name: "提交报销审批" }).click();
    await expect(employee.getByRole("alert")).toContainText("请先添加至少一项");
    // Exercise the real authenticated relay with the browser-to-storage path offline.
    const intent = employee.waitForResponse((response) => response.url().includes("/attachments/upload-intent") && response.status() === 201);
    await employee.locator('input[type="file"]').setInputFiles([
      { name: "断线验收-报销凭证.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tOIAAAAASUVORK5CYII=", "base64") },
      { name: "断线验收-凭证原件.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(2_000_000, 61) },
    ]);
    const evidenceList = new URL((await intent).url()).pathname.replace("/upload-intent", "");
    await expect.poll(async () => (await call(employee.request, "GET", evidenceList)).items.map((item: { status: string }) => item.status)).toEqual(["available", "available"]);
    for (const item of (await call(employee.request, "GET", evidenceList)).items) {
      expect(relayedPaths.has(`/api/attachments/${item.id}/versions/${item.version}/${uploadSuffix}`)).toBe(true);
    }
    await employee.getByPlaceholder("粘贴简短文字证据、会议纪要、命令输出或说明…").fill(`交通发票${suffix}：128.35元`);
    await employee.getByRole("button", { name: "保存文字", exact: true }).click();
    await expect(employee.getByText(`交通发票${suffix}：128.35元`, { exact: true }).first()).toBeVisible();
    await employee.getByRole("button", { name: "提交报销审批" }).click();
    await expect(employee.locator(".reimbursement-summary")).toContainText("待审批");
    // The payroll page refreshes while a submission is processed. Use the
    // actual navigation and wait for this claim, not system-wide network idle.
    await visitWorkspaceRoute(owner, "/approvals");
    await visitWorkspaceRoute(owner, "/approvals/reimbursements");
    await owner.locator(".reimbursement-summary").filter({ hasText: `交通报销${suffix}` }).click();
    await owner.getByLabel("计入薪资周期").selectOption(period.id);
    await owner.getByRole("button", { name: "批准并计入薪资", exact: true }).click();
    await expect(owner.getByText("暂无待审批报销。")).toBeVisible();
    await loadEmployee();
    await expect(employee.locator(".reimbursement-summary")).toContainText("已批准");
    expect((await call(employee.request, "GET", "/api/work-sessions?limit=100")).items).toHaveLength(records.length);
    const calculateCsrf = (await (await owner.request.get("/api/auth/csrf")).json()).csrfToken;
    const premature = await owner.request.post(`/api/pay-periods/${period.id}/calculate`, { headers: { "x-csrf-token": calculateCsrf } });
    expect(premature.status()).toBe(409);
    expect((await premature.json()).message).toContain("尚未结束");
    const calculated = await call(employee.request, "GET", "/api/payroll/me");
    expect(JSON.stringify(calculated)).toContain("128.35");

    // Exercise every timer transition through the UI against persisted state.
    await visitWorkspaceRoute(employee, "/work");
    await employee.getByLabel("准备做什么").fill(`计时状态验收${suffix}`);
    await employee.getByRole("button", { name: "开始计时", exact: true }).click();
    await employee.getByRole("button", { name: "暂停", exact: true }).click();
    await employee.getByRole("button", { name: "继续", exact: true }).click();
    await employee.getByRole("button", { name: "休息", exact: true }).click();
    await employee.getByRole("button", { name: "结束休息", exact: true }).click();
    const running = (await call(employee.request, "GET", "/api/timer")).timer;
    await expect.poll(() => Date.now() - new Date(running.stateChangedAt).getTime()).toBeGreaterThan(1200);
    await employee.getByRole("button", { name: "结束并生成工时", exact: true }).click();
    await expect(employee.getByRole("button", { name: "开始计时", exact: true })).toBeVisible();
    const timed = (await call(employee.request, "GET", "/api/work-sessions?limit=100")).items.find((item: { content: string }) => item.content === `计时状态验收${suffix}`);
    expect(timed.source).toBe("timer");
    expect(timed.netSeconds).toBeGreaterThan(0);
    const range = new URLSearchParams({ from: new Date(Date.now() - 2 * 86400_000).toISOString(), to: new Date(Date.now() + 2 * 86400_000).toISOString() });
    const totalsBefore = (await call(employee.request, "GET", `/api/analytics/summary?${range}`)).totals;
    await call(employee.request, "POST", "/api/work-plans", { source: "manual", content: `未来计划${suffix}`, startAt: new Date(Date.now() + 3600_000).toISOString(), endAt: new Date(Date.now() + 7200_000).toISOString(), timezone: "Asia/Shanghai", breaks: [] });
    expect((await call(employee.request, "GET", `/api/analytics/summary?${range}`)).totals).toEqual(totalsBefore);
    const exported = await owner.request.get(`/api/exports/work-sessions.csv?${range}`);
    expect(exported.ok()).toBe(true);
    expect(await exported.text()).toContain(`真实验收交付${suffix}`);
    expect(await exported.text()).not.toContain(`未来计划${suffix}`);

    const inventory: unknown[] = [];
    for (const [role, page, paths] of [
      ["owner", owner, ["/", "/work", "/calendar", "/projects", `/projects/${projectId}`, "/team", "/analytics", "/payroll", "/payroll/breakdown", "/payroll/hours", "/payroll/trends", "/payroll/history", "/payroll-management", "/payroll-management/plans", "/payroll-management/periods", "/payroll-management/settings", "/reimbursements", "/organization/work-policy", "/ai", "/ai/reports", "/ai/compose", "/ai/settings", "/approvals", "/approvals/returned", "/approvals/recheck", "/approvals/trail", "/approvals/reimbursements", "/organization", "/security", "/notification-preferences", "/imports"]],
      ["employee", employee, ["/", "/work", "/calendar", "/projects", `/projects/${projectId}`, "/team", "/analytics", "/payroll", "/payroll/breakdown", "/payroll/hours", "/payroll/trends", "/payroll/history", "/reimbursements", "/ai", "/ai/reports", "/ai/compose", "/security", "/notification-preferences"]],
    ] as const) {
      for (const path of paths) {
        // Audit the same client-side navigation users perform, including the
        // mobile drawer. Replacing a document while its realtime refetch starts
        // makes WebKit misreport cancelled same-origin requests as CORS errors:
        // https://github.com/microsoft/playwright/issues/43120
        // Direct links and reloads remain exercised by the business flows above.
        await visitWorkspaceRoute(page, path);
        await expect(page.locator("#main-content")).toBeVisible();
        await expect(page.locator("main .animate-spin")).toHaveCount(0);
        if (role === "owner" && path === "/organization") {
          const response = page.waitForResponse((item) => new URL(item.url()).pathname === "/api/organization/permission-overview");
          await page.getByRole("tab", { name: "权限全景", exact: true }).click();
          const permissions = await response;
          expect(permissions.ok()).toBe(true);
          expect((await permissions.json()).bindings.some((binding: { permission: string }) => binding.permission === "work.review")).toBe(true);
          await page.getByRole("button", { name: "谁能审核工时？", exact: true }).click();
          await expect(page.getByRole("region", { name: "真实权限查询" })).toContainText("当前有效成员授权");
        }
        if (testInfo.project.use.isMobile && path === "/calendar") {
          const filters = page.getByRole("button", { name: "日期与筛选" });
          await expect(filters).toHaveAttribute("aria-expanded", "false");
          await expect(page.locator(".calendar-shell")).toBeInViewport();
          await page.getByRole("button", { name: "周", exact: true }).click();
          const week = page.locator(".calendar-week-scroll");
          expect(await week.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
          await page.getByRole("button", { name: "月", exact: true }).click();
          await page.locator(".calendar-day-meta").nth(10).click();
          await expect(page.locator(".calendar-day-view")).toBeVisible();
          await filters.click();
          await expect.poll(() => page.locator(".calendar-mini-days button").first().evaluate((button) => Math.round(button.getBoundingClientRect().height * 100) / 100)).toBeGreaterThanOrEqual(44);
          await page.locator(".calendar-mini-days button.is-selected").click();
          await expect(filters).toHaveAttribute("aria-expanded", "false");
        }
        if (path === "/projects") {
          for (const button of await page.locator(".project-join-button").all()) {
            // Wait for entry motion and round to a hundredth of a CSS pixel:
            // Chromium may report a 44px box as 43.9998779296875 after transforms.
            await expect.poll(() => button.evaluate((element) => Math.round(element.getBoundingClientRect().height * 100) / 100)).toBeGreaterThanOrEqual(44);
          }
        }
        if (role === "owner" && path === "/analytics") {
          const summary = page.getByText("查看每日净工时趋势图数据", { exact: true });
          await summary.click();
          await expect(page.getByRole("region", { name: "每日净工时趋势图数据表", exact: true })).toBeVisible();
          await summary.click();
          // Exercise the browser fullscreen path before forcing its fallback.
          // Mobile card rules must not shrink the fullscreen canvas to 16rem.
          const enterFullscreen = page.getByRole("button", { name: "全屏查看每日净工时趋势图", exact: true });
          if (testInfo.project.use.hasTouch) await enterFullscreen.tap();
          else await enterFullscreen.click();
          const browserChart = page.getByRole("dialog", { name: "每日净工时趋势图", exact: true });
          await expect(browserChart).toBeVisible();
          await page.keyboard.press("Control+k");
          await expect(page.getByRole("dialog", { name: "全局导航", exact: true })).toHaveCount(0);
          expect(await browserChart.locator(".analytics-chart-canvas").evaluate((element) => element.getBoundingClientRect().height / innerHeight)).toBeGreaterThan(0.65);
          expect(await browserChart.locator(".analytics-chart-canvas").evaluate((element) => element.getBoundingClientRect().width / innerWidth)).toBeGreaterThan(0.85);
          await page.screenshot({ path: testInfo.outputPath("chart-browser-fullscreen.png") });
          await browserChart.getByRole("button", { name: "退出全屏每日净工时趋势图", exact: true }).click();
          await expect(browserChart).toHaveCount(0);
          // Real browsers must also escape the surrounding card's clipping and
          // stacking contexts when the native fullscreen API is unavailable.
          await page.evaluate(() => { Element.prototype.requestFullscreen = () => Promise.reject(new DOMException("blocked for acceptance", "NotSupportedError")); });
          if (testInfo.project.use.hasTouch) await enterFullscreen.tap();
          else await enterFullscreen.click();
          const chart = page.getByRole("dialog", { name: "每日净工时趋势图", exact: true });
          await expect(chart).toBeVisible();
          expect(await chart.evaluate((element) => [[8, 8], [innerWidth - 8, 8], [8, innerHeight - 8], [innerWidth / 2, innerHeight / 2]]
            .every(([x, y]) => element.contains(document.elementFromPoint(x!, y!))))).toBe(true);
          await page.screenshot({ path: testInfo.outputPath("chart-fullscreen-viewport.png") });
          await page.keyboard.press("Escape");
          await expect(chart).toHaveCount(0);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${role} ${path} horizontal overflow`).toBe(true);
        const controls = await page.locator("#main-content").evaluate((main) => Array.from(main.querySelectorAll("button, input, select, textarea, a, summary")).filter((element) => element.getClientRects().length).map((element) => ({
          tag: element.tagName,
          text: element.getAttribute("aria-label") || element.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => document.getElementById(id)?.textContent).join(" ") || element.getAttribute("title") || Array.from((element as HTMLInputElement).labels ?? []).map((label) => label.textContent?.trim()).join(" ") || (element.matches("input, select, textarea") ? "" : element.textContent?.trim().slice(0, 100)),
          type: element.getAttribute("type"), href: element.getAttribute("href"),
          disabled: element.hasAttribute("disabled"), width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height,
          interactionId: element.getAttribute("data-interaction-id"), interactionKind: element.getAttribute("data-interaction-kind"),
        })));
        expect(controls.filter((control) => ["INPUT", "SELECT", "TEXTAREA"].includes(control.tag) && !control.text), `${role} ${path} unnamed form fields`).toEqual([]);
        expect(controls.filter((control) => control.type !== "hidden" && (control.tag !== "A" || control.href) && !control.interactionId), `${role} ${path} controls missing interaction registration`).toEqual([]);
        inventory.push({ role, path, controls });
        await page.screenshot({ path: testInfo.outputPath(`${role}-${path.replaceAll("/", "_") || "home"}.png`), fullPage: true, animations: "disabled" });
      }
    }
    await writeFile(testInfo.outputPath("rendered-controls.json"), JSON.stringify(inventory, null, 2));
    await testInfo.attach("rendered-controls", { path: testInfo.outputPath("rendered-controls.json"), contentType: "application/json" });
    expect(errors).toEqual([]);
  } finally { await employeeContext.close().catch(() => undefined); }
});
