import { chromium, firefox, test, expect, type Page, type APIRequestContext } from "@playwright/test";
import { liveOrigin } from "../live/runtime.js";

const password = "Acceptance-Only-Password-2026!";
async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(liveOrigin + "/");
  const annual = page.locator("dialog.annual-screen[open]");
  const later = annual.frameLocator("iframe").getByRole("button", { name: "稍后再看" });
  await later.waitFor({ timeout: 3500 }).catch(() => undefined);
  if (await later.isVisible()) await later.click();
}
async function change(client: APIRequestContext, path: string, data: unknown) {
  const csrf = (await (await client.get("/api/auth/csrf")).json()).csrfToken;
  const result = await client.post(path, { headers: { "x-csrf-token": csrf }, data });
  expect(result.ok(), path + " " + (await result.text())).toBeTruthy();
  return result.status() === 204 ? null : result.json();
}
test("approval and appeal synchronize across two independent sessions and preserve the returned version", async ({
  page,
  browser,
}, info) => {
  await login(page, "owner@acceptance.test");
  await page.goto("/ai/settings");
  const editor = page.locator(".review-digest-preview");
  await editor.locator("summary").first().click();
  await editor.getByLabel("通知标题").fill("交付情况待说明");
  await editor.getByLabel("处理建议").fill("按原单标出的内容补充实际进度。");
  await editor.getByRole("button", { name: "保存模板" }).click();
  await expect(editor.getByRole("status")).toContainText("已保存");
  const email = "reviewer-flow@acceptance.test";
  const invitation = await change(page.request, "/api/organization/invitations", {
    displayName: "样本经办人",
    email,
    deliveryMode: "manual",
    orgUnitId: null,
  });
  const context = await browser.newContext({
    baseURL: liveOrigin,
    viewport: { width: 360, height: 740 },
    isMobile: true,
    hasTouch: true,
    timezoneId: "Asia/Shanghai",
  });
  try {
    const employee = await context.newPage();
    const token = new URLSearchParams(new URL(invitation.manualLink).hash.slice(1)).get("token");
    await change(employee.request, "/api/auth/invitations/accept", { token, password });
    await login(employee, email);
    expect((await employee.request.get("/api/review/policy")).status()).toBe(403);
    const { session } = await change(employee.request, "/api/work-sessions", {
      source: "manual",
      content: "隔离返回与复核验收",
      timezone: "Asia/Shanghai",
      startAt: new Date(Date.now() - 7200000).toISOString(),
      endAt: new Date(Date.now() - 3600000).toISOString(),
      breaks: [],
    });
    const path = "/api/work-sessions/" + session.id;
    await change(employee.request, path + "/attachments/reference", {
      kind: "text",
      textContent: "已经完成必要材料的核对",
      visibility: "management_only",
    });
    await change(employee.request, path + "/submit", { expectedVersion: session.version });
    const request = (await (await page.request.get("/api/approvals")).json()).items.find(
      (r: { session: { id: string } }) => r.session.id === session.id,
    ).request;
    await change(page.request, "/api/approvals/" + request.id + "/decision", {
      decision: "returned",
      expectedVersion: session.version + 1,
      reason: "请补充交付说明",
    });
    const notices = await (await employee.request.get("/api/notifications")).json();
    expect(notices.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "交付情况待说明",
          body: "请补充交付说明 按原单标出的内容补充实际进度。",
        }),
      ]),
    );
    expect((await employee.request.get("/api/review/templates/work_return")).status()).toBe(403);
    const mine = employee.locator("details.rv-case").filter({ hasText: "请补充交付说明" });
    await expect(mine).toBeVisible({ timeout: 20000 });
    await mine.locator("summary").first().click();
    await mine.getByLabel("还需复核什么").fill("原交付说明已经附在材料内");
    await mine.getByText("申请人工复核", { exact: true }).click();
    await page.goto("/approvals/returned");
    const card = page.locator(".rv-case").filter({ hasText: "样本经办人" });
    await card.locator("summary").first().click();
    await expect(card).toContainText("原交付说明已经附在材料内");
    await expect(card.locator(".rv-verdict")).toBeVisible();
    await expect(card.locator(".rv-verdict")).toContainText("请补充交付说明");
    await expect(card).toContainText("申诉期间补正计时已暂停");
    await expect(card.getByRole("button", { name: "维持退回" })).toBeVisible();
    await card.getByLabel("处理依据").fill("重新核对，材料与原单一致");
    await page.screenshot({ path: info.outputPath("return-mobile.png") });
    await card.getByRole("button", { name: "直接通过" }).click();
    await page.getByRole("button", { name: "确认通过", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect(mine).toHaveCount(0, { timeout: 20000 });
    const trail = await (await employee.request.get("/api/review/cases?mine=1&filter=history")).json();
    expect(trail.items[0]).toMatchObject({ state: "approved", entityId: session.id, round: 1 });
    await employee.goto("/ai");
    await expect(employee.getByLabel("向 AI 提问", { exact: true })).toBeVisible();
    await employee.getByLabel("向 AI 提问", { exact: true }).fill("草稿不应出现在另一个会话");
    await employee.getByRole("button", { name: "新建对话" }).click();
    await expect(employee.getByLabel("向 AI 提问", { exact: true })).toHaveValue("");
    await employee.getByRole("button", { name: "对话记录", exact: true }).click();
    await expect(employee.getByText("我的 AI 用量", { exact: false })).toBeVisible();
    await expect(employee.getByLabel("搜索对话")).toBeVisible();
    await employee.goto("/calendar");
    await employee.getByText("会议与排期", { exact: true }).click();
    await employee.getByText("添加会议与纪要", { exact: true }).click();
    await employee.getByLabel("会议名称").fill("隔离验收会议");
    await employee.getByLabel("会议链接或事件编号").fill("review-acceptance");
    const meetingDay = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    await employee
      .locator('.rv-planner input[type="datetime-local"]')
      .first()
      .fill(meetingDay + "T12:00");
    await employee
      .locator('.rv-planner input[type="datetime-local"]')
      .last()
      .fill(meetingDay + "T13:00");
    await employee.getByLabel(/授权纪要/).fill("样本经办人负责复测日历");
    await employee.getByText("保存本人会议", { exact: true }).click();
    await expect(employee.locator(".rv-planner")).toContainText("待确认 · 隔离验收会议");
    await employee.getByLabel("计划内容").fill("复测日历与提醒");
    await employee.getByText("确认加入日历", { exact: true }).click();
    await employee.getByText("撤销本批计划", { exact: true }).click();
    await expect(employee.locator(".rv-planner")).toContainText("已撤销 1 项");
  } finally {
    await context.close();
  }
  await page.goto("/ai/settings");
  await page.getByText("规则、授权与回退", { exact: true }).click();
  await page.getByLabel("审核模式").selectOption("shadow");
  await page.getByLabel("人工优先时间（分钟）").fill("23");
  await page.getByText("系统中断与重试", {exact:true}).click();
  await page.getByLabel("自动重试间隔（秒）").fill("45，180，3600");
  await page.getByText("补正与通知", {exact:true}).click();
  await page.getByLabel("补正时间（小时）").fill("26");
  await page.getByText("核对并保存", { exact: true }).click();
  await page.getByRole("button", { name: /确认保存第/ }).click();
  await expect(page.locator(".rv-policy")).toContainText("模拟运行");
  await page.getByText("查看当前生效的审核流程",{exact:true}).click();
  await expect(page.locator(".review-flow")).toContainText("人工优先 23 分钟");
  await expect(page.locator(".review-flow")).toContainText("00:00:45");
  await page.screenshot({path:info.outputPath("dynamic-rules.png")});
  await page.getByText("立即暂停并交回人工", { exact: true }).click();
  await expect(page.locator(".rv-policy")).toContainText("人工接管");
  await page.getByText("规则、授权与回退", { exact: true }).click();
  await page
    .getByRole("button", { name: /对比并恢复/ })
    .first()
    .click();
  await expect(page.locator(".revision-diff").first()).toContainText("模拟运行");
  await page.getByRole("button", { name: /确认恢复为第/ }).click();
  await expect(page.locator(".rv-policy")).toContainText("模拟运行");
  await editor.locator("summary").first().click();
  await expect(editor.getByLabel("通知标题")).toHaveValue("交付情况待说明");
  await editor.getByRole("button", { name: "恢复默认" }).click();
  await editor.getByRole("button", { name: "保存模板" }).click();
  await expect(editor.getByRole("status")).toContainText("已保存");
  await editor.getByText(/历史文案/).click();
  await editor.getByRole("button", { name: "用作草稿" }).click();
  await expect(editor.getByLabel("通知标题")).toHaveValue("交付情况待说明");
  await editor.getByRole("button", { name: "保存模板" }).click();
  await expect(editor.getByRole("status")).toContainText("第 3 版已保存");
  const csrf = (await (await page.request.get("/api/auth/csrf")).json()).csrfToken;
  const attempt = (revision: number, title: string) =>
    page.request.put("/api/review/templates/work_return", {
      headers: { "x-csrf-token": csrf },
      data: { revision, title, body: "请确认原单。" },
    });
  expect((await attempt(1, "过期保存")).status()).toBe(409);
  expect((await attempt(3, "https://example.test")).status()).toBe(400);
  await page.goto("/notification-preferences");
  const channels = page.locator(".notification-channels");
  await expect(channels).toHaveCount(17);
  await expect(channels.locator('[aria-pressed="true"]')).toHaveCount(51);
  await expect(page.locator(".quiet-status")).toContainText("02:00–05:00");
  const sample = page.getByRole("group", { name: "审核退回" });
  for (const button of [sample.getByText(/推送 已/), sample.getByText(/邮件 已/)]) {
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "false");
  }
  await page.getByLabel("免打扰开始").fill("23:15");
  await page.getByLabel("免打扰结束").fill("06:40");
  await page.getByRole("button", { name: "应用到全部分类" }).click();
  await expect(page.locator(".quiet-status")).toContainText("23:15–06:40");
  await page.reload();
  await expect(page.locator(".quiet-status")).toContainText("23:15–06:40");
  await expect(sample.locator('[aria-pressed="false"]')).toHaveCount(2);
  for (const button of [sample.getByText(/推送 已/), sample.getByText(/邮件 已/)]) {
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
  }
  await sample.getByText("站内 已开").click();
  await page.getByRole("button", { name: "开启全部分类" }).click();
  await expect(channels.locator('[aria-pressed="true"]')).toHaveCount(51);
  await expect(page.locator(".quiet-status")).toContainText("23:15–06:40");
  await page.getByRole("button", { name: "清除免打扰" }).click();
  await expect(page.locator(".quiet-status")).toContainText("已关闭");
  await page.reload();
  await expect(page.locator(".quiet-status")).toContainText("已关闭");
  await expect(channels.locator('[aria-pressed="true"]')).toHaveCount(51);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("a company project lists its selected private repositories only on explicit request", async ({ page }) => {
  await login(page, "owner@acceptance.test");
  const org = crypto.randomUUID(),
    project = crypto.randomUUID(),
    member = crypto.randomUUID();
  const requests: string[] = [];
  await page.route("**/api/review/policy", async (route) => {
    const current = await route.fetch();
    const payload = await current.json();
    await route.fulfill({
      response: current,
      json: {
        ...payload,
        github: {
          configured: true,
          organizationId: org,
          installations: ["777"],
          projects: 0,
          repos: 0,
          accounts: 0,
          bindings: [],
        },
      },
    });
  });
  await page.route("**/api/review/github/roster", (route) =>
    route.fulfill({ json: { items: [{ id: project, name: "业务交付项目", member, label: "经办人" }] } }),
  );
  await page.route("**/api/review/github/repositories", async (route) => {
    const body = route.request().postDataJSON();
    expect(body).toEqual({ installation: "777", page: 1 });
    requests.push(body.installation);
    await route.fulfill({
      json: { more: false, items: [{ repositoryId: 77, repo: "business-team/order-client" }] },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/ai/settings");
  const panel = page.locator(".company-repositories");
  await panel.locator("summary").click();
  await panel.getByLabel("关联业务项目").selectOption(project);
  expect(requests).toEqual([]);
  await panel.getByRole("button", { name: "读取已授权私库" }).click();
  await panel.getByLabel("已授权的私有仓库").selectOption("77");
  await panel.getByRole("button", { name: "添加到项目" }).click();
  await panel.getByLabel("经办人").fill("@example-worker");
  await expect(panel.getByLabel("经办人")).toHaveValue("example-worker");
  await expect(panel).toContainText("已关联 1 人");
  // A reserved scrollbar can make the scrollable area narrower than the viewport.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const bounds = await panel.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {left: rect.left, right: rect.right, width: document.documentElement.clientWidth, overflow: el.scrollWidth - el.clientWidth};
  });
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(bounds.width);
  expect(bounds.overflow).toBeLessThanOrEqual(0);
  await panel.getByRole("button", { name: "解除绑定" }).click();
  await expect(panel.locator(".company-binding")).toHaveCount(0);
  expect(requests).toEqual(["777"]);
});

test("return, amend the original and approve from the same manual queue with no duplicate", async ({page,browser},info)=>{
  await login(page,"owner@acceptance.test");
  const email="amendment-flow@acceptance.test";
  const invitation=await change(page.request,"/api/organization/invitations",{displayName:"原单补交验收员",email,deliveryMode:"manual",orgUnitId:null});
  const ctx=await browser.newContext({baseURL:liveOrigin,viewport:{width:390,height:844},timezoneId:"Asia/Shanghai"});
  try {
    const employee=await ctx.newPage();
    const token=new URLSearchParams(new URL(invitation.manualLink).hash.slice(1)).get("token");
    await change(employee.request,"/api/auth/invitations/accept",{token,password});
    await login(employee,email);
    const {session}=await change(employee.request,"/api/work-sessions",{source:"manual",content:"检查并修订审核日志",result:"初稿",timezone:"Asia/Shanghai",startAt:new Date(Date.now()-5400000).toISOString(),endAt:new Date(Date.now()-1800000).toISOString(),breaks:[]});
    const path="/api/work-sessions/"+session.id;
    await change(employee.request,path+"/attachments/reference",{kind:"text",textContent:"一份版本比对清单与核验结果",visibility:"management_only"});
    await change(employee.request,path+"/submit",{expectedVersion:session.version});
    await page.goto("/approvals/recheck");
    const row=page.locator("details.rv-case").filter({hasText:"原单补交验收员"});
    const { policy } = await (await page.request.get("/api/review/policy")).json();
    if (policy.mode !== "off") {
      const waiting = page.getByRole("button", { name: "等待与核验", exact: true });
      const lanes = await (await page.request.get("/api/review/cases?filter=manual")).json();
      expect(lanes.counts).toEqual({manual:expect.any(Number),queue:expect.any(Number),service:expect.any(Number)});
      expect(lanes.counts.queue).toBeGreaterThan(0);
      await expect(waiting).toContainText(String(lanes.counts.queue));
      await expect(page.getByRole("button",{name:"服务异常",exact:true})).toContainText(String(lanes.counts.service));
      const owned = await (await employee.request.get("/api/review/cases?mine=1&filter=queue")).json();
      expect(owned.counts).toBeUndefined();
      await expect(page.getByRole("button", { name: "需要人工", exact: true })).toHaveAttribute("aria-pressed", "true");
      const manual = await (await page.request.get("/api/review/cases?filter=manual&entity=" + session.id)).json();
      expect(manual.items).toHaveLength(0);
      await waiting.click();
      await expect(row).toContainText("人工优先");
      await expect(row).not.toContainText("AI 正在核验");
    }
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("首次提交");
    await row.locator("summary").first().click();
    await row.getByLabel("处理依据").fill("请补充比对结果");
    await row.getByRole("button",{name:"退回补正",exact:true}).click();
    await page.getByRole("button",{name:"确认退回",exact:true}).click();
    await expect(row).toHaveCount(0);
    const prior=(await (await employee.request.get("/api/review/cases?mine=1&filter=returned&entity="+session.id)).json()).items[0];
    await change(employee.request, "/api/review/appeal", {id:prior.id, version:prior.version, note:"请再检查原稿页码"});
    const appealed=(await (await page.request.get("/api/review/cases?filter=returned&entity="+session.id)).json()).items[0];
    expect(appealed.state).toBe("appealed");
    expect(appealed.deadline).toBeNull();
    expect(appealed.facts.pausedMs).toBeGreaterThan(0);
    const uphold={id:prior.id,version:prior.version,current:prior.current,note:"请补充比对结果并标注修订处"};
    const sendAgain=async(client:APIRequestContext)=>{
      const token=(await (await client.get("/api/auth/csrf")).json()).csrfToken;
      return client.post("/api/review/uphold",{headers:{"x-csrf-token":token},data:uphold});
    };
    expect((await sendAgain(employee.request)).ok()).toBe(false);
    const resumed=await change(page.request,"/api/review/uphold",uphold);
    expect(Math.abs(+new Date(resumed.deadline)-Date.now()-appealed.facts.pausedMs)).toBeLessThan(10000);
    expect((await sendAgain(page.request)).status()).toBe(409);
    await employee.goto("/work?record="+session.id+"&amend=1");
    const editor=employee.locator(".rv-amendment");
    await expect(editor.getByPlaceholder("已完成的结果、阻塞或下一步")).toHaveValue("初稿");
    await editor.getByPlaceholder("已完成的结果、阻塞或下一步").fill("逐项比对了三项结果，已经修订日志并归档。");
    await employee.screenshot({path:info.outputPath("amend-mobile.png")});
    await editor.getByRole("button",{name:"补正并重新提交"}).click();
    await expect(editor).toHaveCount(0);
    const queue=await (await page.request.get("/api/approvals")).json();
    const found=queue.items.filter((v:{session:{id:string}})=>v.session.id===session.id);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({reviewRound:2,reviewOrigin:"amendment",previousReason:"请补充比对结果并标注修订处",changedFields:expect.arrayContaining(["工作结果"])});
    const recheck=await (await page.request.get("/api/review/cases?filter=returned&entity="+session.id)).json();
    expect(recheck.items).toHaveLength(0);
    await expect(row).toHaveCount(1,{timeout:18000});
    await expect(row).toContainText("退回后补交");
    await expect(row.locator("summary").first()).not.toContainText("上次处理");
    await row.locator("summary").first().click();
    await expect(row.getByText(/与上一轮比较/)).toBeVisible();
    await expect(row).toContainText("上一轮 · 请补充比对结果并标注修订处");
    await page.screenshot({path:info.outputPath("manual-approval.png")});
    await row.getByRole("button",{name:"复核通过"}).click();
    await page.getByRole("button",{name:"确认通过",exact:true}).click();
    await expect(row).toHaveCount(0);
    expect((await (await employee.request.get("/api/work-facts/"+session.id)).json()).session.approvalStatus).toBe("approved");
    const trail=await (await employee.request.get("/api/review/cases?mine=1&filter=history&entity="+session.id)).json();
    expect(trail.items.map((v:{state:string})=>v.state)).toEqual(["approved","superseded"]);
  }finally{await ctx.close();}
});

test("work memory and file spaces follow live permissions, exact uploads and approved sources on both layouts",async({page,browser},info)=>{
  const {createHash}=await import("node:crypto");
  await login(page,"owner@acceptance.test");
  const email="spaces-employee@acceptance.test";
  const invite=await change(page.request,"/api/organization/invitations",{
    displayName:"项目同事",email,deliveryMode:"manual",orgUnitId:null,
  });
  const context=await browser.newContext({baseURL:liveOrigin,viewport:{width:375,height:818},
    isMobile:true,hasTouch:true,timezoneId:"Asia/Shanghai"});
  try {
    const staff=await context.newPage();
    const token=new URLSearchParams(new URL(invite.manualLink).hash.slice(1)).get("token");
    await change(staff.request,"/api/auth/invitations/accept",{token,password});
    await login(staff,email);
    const {session}=await change(staff.request,"/api/work-sessions",{
      source:"manual",timezone:"Asia/Shanghai",startAt:new Date(Date.now()-7500000).toISOString(),
      endAt:new Date(Date.now()-3600000).toISOString(),content:"订单导出功能回归验证",result:"完成第一轮样例校对",breaks:[],
    });
    const root="/api/work-sessions/"+session.id;
    const bytes=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64");
    const each=async(originalName:string,mimeType:string,visibility:string,body:Buffer)=>{
      const intent=await change(staff.request,root+"/attachments/upload-intent",{
        originalName,mimeType,sizeBytes:body.length,visibility,sha256:createHash("sha256").update(body).digest("hex"),
      });
      const put=await staff.request.put(intent.uploadUrl,{data:body,headers:intent.requiredHeaders});
      expect(put.ok()).toBeTruthy();
      await change(staff.request,"/api/attachments/"+intent.attachment.id+"/complete",{});
      return intent.attachment.id as string;
    };
    const image=await each("导出结果.png","image/png","management_only",bytes);
    const privateFile=await each("个人草图.png","image/png","private",bytes);
    await each("订单模块第二轮回归工作交付和验收说明文档.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document","management_only",Buffer.from("download integrity"));
    await change(staff.request,root+"/attachments/reference",{kind:"text",textContent:"覆盖了新增的筛选项目",visibility:"management_only"});
    await change(staff.request,root+"/submit",{expectedVersion:session.version});
    const request=(await (await page.request.get("/api/approvals")).json()).items.find(
      (entry:{session:{id:string}})=>entry.session.id===session.id).request;
    await change(page.request,"/api/approvals/"+request.id+"/decision",{decision:"approved",expectedVersion:session.version+1});
    expect((await staff.request.get("/api/ai/work-history?scope=team")).status()).toBe(403);
    expect((await page.request.get("/api/evidence/library/"+privateFile+"?version=1")).status()).toBe(403);
    const raw=await page.request.get("/api/attachments/"+image+"/open?mode=download");
    expect(await raw.body()).toEqual(bytes);
    const fits=async(p:Page)=>expect(await p.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1)).toBe(true);
    await staff.goto("/library");
    await expect(staff.getByText("个人草图.png")).toBeVisible();
    await fits(staff);
    await staff.screenshot({path:info.outputPath("files-phone.png")});
    await staff.getByLabel("资料类型").selectOption("word");
    await expect(staff.getByText("个人草图.png")).toHaveCount(0);
    await staff.getByText(/订单模块第二轮/).click();
    const [file]=await Promise.all([staff.waitForEvent("download"),staff.getByRole("link",{name:"下载原文件",exact:true}).click()]);
    expect(file.suggestedFilename()).toContain(".docx");
    await staff.keyboard.press("Escape");
    await staff.getByRole("link",{name:"团队空间"}).click();
    await expect(staff.getByText("导出结果.png")).toBeVisible();
    await expect(staff.getByText("个人草图.png")).toHaveCount(0);
    await staff.getByText("导出结果.png").click();
    const preview=staff.getByRole("img",{name:/证据图片/});
    await expect.poll(()=>preview.evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBe(1);
    await staff.getByRole("link",{name:"定位工时记录"}).click();
    await expect(staff).toHaveURL(new RegExp(session.id));
    await expect(staff.getByText("订单导出功能回归验证").first()).toBeVisible();
    await staff.goto("/ai");
    await staff.getByRole("button",{name:"更多",exact:true}).click();
    await staff.getByRole("link",{name:"工作记忆",exact:true}).click();
    await expect(staff.getByText("最后一条已确认记录")).toBeVisible();
    await fits(staff);
    await staff.screenshot({path:info.outputPath("memory-phone.png"),fullPage:true});
    await staff.getByRole("link",{name:"与 AI 回顾"}).click();
    await expect(staff.locator(".ai-chat-compose textarea")).toHaveValue(/返修/);
    await page.setViewportSize({width:1366,height:872});
    await page.goto("/library/team");
    await expect(page.getByText("导出结果.png")).toBeVisible();
    await expect(page.getByText("个人草图.png")).toHaveCount(0);
    await page.getByRole("button",{name:"筛选",exact:true}).click();
    await page.getByLabel("上传人",{exact:true}).selectOption({label:"项目同事 · 3"});
    await expect(page.getByText("导出结果.png")).toBeVisible();
    await fits(page);
    await page.screenshot({path:info.outputPath("files-desktop.png")});
    await page.getByRole("searchbox",{name:"搜索资料"}).fill("没有这个资料");
    await expect(page.getByText("没有匹配的资料")).toBeVisible();
    await page.getByText("清除筛选").click();
    await expect(page.getByText("导出结果.png")).toBeVisible();
    await page.goto("/ai/memory/team");
    const employee = page.locator(".ws-members button").filter({hasText:"项目同事"});
    await expect(employee).toBeVisible();
    await fits(page);
    await employee.click();
    await expect(page.getByText("最后一条已确认记录")).toBeVisible();
    await fits(page);
    await page.screenshot({path:info.outputPath("memory-desktop.png")});
  } finally {await context.close();}
});

// Avoid inheriting the Windows Chromium fallback path in other engines.
// Subscription URLs must not be persisted to a trace.
if (process.env.PLAYWRIGHT_TEST_PUSH === "1") test.use({ launchOptions: {}, trace: "off" });

test.describe("branded browser push", () => {
  // This optional smoke test contacts the browser's own push vendor, never the
  // production site. A non-incognito disposable profile is required by Chromium.
  test("native device subscription survives reload and unregisters cleanly", async () => {
    test.skip(process.env.PLAYWRIGHT_TEST_PUSH !== "1", "Requires a local branded browser and vendor connectivity");
    const common = { baseURL: liveOrigin, headless: true };
    const channel = process.env.PLAYWRIGHT_PUSH_BROWSER;
    const context = channel === "firefox"
      ? await firefox.launchPersistentContext("", {
          ...common,
          executablePath: firefox.executablePath(),
          // The automation profile normally turns off Firefox's push transport.
          firefoxUserPrefs: {
            "remote.prefs.recommended": false,
            "dom.push.enabled": true,
            "dom.push.connection.enabled": true,
          "dom.push.serverURL": "wss://push.services.mozilla.com/",
          },
        })
      : await chromium.launchPersistentContext("", {
          ...common,
          ignoreDefaultArgs: ["--disable-background-networking"],
          channel: channel === "chrome" ? "chrome" : "msedge",
        });
    try {
      const version = context.browser()?.version();
      console.log("Isolated browser", channel, version);
      await context.grantPermissions(["notifications"], { origin: liveOrigin });
      const page = await context.newPage();
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const count = async () => {
        const response = await page.request.get("/api/push/configuration");
        expect(response.ok()).toBe(true);
        return (await response.json()).activeSubscriptions.length;
      };
      await login(page, "owner@acceptance.test");
      await page.goto("/notification-preferences");
      expect(await count()).toBe(0);
      await button("启用本设备推送").click();
      await expect(button("关闭本设备推送").or(button("重试连接"))).toBeEnabled({timeout:86_000});
      await expect(button("关闭本设备推送")).toBeEnabled();
      expect(await count()).toBe(1);
      await page.reload();
      await button("关闭本设备推送").click();
      await expect(button("启用本设备推送")).toBeEnabled();
      expect(await count()).toBe(0);
      expect(await page.evaluate(async () =>
        !(await (await navigator.serviceWorker.ready).pushManager.getSubscription()))).toBe(true);
    } finally {
      await context.close();
    }
  });
});

test("acknowledgements stay synced across reload without a provider, a report link or a second job",async({page})=>{
  await login(page,"owner@acceptance.test");
  await page.goto("/ai");
  const field=page.getByLabel("向 AI 提问",{exact:true});
  const reply=page.locator(".ai-chat-answer").last();
  await field.fill("OK");
  await page.locator("button.fold-send").last().click();
  await expect(reply).toContainText("本地确认 · 0 Token");
  await expect(reply).toContainText("收到。");
  await expect(reply.getByRole("link")).toHaveCount(0);
  await expect(page).toHaveURL(/conversation=/);
  await page.reload();
  await expect(reply).toContainText("本地确认 · 0 Token");
  await expect(page.locator(".ai-chat-answer")).toHaveCount(1);
  await field.fill("好");
  await page.locator("button.fold-send").last().click();
  await expect(page.locator(".ai-chat-answer")).toHaveCount(2);
  expect((await (await page.request.get("/__acceptance/ai-provider-calls")).json()).items).toEqual([]);
});

test("a reviewer can confirm a text-only handoff from the manual queue on mobile and desktop", async ({page,browser},info)=>{
  await login(page,"owner@acceptance.test");
  const path="/api/review/policy";
  const original=await (await page.request.get(path)).json();
  const setPolicy=async (mode:string)=>{
    const {generation}=await (await page.request.get(path)).json();
    const csrf=(await (await page.request.get("/api/auth/csrf")).json()).csrfToken;
    const res=await page.request.put(path,{headers:{"x-csrf-token":csrf},data:{generation,policy:{...original.policy,mode}}});
    expect(res.ok(),await res.text()).toBeTruthy();
  };
  const ctx=await browser.newContext({baseURL:liveOrigin,viewport:{width:390,height:844},timezoneId:"Asia/Shanghai"});
  try {
    const email="manual-confirmation@acceptance.test";
    const invitation=await change(page.request,"/api/organization/invitations",{displayName:"工时确认验收员",email,deliveryMode:"manual",orgUnitId:null});
    const member=await ctx.newPage();
    const token=new URLSearchParams(new URL(invitation.manualLink).hash.slice(1)).get("token");
    await change(member.request,"/api/auth/invitations/accept",{token,password});
    await login(member,email);
    for(const [index,width] of [390,1440].entries()){
      await setPolicy("shadow");
      await page.setViewportSize({width,height:900});
      const end=Date.now()-1800000-index*7200000;
      const {session}=await change(member.request,"/api/work-sessions",{source:"manual",content:"逐项确认交接清单并标注结果",
        result:"已向对方确认漏项并更新清单",timezone:"Asia/Shanghai",startAt:new Date(end-3600000).toISOString(),
        endAt:new Date(end).toISOString(),breaks:[]});
      await change(member.request,"/api/work-sessions/"+session.id+"/submit",{expectedVersion:session.version});
      await setPolicy("off");
      await page.goto("/approvals/recheck");
      const row=page.locator("details.rv-case").filter({hasText:"工时确认验收员"});
      await expect(row).toHaveCount(1);
      await row.locator("summary").first().click();
      await row.getByRole("button",{name:"复核通过"}).click();
      await page.getByRole("button",{name:"确认通过",exact:true}).click();
      await expect(row).toHaveCount(0);
      const facts=await (await member.request.get("/api/work-facts/"+session.id)).json();
      expect(facts.session).toMatchObject({id:session.id,approvalStatus:"approved",content:session.content});
      await page.screenshot({path:info.outputPath("text-only-approved-"+width+".png")});
    }
  } finally {
    await ctx.close();
    await setPolicy(original.policy.mode);
  }
});
