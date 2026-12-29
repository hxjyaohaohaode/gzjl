import { openApprovalCards, openBackupTools, openWorkCards, wizardStep } from "./workspace-flows.js";
import { expect, test, type Page } from "@playwright/test";

function requestedDuration(request: Record<string, unknown> | null) {
  if (!request) throw new Error("Expected a captured AI report request");
  return Date.parse(String(request.to)) - Date.parse(String(request.from));
}

function contrastRatio(a: string, b: string) {
  const luminance = (hex: string) => {
    if (hex.length === 4) hex = "#" + [...hex.slice(1)].map((c) => c + c).join("");
    if (!/^#[\da-f]{6}$/i.test(hex)) throw new Error(`Unexpected color token: ${hex}`);
    const linear = (offset: number) => {
      const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  };
  const first = luminance(a), second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

test("reimbursements save evidence and submit without creating fictitious work", async ({ page }, testInfo) => {
  await mockAuthenticatedWorkspace(page, { isOwner: false, canConfigurePayroll: false });
  await page.route("**/api/payroll/me", (route) => route.fulfill({ json: { items: [], currentPlan: null, livePreview: null } }));
  const memberId = "00000000-0000-4000-8000-000000000002";
  const claimId = "00000000-0000-4000-8000-000000000321";
  let claim: Record<string, unknown> | null = null;
  const proofs: Record<string, unknown>[] = [];
  let releaseProof!: () => void;
  const savingProof = new Promise<void>((resolve) => { releaseProof = resolve; });
  await page.route(/\/api\/reimbursements(?:\?.*)?$/, async (route) => {
    if (route.request().method() === "POST") {
      claim = { ...route.request().postDataJSON(), id: claimId, membershipId: memberId, memberName: "林知夏", status: "draft", version: 1 };
      return route.fulfill({ status: 201, json: { request: claim } });
    }
    return route.fulfill({ json: { items: claim ? [claim] : [], periods: [], canReview: false, membershipId: memberId } });
  });
  await page.route("**/api/evidence/capabilities", (route) => route.fulfill({ json: { fileUploads: { available: false, maxBytes: 1024 }, references: { text: true, url: true } } }));
  await page.route(`**/api/reimbursements/${claimId}/attachments`, (route) => route.fulfill({ json: { items: proofs } }));
  await page.route(`**/api/reimbursements/${claimId}/attachments/reference`, async (route) => {
    await savingProof;
    const proof = { ...route.request().postDataJSON(), id: "proof-1", version: 1, status: "available", uploadedAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    proofs.push(proof);
    return route.fulfill({ json: { attachment: proof } });
  });
  await page.route(`**/api/reimbursements/${claimId}/actions`, async (route) => {
    expect(route.request().postDataJSON()).toEqual({ action: "submit", expectedVersion: 1 });
    expect(proofs).toHaveLength(1);
    claim = { ...claim, status: "pending", version: 2 };
    return route.fulfill({ json: { request: claim } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("employee@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/reimbursements");
  await page.getByRole("button", { name: "申请报销", exact: true }).click();
  await page.getByLabel("报销事项", { exact: true }).fill("客户现场交通与设备配送费用");
  await page.getByLabel("发生日期").fill("2026-09-03");
  await page.getByLabel("报销金额").fill("128.35");
  await page.getByLabel("用途说明").fill("到客户现场验收，附可核验交通票据。");
  await page.getByRole("button", { name: "保存草稿并添加凭证" }).click();
  await page.getByPlaceholder("粘贴简短文字证据、会议纪要、命令输出或说明…").fill("发票 TEST-001，金额 128.35 元。");
  await page.getByRole("button", { name: "保存文字", exact: true }).click();
  const text = page.getByPlaceholder("粘贴简短文字证据、会议纪要、命令输出或说明…");
  await expect(page.getByRole("button", { name: "提交报销审批" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "撤回申请" })).toBeDisabled();
  await text.fill("下一条凭证尚未保存");
  releaseProof();
  await expect.poll(() => proofs.length).toBe(1);
  await expect(text).toHaveValue("下一条凭证尚未保存");
  await expect(page.getByRole("button", { name: "提交报销审批" })).toBeDisabled();
  await text.clear();
  await expect(page.getByRole("button", { name: "提交报销审批" })).toBeEnabled();
  await page.getByRole("button", { name: "提交报销审批" }).click();
  await expect(page.locator(".reimbursement-summary")).toContainText("待审批");
  await expect(page.getByText("发票 TEST-001，金额 128.35 元。", { exact: true }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.evaluate(() => { (document.activeElement as HTMLElement)?.blur(); window.scrollTo(0, 0); });
  await page.screenshot({ path: testInfo.outputPath("reimbursement.png"), fullPage: true });
});

test("work editor wraps long evidence and form controls at narrow widths", async ({ page }, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/evidence/capabilities", (route) => route.fulfill({ json: { fileUploads: { available: false, maxBytes: 1024 }, references: { text: true, url: true } } }));
  await page.route("**/api/work-sessions/project-node-recommendations?**", (route) => route.fulfill({ json: { items: [] } }));
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("employee@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await page.getByRole("button", { name: "手工录入", exact: true }).click();
  for (const width of [320, 375, 768, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator(".work-editor-form")).toBeVisible();
    const overflow = await page.locator(".work-editor-form").evaluate((form) => [...form.querySelectorAll("input:not([type=checkbox]):not([type=radio]),select,textarea")]
      .filter((element) => { const box = element.getBoundingClientRect(); return box.width > 0 && (box.right > innerWidth + 1 || box.left < -1); })
      .map((element) => element.getAttribute("aria-label") ?? element.tagName));
    expect(overflow).toEqual([]);
  }
  await page.setViewportSize({ width: 375, height: 844 });
  await page.evaluate(() => { (document.activeElement as HTMLElement)?.blur(); window.scrollTo(0, 0); });
  await page.screenshot({ path: testInfo.outputPath("work-editor-mobile.png") });
});

async function mockAuthenticatedWorkspace(
  page: Page,
  options: {
    isOwner?: boolean;
    canExport?: boolean;
    canViewPayroll?: boolean;
    canConfigurePayroll?: boolean;
    canAnalyzeTeam?: boolean;
    canManageProjects?: boolean;
  } = {},
): Promise<void> {
  await page.route(/\/api\/reimbursements(?:\?.*)?$/, (route) => route.fulfill({ json: { items: [], periods: [], canReview: false, membershipId: "00000000-0000-4000-8000-000000000002" } }));
  // This suite has no API listener. Read-only secondary queries should
  // use an empty workspace, not Vite's upstream or a transient 502.
  const secondary = {
    "/api/review/intake": {contentReview:false, delayMinutes:null, requireResult:false, continuousHours:6, external:false},
    "/api/review/cases": {items:[], more:false},
    "/api/assistant/today": {enabled:true, version:"empty", actions:[], tasks:[], meetings:[], options:[]},
    "/api/ai/conversations": {items:[], more:false},
    "/api/ai/reports": {items:[], more:false},
    "/api/review/policy": {policy:null},
  };
  for (const [path,json] of Object.entries(secondary)) {
    await page.route(url => url.pathname === path, route =>
      route.request().method() === "GET" ? route.fulfill({json}) : route.fallback());
  }
  let authenticated = false;
  await page.routeWebSocket("**/api/realtime", (socket) => {
    socket.send(JSON.stringify({ type: "realtime.ready" }));
  });
  await page.route("**/api/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "test-csrf-token" } }),
  );
  await page.route("**/api/auth/login", async (route) => {
    authenticated = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/auth/logout", async (route) => {
    authenticated = false;
    await route.fulfill({ status: 204, body: "" });
  });
  await page.route("**/api/me", (route) =>
    authenticated
      ? route.fulfill({
          json: {
            user: {
              id: "00000000-0000-4000-8000-000000000001",
              membershipId: "00000000-0000-4000-8000-000000000002",
              organizationId: "00000000-0000-4000-8000-000000000003",
              displayName: "林知夏",
              isOwner: options.isOwner ?? true,
            },
            permissions: [
              ...((options.isOwner ?? true) ? [{ permission: "work.review", scopeKind: "organization", scopeId: null }] : []),
              {
                permission: "work.view_own",
                scopeKind: "self",
                scopeId: "00000000-0000-4000-8000-000000000002",
              },
              ...((options.canViewPayroll ?? true)
                ? [
                    {
                      permission: "payroll.view_own",
                      scopeKind: "self",
                      scopeId: "00000000-0000-4000-8000-000000000002",
                    },
                  ]
                : []),
              ...((options.canConfigurePayroll ?? options.isOwner ?? true)
                ? [
                    {
                      permission: "payroll.configure",
                      scopeKind: "organization",
                      scopeId: null,
                    },
                    {
                      permission: "payroll.settle",
                      scopeKind: "organization",
                      scopeId: null,
                    },
                  ]
                : []),
              {
                permission: "import.scope",
                scopeKind: "organization",
                scopeId: null,
              },
              ...((options.canManageProjects ?? true) ? [{
                permission: "project.manage",
                scopeKind: "organization",
                scopeId: null,
              }] : []),
              {
                permission: "members.manage",
                scopeKind: "organization",
                scopeId: null,
              },
              {
                permission: "org.manage",
                scopeKind: "organization",
                scopeId: null,
              },
              ...(options.canExport
                ? [
                    {
                      permission: "export.scope",
                      scopeKind: "organization",
                      scopeId: null,
                    },
                  ]
                : []),
              ...(options.canAnalyzeTeam
                ? [
                    {
                      permission: "ai.team_analysis",
                      scopeKind: "organization",
                      scopeId: null,
                    },
                  ]
                : []),
            ],
          },
        })
      : route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
  await page.route("**/api/work-sessions?**", (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } }),
  );
  await page.route("**/api/work-lifecycle/me", (route) => route.fulfill({ json: { period: { id: null, name: "验收周期", startsAt: "2026-09-01T00:00:00Z", endsAt: "2026-10-01T00:00:00Z", cutoffAt: null, timezone: "Asia/Shanghai" }, counts: {}, plans: [], activePlan: null, attention: [], attentionTruncated: false } }));
  await page.route("**/api/work-session-corrections/mine?**", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/work-session-corrections/pending?**", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/payroll/management", (route) =>
    route.fulfill({ json: { members: [], periods: [], runs: [], latestItems: [], liveItems: [] } }),
  );
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/projects/catalog", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/timer", (route) =>
    route.fulfill({ json: { timer: null } }),
  );
  await page.route("**/api/work-policy", (route) => route.fulfill({ json: {
    manualEntryLookbackDays: 7, monthlyDeadlineEnabled: false, followingMonth: true,
    deadlineDay: "last", deadlineTime: "23:30", version: 1, timezone: "Asia/Shanghai", currentMonthDeadline: null,
  } }));
  await page.route("**/api/work-sessions/project-node-recommendations?**", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/evidence/capabilities", (route) => route.fulfill({ json: {
    fileUploads: { available: false, maxBytes: 0 }, references: { text: true, url: true },
  } }));
  await page.route("**/api/auth/mfa/totp", (route) =>
    route.fulfill({ json: { enabled: false, pending: false } }),
  );
  await page.route("**/api/auth/credentials", (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({
        json: {
          credentials: [
            {
              id: "00000000-0000-4000-8000-000000000031",
              kind: "email",
              maskedIdentifier: "o***r@example.test",
              verifiedAt: "2026-09-01T01:00:00.000Z",
              createdAt: "2026-09-01T01:00:00.000Z",
            },
          ],
          verifiedCount: 1,
        },
      });
    }
    return route.fulfill({
      status: 405,
      json: { error: "unexpected_credential_write" },
    });
  });
  await page.route("**/api/notifications", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/team-activity?**", (route) =>
    route.fulfill({
      json: { scope: "shared_projects", members: [], items: [] },
    }),
  );
  await page.route("**/api/ai/chat-capabilities", (route) =>
    route.fulfill({ json: { efforts: [] } }),
  );
  await page.route("**/api/ai/reports", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { items: [] } })
      : route.fulfill({
          status: 503,
          json: { error: "unexpected_ai_write", message: "Unexpected AI write" },
        }),
  );
  await page.route("**/api/search?**", (route) => {
    const query = new URL(route.request().url()).searchParams.get("q");
    return route.fulfill({
      json: {
        items:
          query === "实现"
            ? [
                {
                  id: "00000000-0000-4000-8000-000000000007",
                  kind: "project_node",
                  title: "实现项目画布",
                  subtitle: "工作台正式版",
                  href: "/projects/00000000-0000-4000-8000-000000000004?node=00000000-0000-4000-8000-000000000007",
                  occurredAt: "2026-09-02T01:00:00.000Z",
                },
              ]
            : [],
      },
    });
  });
  await page.route(
    "**/api/organization/ownership-transfers/pending-for-me",
    (route) => route.fulfill({ json: { transfer: null } }),
  );
  await page.route("**/api/organization/my-identities", (route) =>
    route.fulfill({
      json: { identities: [], availableIdentities: [], requests: [] },
    }),
  );
  await page.route("**/api/organization/identity-change-requests", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route(
    "**/api/organization/invitation-delivery-capabilities",
    (route) =>
      route.fulfill({
        json: {
          manual: { available: true },
          email: { available: false },
          phone: { available: false },
        },
      }),
  );
  await page.route("**/api/approvals?**", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/analytics/summary?**", (route) =>
    route.fulfill({
      json: {
        range: {
          from: "2026-08-05T00:00:00.000Z",
          to: "2026-09-04T00:00:00.000Z",
          timezone: "Asia/Shanghai",
        },
        totals: {
          sessionCount: 2,
          totalSeconds: 19_800,
          approvedSeconds: 14_400,
          pendingSeconds: 5_400,
        },
        byDay: [
          { date: "2026-09-01", seconds: 7_200 },
          { date: "2026-09-02", seconds: 12_600 },
        ],
        byMember: [
          {
            membershipId: "00000000-0000-4000-8000-000000000002",
            displayName: "林知夏",
            seconds: 19_800,
          },
        ],
        byProject: [
          {
            projectId: "00000000-0000-4000-8000-000000000004",
            projectName: "工作台正式版",
            projectStatus: "active",
            dueAt: "2026-10-01T00:00:00.000Z",
            seconds: 19_800,
          },
        ],
        byWorkType: [
          { workTypeId: null, workTypeName: "未分类", seconds: 19_800 },
        ],
        byOrgUnit: [
          {
            orgUnitId: "00000000-0000-4000-8000-000000000020",
            orgUnitName: "产品研发",
            seconds: 19_800,
          },
        ],
        bySource: [{ source: "timer", seconds: 19_800, count: 2 }],
        byApproval: [
          { status: "approved", seconds: 14_400, count: 1 },
          { status: "pending_review", seconds: 5_400, count: 1 },
        ],
        byHour: Array.from({ length: 24 }, (_, hour) => ({
          hour,
          seconds: hour === 9 ? 19_800 : 0,
            count: hour === 9 ? 2 : 0,
          })),
        projectWorkTypes: [
          {
            projectId: "00000000-0000-4000-8000-000000000004",
            projectName: "工作台正式版",
            workTypeId: null,
            workTypeName: "未分类",
            seconds: 19_800,
          },
        ],
        flow: {
          nodes: [
            { id: "project:00000000-0000-4000-8000-000000000004", label: "工作台正式版", kind: "project" },
            { id: "work_type:unassigned", label: "未分类", kind: "work_type" },
            { id: "approval:approved", label: "approved", kind: "approval" },
          ],
          links: [
            { source: "project:00000000-0000-4000-8000-000000000004", target: "work_type:unassigned", seconds: 19_800 },
            { source: "work_type:unassigned", target: "approval:approved", seconds: 19_800 },
          ],
        },
        anomalies: [
          { category: "gross_duration_over_16_hours", count: 1, seconds: 19_800 },
        ],
        projectHealth: [
          {
            projectId: "00000000-0000-4000-8000-000000000004",
            projectName: "工作台正式版",
            status: "active",
            dueAt: "2026-10-01T00:00:00.000Z",
            seconds: 19_800,
            progress: 62.5,
            blockedNodes: 1,
            totalNodes: 4,
          },
        ],
        forecast: {
          observed: [
            { date: "2026-08-31", seconds: 3_600 },
            { date: "2026-09-01", seconds: 7_200 },
            { date: "2026-09-02", seconds: 12_600 },
          ],
          predicted: [
            { date: "2026-09-03", seconds: 9_000, lowerSeconds: 6_000, upperSeconds: 12_000, confidence: "medium" },
            { date: "2026-09-04", seconds: 9_300, lowerSeconds: 6_300, upperSeconds: 12_300, confidence: "medium" },
          ],
          model: {
            method: "adaptive_weekday_backtest_v3",
            sampleDays: 30,
            nonZeroSampleDays: 18,
            horizonDays: 7,
            validationPoints: 14,
            validationWape: 0.18,
            intervalCoverage: 0.86,
            seasonalityStrength: 0.62,
            trendPerDay: 180,
          },
        },
        availableFilters: {
          members: [{ id: "00000000-0000-4000-8000-000000000002", label: "林知夏" }],
          projects: [{ id: "00000000-0000-4000-8000-000000000004", label: "工作台正式版" }],
          workTypes: [],
          orgUnits: [{ id: "00000000-0000-4000-8000-000000000020", label: "产品研发" }],
          approvalStates: ["approved", "pending_review"],
          sourceTypes: ["timer"],
        },
        funnel: [
          { stage: "已记录", count: 2 },
          { stage: "已提交", count: 2 },
          { stage: "已批准", count: 1 },
          { stage: "可计薪", count: 1 },
        ],
      },
    }),
  );
  await page.route("**/api/projects/*/nodes/*/versions", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            version: 2,
            snapshot: {
              title: "工作台正式版",
              assignees: [
                {
                  membershipId: "00000000-0000-4000-8000-000000000002",
                  isResponsible: true,
                },
              ],
            },
            changeSummary: "更新阶段进度",
            createdAt: "2026-09-02T01:00:00.000Z",
            createdBy: "00000000-0000-4000-8000-000000000002",
          },
          {
            version: 1,
            snapshot: { title: "工作台正式版" },
            changeSummary: "创建项目根节点",
            createdAt: "2026-09-01T01:00:00.000Z",
            createdBy: "00000000-0000-4000-8000-000000000002",
          },
        ],
      },
    }),
  );
  await page.route("**/api/projects/*/nodes/*/work-sessions", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/projects/*/recycle-bin", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/projects/*/members", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/projects/*/member-candidates", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/projects/*/tree", (route) =>
    route.fulfill({
      json: {
        project: {
          id: "00000000-0000-4000-8000-000000000004",
          key: "WIP",
          name: "工作台正式版",
          version: 3,
        },
        branches: [
          {
            id: "00000000-0000-4000-8000-000000000005",
            name: "主线",
            isDefault: true,
          },
        ],
        nodes: [
          {
            id: "00000000-0000-4000-8000-000000000006",
            branchId: "00000000-0000-4000-8000-000000000005",
            parentId: null,
            type: "phase",
            title: "工作台正式版",
            status: "in_progress",
            progress: "40",
            version: 2,
            sortOrder: 0,
          },
          {
            id: "00000000-0000-4000-8000-000000000007",
            branchId: "00000000-0000-4000-8000-000000000005",
            parentId: "00000000-0000-4000-8000-000000000006",
            type: "task",
            title: "实现项目画布",
            status: "in_progress",
            progress: "65",
            version: 1,
            sortOrder: 0,
          },
        ],
        nodeAssignees: [],
        edges: [
          {
            id: "00000000-0000-4000-8000-000000000008",
            sourceNodeId: "00000000-0000-4000-8000-000000000006",
            targetNodeId: "00000000-0000-4000-8000-000000000007",
            type: "depends_on",
            label: "包含",
          },
        ],
      },
    }),
  );
}

test("logs in and renders a factual empty workspace", async ({ page }, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "林知夏，今天好" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "移动端快速记录工作" }),
  ).toHaveCount(0);
  await expect(page.getByText("还没有工作记录")).toBeVisible();
  await expect(page.getByText("暂无计时")).toBeVisible();
  await expect(page.getByText("本周已记录工时", { exact: true })).toBeVisible();
  await expect(page.getByText("5 小时 30 分", { exact: true })).toBeVisible();
  await page.screenshot({
    animations: "disabled",
    fullPage: true,
    path: testInfo.outputPath("workspace.png"),
  });
});

test("TOTP login withholds the workspace until the second factor succeeds", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  let authenticated = false;
  await page.route("**/api/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "test-csrf-token" } }),
  );
  await page.route("**/api/auth/login", (route) =>
    route.fulfill({
      status: 202,
      json: {
        mfaRequired: true,
        challengeToken: "a".repeat(43),
        expiresAt: "2026-09-02T01:05:00.000Z",
      },
    }),
  );
  await page.route("**/api/auth/login/mfa", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      challengeToken: "a".repeat(43),
      code: "123456",
    });
    authenticated = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/me", (route) =>
    authenticated
      ? route.fulfill({
          json: {
            user: {
              id: "00000000-0000-4000-8000-000000000001",
              membershipId: "00000000-0000-4000-8000-000000000002",
              organizationId: "00000000-0000-4000-8000-000000000003",
              displayName: "林知夏",
            },
            permissions: [],
          },
        })
      : route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
  await page.route("**/api/work-sessions?**", (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } }),
  );
  await page.route("**/api/timer", (route) =>
    route.fulfill({ json: { timer: null } }),
  );
  await page.route("**/api/notifications", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "验证身份" })).toBeVisible();
  await page.getByLabel("动态验证码").fill("123456");
  await page.getByRole("button", { name: "完成安全登录" }).click();
  await expect(
    page.getByRole("heading", { name: "林知夏，今天好" }),
  ).toBeVisible();
});

test("password reset requests a generic verified-channel delivery without exposing a token", async ({
  page,
}) => {
  await page.route("**/api/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "test-csrf-token" } }),
  );
  await page.route("**/api/me", (route) =>
    route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
  await page.route("**/api/auth/password-reset/request", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      identifier: "member@example.test",
    });
    await route.fulfill({
      status: 202,
      json: {
        accepted: true,
        message: "若该邮箱或手机号对应有效账号，重置链接将通过已验证渠道发送。",
      },
    });
  });
  await page.goto("/login");
  await page.getByRole("link", { name: "忘记密码？" }).click();
  await expect(page.getByRole("heading", { name: "重置密码" })).toBeVisible();
  // React StrictMode intentionally mounts a newly navigated form twice in the
  // development server used by Playwright. Wait for both paint turns before
  // simulating a user's input so the assertion exercises the settled screen,
  // rather than racing the development-only remount.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await page.getByRole("button", { name: "使用其他找回方式" }).click();
  await page.getByLabel("邮箱或手机号").fill("member@example.test");
  const deliveryResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/auth/password-reset/request" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "提交重置申请" }).click();
  expect((await deliveryResponse).status()).toBe(202);
  await expect(page.getByRole("status")).toHaveText(
    "若该邮箱或手机号对应有效账号，重置链接将通过已验证渠道发送。",
  );
  await expect(page.locator("text=/[A-Za-z0-9_-]{32,}/")).toHaveCount(0);
});

test("an Owner session cannot swallow an employee invitation link", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const token = "employee-invitation-token-that-is-long-enough-123456";
  let accepted = false;
  await page.route("**/api/auth/invitations/inspect", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ token });
    await route.fulfill({
      json: {
        valid: true,
        serverTime: "2026-09-04T05:00:00.000Z",
        expiresAt: "2026-09-11T05:00:00.000Z",
        displayName: "受邀员工",
      },
    });
  });
  await page.route("**/api/auth/invitations/accept", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      token,
      password: "Employee-Secure-Password-123!",
    });
    accepted = true;
    await route.fulfill({ json: { accepted: true } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();

  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto(`/invite#token=${token}`);
  await expect(page).not.toHaveURL(new RegExp(token));
  await expect(page.getByRole("heading", { name: "接受组织邀请" })).toBeVisible();
  await expect(page.getByText(/当前是唯一 Owner“林知夏”/)).toBeVisible();
  await expect(page.getByLabel("设置密码")).toHaveCount(0);

  await page
    .getByRole("button", { name: "退出当前账号并继续接受邀请" })
    .click();
  await expect(page.getByText(/邀请有效，将激活“受邀员工”/)).toBeVisible();
  await page
    .getByLabel("设置密码")
    .fill("Employee-Secure-Password-123!");
  await page.getByRole("button", { name: "接受邀请并激活账号" }).click();
  await expect.poll(() => accepted).toBe(true);
  await expect(page).toHaveURL(/\/login$/);
});

test("an existing session must be ended before a password-reset capability is used", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const token = "member-password-reset-token-that-is-long-enough-123456";
  await page.route("**/api/auth/password-reset/complete", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      token,
      password: "Member-New-Secure-Password-123!",
    });
    await route.fulfill({ json: { reset: true } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto(`/reset-password#token=${token}`);
  await expect(page.getByText(/当前是唯一 Owner“林知夏”/)).toBeVisible();
  await page
    .getByRole("button", { name: "退出当前账号并继续重置密码" })
    .click();
  await page
    .getByLabel("新密码", { exact: true })
    .fill("Member-New-Secure-Password-123!");
  await page
    .getByLabel("确认新密码")
    .fill("Member-New-Secure-Password-123!");
  await page
    .getByRole("button", { name: "重置密码并撤销旧会话" })
    .click();
  await expect(page).toHaveURL(/\/login$/);
});

test("password controls expose values only on explicit user action", async ({
  page,
}) => {
  await page.route("**/api/me", (route) =>
    route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
  await page.goto("/login");
  const password = page.getByLabel("密码");
  await password.fill("Visible-Only-When-Requested-123!");
  await expect(password).toHaveAttribute("type", "password");
  await page.getByRole("button", { name: "显示输入内容" }).click();
  await expect(password).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "隐藏输入内容" }).click();
  await expect(password).toHaveAttribute("type", "password");
});

test("Owner can configure a versioned plan while calendar periods stay automatic", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const memberId = "00000000-0000-4000-8000-000000000099";
  await page.route("**/api/payroll/me", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  let savedCutoffMinute = 1080;
  await page.route("**/api/payroll/management", (route) =>
    route.fulfill({
      json: {
        members: [
          {
            membershipId: memberId,
            displayName: "陈远航",
            status: "active",
            isOwner: false,
            plan: null,
          },
        ],
        periods: [],
        runs: [],
        latestItems: [],
        liveItems: [
          {
            membershipId: memberId,
            displayName: "陈远航",
            preview: {
              period: {
                startsAt: "2026-09-01T00:00:00.000Z",
                endsAt: "2026-10-01T00:00:00.000Z",
                cutoffAt: "2026-10-15T10:00:00.000Z",
              },
              currency: "CNY",
              planType: "hourly",
              baseAmount: "88.500000",
              approvedSeconds: 14_400,
              pendingSeconds: 3_600,
              weeklyBonusSeconds: 18_000,
              weeklyBonusEstimatedSeconds: 0,
              estimatedAmount: "442.500000",
              includesPending: true,
              needsReview: false,
            },
          },
        ],
        settings: { timezone: "Asia/Shanghai", payrollCutoffDay: 15, payrollCutoffMinute: savedCutoffMinute },
      },
    }),
  );
  let settingsPayload: Record<string, unknown> | null = null;
  await page.route("**/api/payroll/settings", async (route) => {
    settingsPayload = route.request().postDataJSON() as Record<string, unknown>;
    savedCutoffMinute = Number(settingsPayload.payrollCutoffMinute);
    await route.fulfill({ json: { settings: settingsPayload } });
  });
  let planPayload: Record<string, unknown> | null = null;
  await page.route(`**/api/payroll/members/${memberId}/plan`, async (route) => {
    planPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      json: {
        result: {
          version: { effectiveFrom: String(planPayload.effectiveFrom) },
        },
      },
    });
  });
  let periodPayload: Record<string, unknown> | null = null;
  await page.route("**/api/payroll/periods", async (route) => {
    periodPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 201, json: { period: { id: "period-1" } } });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/payroll-management");
  await expect(
    page.getByRole("heading", { name: "薪资管理" }),
  ).toBeVisible();
  await expect(page.getByRole("img", { name: "团队成员薪资对比" })).toBeVisible();
  await page.getByRole("navigation", { name: "薪资管理导航" }).getByRole("link", { name: "成员方案", exact: true }).click();
  await page
    .getByRole("combobox", { name: "成员", exact: true })
    .selectOption(memberId);
  await page.getByLabel("计薪类型").selectOption("hourly");
  await page.getByLabel("基础时薪").fill("88.50");
  await page.getByRole("button", { name: "添加补贴" }).click();
  await page.getByLabel("第 1 项补贴名称").fill("交通补贴");
  await page.getByLabel("第 1 项补贴金额").fill("500");
  await expect(page.getByLabel("第 1 项补贴计入方式")).toHaveValue("period_end");
  await page.getByLabel("第 1 项补贴计入方式").selectOption("prorated");
  await page.getByRole("button", { name: "添加补贴" }).click();
  await page.getByLabel("第 2 项补贴名称").fill("通信补贴");
  await page.getByLabel("第 2 项补贴金额").fill("300");
  await page.getByLabel("第 2 项补贴计入方式").selectOption("period_end");
  await page.getByText("周末倍率", { exact: true }).click();
  await page.getByLabel("启用周超时奖励").check();
  await page.getByRole("button", { name: "保存薪资方案新版本" }).click();
  await expect.poll(() => planPayload).not.toBeNull();
  expect(planPayload).toMatchObject({
    type: "hourly",
    currency: "CNY",
    baseAmount: "88.50",
    pendingReviewCountsInEstimate: true,
    subsidies: [
      { name: "交通补贴", amount: "500", distribution: "prorated" },
      { name: "通信补贴", amount: "300", distribution: "period_end" },
    ],
  });
  await expect.poll(() => planPayload?.rules).toEqual([
    { type: "weekend", priority: 100, multiplier: "2" },
    {
      type: "weekly_bonus",
      priority: 400,
      thresholdSeconds: 108_000,
      rewardSeconds: 18_000,
    },
  ]);

  await page.getByRole("navigation", { name: "薪资管理导航" }).getByRole("link", { name: "结算设置", exact: true }).click();
  await expect(page.getByRole("heading", { name: "自动月度结算" })).toBeVisible();
  await expect(page.getByLabel("结算截止日（每月）")).toHaveCount(0);
  expect(settingsPayload).toBeNull();
  await page.getByRole("navigation", { name: "薪资管理导航" }).getByRole("link", { name: "周期结算", exact: true }).click();
  await expect(page.getByRole("button", { name: "保存老板指定周期" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "计算并查看薪资总览" })).toHaveCount(0);
  await expect(page.getByText(/每月 1 日 00:00 至月末 23:59:59/)).toBeVisible();
  expect(periodPayload).toBeNull();
});

for (const distribution of [undefined, "daily", "prorated"]) {
  test(`Owner editing a ${distribution ?? "legacy default"} subsidy sees and saves the intended fixed or explicit policy`, async ({ page }) => {
    await mockAuthenticatedWorkspace(page);
    const memberId = "00000000-0000-4000-8000-000000000099";
    await page.route("**/api/payroll/me", (route) => route.fulfill({ json: { items: [], currentPlan: null, livePreview: null } }));
    await page.route("**/api/payroll/management", (route) => route.fulfill({ json: {
      members: [{ membershipId: memberId, displayName: "独立补贴成员", status: "active", isOwner: false,
        plan: { plan: { name: "原有个人方案", type: "hourly", currency: "CNY", activeVersion: 1 },
          version: { version: 1, type: "hourly", baseAmount: "100.000000", effectiveFrom: "2026-08-01T00:00:00Z", effectiveTo: null,
            pendingReviewCountsInEstimate: true, config: { subsidies: [{ name: "个人补贴", amount: "168.19", ...(distribution ? { distribution } : {}) }] } }, rules: [] } }],
      periods: [], runs: [], latestItems: [], liveItems: [], settings: { timezone: "Asia/Shanghai", payrollCutoffDay: 15 },
    } }));
    let saved: Record<string, unknown> | null = null;
    await page.route(`**/api/payroll/members/${memberId}/plan`, async (route) => {
      saved = route.request().postDataJSON();
      await route.fulfill({ json: { result: { version: { effectiveFrom: saved!.effectiveFrom } } } });
    });
    await page.goto("/login"); await page.getByLabel("邮箱或手机号").fill("owner@example.test");
    await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
    await page.goto("/payroll-management/plans");
    await page.getByRole("combobox", { name: "成员", exact: true }).selectOption(memberId);
    const expected = distribution === "prorated" ? "prorated" : "period_end";
    await expect(page.getByLabel("第 1 项补贴金额")).toHaveValue("168.19");
    await expect(page.getByLabel("第 1 项补贴计入方式")).toHaveValue(expected);
    await page.getByRole("button", { name: "保存薪资方案新版本" }).click();
    await expect.poll(() => saved).not.toBeNull();
    expect(saved).toMatchObject({ subsidies: [{ name: "个人补贴", amount: "168.19", distribution: expected }] });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  });
}

test("Owner payroll keeps settlement controls visible when one live estimate has invalid work", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/payroll/me", (route) => route.fulfill({ json: { items: [], currentPlan: null, livePreview: null } }));
  await page.route("**/api/payroll/management", (route) => route.fulfill({ json: {
    members: [{ membershipId: "00000000-0000-4000-8000-000000000099", displayName: "陈远航", status: "active", isOwner: false, plan: null }],
    periods: [], runs: [], latestItems: [], liveItems: [],
    liveItemIssues: [{ membershipId: "00000000-0000-4000-8000-000000000099", displayName: "陈远航", message: "工时 00000000-0000-4000-8000-000000000456 的净时长与休息区间不一致。" }],
    settings: { timezone: "Asia/Shanghai", payrollCutoffDay: 10, payrollCutoffMinute: 1080 },
  } }));
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/payroll-management");
  await expect(page.getByText("部分成员的实时薪资预估暂不可用")).toBeVisible();
  await expect(page.getByText(/00000000-0000-4000-8000-000000000456/)).toBeVisible();
  await page.getByRole("navigation", { name: "薪资管理导航" }).getByRole("link", { name: "成员方案", exact: true }).click();
  await expect(page.getByRole("heading", { name: "成员薪资方案" })).toBeVisible();
  await page.getByRole("navigation", { name: "薪资管理导航" }).getByRole("link", { name: "周期结算", exact: true }).click();
  await expect(page.getByRole("heading", { name: "月度薪资" })).toBeVisible();
});

test("Owner cannot accidentally cancel calculations or delete automatic periods", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  let cancelled = false;
  let deleted = false;
  await page.route("**/api/payroll/management", (route) =>
    route.fulfill({
      json: {
        members: [],
        periods: deleted
          ? []
          : [{
              id: "period-undo",
              name: "2026 年 9 月",
              status: cancelled ? "open" : "pending_confirmation",
              startsAt: "2026-09-01T00:00:00.000Z",
              endsAt: "2026-10-01T00:00:00.000Z",
              cutoffAt: "2026-10-10T10:00:00.000Z",
            }],
        runs: cancelled
          ? []
          : [{
              run: {
                id: "run-undo",
                runNumber: 1,
                status: "ready",
                createdAt: "2026-09-04T10:00:00.000Z",
              },
              period: { id: "period-undo", name: "2026 年 9 月" },
            }],
        latestItems: [],
        liveItems: [],
        settings: {
          timezone: "Asia/Shanghai",
          payrollCutoffDay: 10,
          payrollCutoffMinute: 1_080,
        },
      },
    }),
  );
  await page.route("**/api/payroll-runs/run-undo/cancel-calculation", async (route) => {
    cancelled = true;
    await route.fulfill({ json: { run: { id: "run-undo", status: "cancelled" } } });
  });
  await page.route("**/api/payroll/periods/period-undo", async (route) => {
    deleted = true;
    await route.fulfill({ json: { result: { id: "period-undo", deleted: true } } });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/payroll-management/periods");
  await expect(page.locator(".payroll-period-card[data-settlement-state=ready]")).toContainText("待确认交接");
  await expect(page.getByRole("button", { name: "核对导出预览" })).toBeVisible();
  await expect(page.getByRole("button", { name: "撤销本次计算" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "撤销误建周期" })).toHaveCount(0);
  expect(cancelled).toBe(false);
  expect(deleted).toBe(false);
});

test("personal payroll renders reconciled totals, daily pay, period trend, and components", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page, { isOwner: false });
  await page.route("**/api/payroll/management", (route) =>
    route.fulfill({ json: { members: [], periods: [], runs: [] } }),
  );
  let acknowledgedPayslip = false;
  await page.route("**/api/payroll/payslips/payslip-1/acknowledge", async (route) => {
    acknowledgedPayslip = true;
    await route.fulfill({
      json: { payslip: { id: "payslip-1", acknowledgedAt: new Date().toISOString() } },
    });
  });
  await page.route("**/api/payroll/me", (route) =>
    route.fulfill({
      json: {
        currentPlan: {
          plan: { name: "标准时薪", type: "hourly", currency: "CNY" },
          version: {
            type: "hourly",
            baseAmount: "100.000000",
            effectiveFrom: "2026-01-01T00:00:00.000Z",
          },
        },
        livePreview: {
          period: {
            startsAt: "2026-09-01T00:00:00.000Z",
            endsAt: "2026-10-01T00:00:00.000Z",
            cutoffAt: "2026-10-10T10:00:00.000Z",
          },
          currency: "CNY",
          planType: "hourly",
          baseAmount: "100.000000",
          subsidies: [
            { name: "交通补贴", amount: "50.000000" },
            { name: "通信补贴", amount: "30.000000" },
          ],
          subsidyTotal: "80.000000",
          approvedSeconds: 28_800,
          pendingSeconds: 3_600,
          weeklyBonusSeconds: 0,
          weeklyBonusEstimatedSeconds: 18_000,
          projectedWeeklyBonusSeconds: 18_000,
          weeklyBonusRule: {
            thresholdSeconds: 108_000,
            rewardSeconds: 18_000,
          },
          estimatedAmount: "1400.000000",
          projectedPeriodAmount: "3600.000000",
          projection: {
            method: "adaptive_weekday_backtest_v3",
            historyWindowDays: 84,
            trainedThrough: "2026-09-04",
            sampleDays: 4,
            nonZeroSampleDays: 2,
            horizonDays: 26,
            includesKnownFutureRecords: false,
            validationPoints: 0,
            validationWape: null,
            intervalCoverage: null,
            seasonalityStrength: 0,
            trendPerDay: 0,
          },
          calculationBreakdown: {
            confirmedWorkAmount: "800.000000",
            pendingWorkAmount: "100.000000",
            confirmedBonusAmount: "0.000000",
            estimatedBonusAmount: "500.000000",
          },
          currentWeek: {
            weekStartDate: "2026-08-31",
            startsOn: "2026-09-01",
            endsOn: "2026-09-06",
            approvedSeconds: 28_800,
            pendingSeconds: 3_600,
            totalSeconds: 32_400,
            weeklyBonusSeconds: 0,
            weeklyBonusEstimatedSeconds: 18_000,
          },
          weeklyBreakdown: [{
            weekStartDate: "2026-08-31",
            startsOn: "2026-09-01",
            endsOn: "2026-09-06",
            approvedSeconds: 28_800,
            pendingSeconds: 3_600,
            weeklyBonusSeconds: 0,
            weeklyBonusEstimatedSeconds: 18_000,
          }],
          salaryTimeline: [
            {
              date: "2026-09-03",
              approvedAmount: "400.000000",
              pendingAmount: "0.000000",
              totalAmount: "400.000000",
              approvedSeconds: 14_400,
              pendingSeconds: 0,
              workedSeconds: 14_400,
              bonusSeconds: 0,
              weeklyBonusSeconds: 0,
              weeklyBonusEstimatedSeconds: 0,
              projectedBonusSeconds: 0,
              projectedDailyAmount: "400.000000",
              actualCumulativeAmount: "400.000000",
              projectedCumulativeAmount: "400.000000",
              projectedLowerCumulativeAmount: "400.000000",
              projectedUpperCumulativeAmount: "400.000000",
              forecastConfidence: null,
              forecastSource: "actual",
              forecast: false,
            },
            {
              date: "2026-09-04",
              approvedAmount: "400.000000",
              pendingAmount: "600.000000",
              totalAmount: "1000.000000",
              approvedSeconds: 14_400,
              pendingSeconds: 3_600,
              workedSeconds: 18_000,
              bonusSeconds: 18_000,
              weeklyBonusSeconds: 0,
              weeklyBonusEstimatedSeconds: 18_000,
              projectedBonusSeconds: 0,
              projectedDailyAmount: "1000.000000",
              actualCumulativeAmount: "1400.000000",
              projectedCumulativeAmount: "1400.000000",
              projectedLowerCumulativeAmount: "1400.000000",
              projectedUpperCumulativeAmount: "1400.000000",
              forecastConfidence: null,
              forecastSource: "actual",
              forecast: false,
            },
            {
              date: "2026-09-05",
              approvedAmount: "0.000000",
              pendingAmount: "0.000000",
              totalAmount: "0.000000",
              approvedSeconds: 0,
              pendingSeconds: 0,
              workedSeconds: 0,
              bonusSeconds: 0,
              weeklyBonusSeconds: 0,
              weeklyBonusEstimatedSeconds: 0,
              projectedBonusSeconds: 0,
              projectedDailyAmount: "150.000000",
              actualCumulativeAmount: null,
              projectedCumulativeAmount: "1550.000000",
              projectedLowerCumulativeAmount: "1480.000000",
              projectedUpperCumulativeAmount: "1650.000000",
              forecastConfidence: "low",
              forecastSource: "calendar_model",
              forecast: true,
            },
          ],
          includesPending: true,
          needsReview: false,
        },
        summary: [
          {
            currency: "CNY",
            settledAmount: "4000.000000",
            pendingAmount: "900.000000",
            totalAmount: "4900.000000",
          },
        ],
        items: [
          {
            item: {
              id: "payroll-item-1",
              currency: "CNY",
              approvedSeconds: 28_800,
              pendingSeconds: 3_600,
              grossAmount: "880.000000",
              adjustmentAmount: "20.000000",
              finalAmount: "900.000000",
              estimate: true,
              needsReview: false,
            },
            run: {
              id: "run-1",
              runNumber: 2,
              status: "settled",
              calculationVersion: "payroll-engine-v2-daily-trace",
            },
            period: {
              name: "2026 年 9 月",
              startsAt: "2026-09-01T00:00:00.000Z",
              endsAt: "2026-10-01T00:00:00.000Z",
              status: "locked",
            },
            payslip: {
              id: "payslip-1",
              issuedAt: "2026-10-10T10:00:00.000Z",
              acknowledgedAt: null,
            },
            dailyBreakdown: [
              { date: "2026-09-03", amount: "400.000000", estimatedAmount: "0.000000" },
              { date: "2026-09-04", amount: "500.000000", estimatedAmount: "100.000000" },
            ],
            components: [
              {
                id: "component-1",
                type: "base",
                label: "基础工时",
                quantity: "28800.000000",
                unit: "second",
                rate: "100.000000",
                multiplier: "1.000000",
                amount: "880.000000",
              },
              {
                id: "component-2",
                type: "allowance",
                label: "补贴",
                quantity: null,
                unit: null,
                rate: null,
                multiplier: null,
                amount: "20.000000",
              },
            ],
          },
        ],
      },
    }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/payroll");
  await expect(page.getByRole("heading", { name: "我的薪资" })).toBeVisible();
  await expect(page.getByText("本月实时预估", { exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "个人薪资导航" }).getByRole("link", { name: "计算依据", exact: true }).click();
  await expect(page.getByText("¥100.00 / 小时", { exact: true })).toBeVisible();
  await expect(page.getByText(/本周已记录工时 · 9月1日—9月6日（月界截断）/)).toBeVisible();
  await expect(page.getByText("周奖励工时（含预估）", { exact: true })).toBeVisible();
  await expect(page.getByText("2 项固定补贴", { exact: true })).toBeVisible();
  await expect(page.getByText(/交通补贴 ¥50\.00/).first()).toBeVisible();
  await expect(page.getByText(/待审核预估 5 小时 0 分/)).toBeVisible();
  await expect(page.getByText("本月实时预估怎样计算", { exact: true })).toBeVisible();
  await expect(page.getByText(/¥800.00 已批准工作计薪/)).toBeVisible();
  await page.getByRole("navigation", { name: "个人薪资导航" }).getByRole("link", { name: "工时明细", exact: true }).click();
  await expect(page.getByText("每周工时", { exact: true })).toBeVisible();
  await expect(page.getByText("每日工时", { exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "个人薪资导航" }).getByRole("link", { name: "趋势与预测", exact: true }).click();
  await expect(
    page.getByRole("img", {
      name: "本月每日薪资、工时、累计金额与未来预测",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "每日工时、薪资与月末预测" }),
  ).toBeVisible();
  await expect(
    page.getByRole("img", { name: "本月薪资累计与未来预测" }),
  ).toBeVisible();
  const salaryPanels = page.locator(".salary-forecast-panel");
  await expect(salaryPanels).toHaveCount(2);
  const firstPanelBox = await salaryPanels.first().boundingBox();
  expect(firstPanelBox?.width).toBeGreaterThan(240);
  const secondPanelBox = await salaryPanels.nth(1).boundingBox();
  expect(Math.abs((firstPanelBox?.width ?? 0) - (secondPanelBox?.width ?? 0))).toBeLessThan(2);
  await expect(page.getByText(/84 天滚动历史/).first()).toBeVisible();
  await page.getByRole("navigation", { name: "个人薪资导航" }).getByRole("link", { name: "历史工资单", exact: true }).click();
  await expect(page.getByText("本月实时预估", { exact: true })).toHaveCount(0);
  await expect(page.getByText("当前应结")).toBeVisible();
  await expect(page.getByText("¥900.00", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("img", { name: "2026 年 9 月每日薪资" })).toBeVisible();
  await expect(page.getByRole("img", { name: "周期薪资趋势" })).toBeVisible();
  await expect(page.getByRole("img", { name: "2026 年 9 月薪资构成瀑布图" })).toBeVisible();
  await expect(page.getByRole("paragraph").filter({ hasText: /^基础工时$/ })).toBeVisible();
  await expect(page.getByRole("paragraph").filter({ hasText: /^补贴$/ })).toBeVisible();
  await page.getByRole("button", { name: "确认已收到薪资" }).click();
  await expect.poll(() => acknowledgedPayslip).toBe(true);
});

test("payroll managers follow their own cited item and missing sources cannot select an unrelated payslip", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/payroll/me", (route) => route.fulfill({ json: {
    currentPlan: null, livePreview: null, summary: [], items: [{
      item: { id: "cited-own-item", currency: "CNY", approvedSeconds: 3600, pendingSeconds: 0, grossAmount: "123.00", adjustmentAmount: "2.00", finalAmount: "125.00", estimate: false, needsReview: false },
      run: { id: "own-run", runNumber: 1, status: "ready", calculationVersion: "verified" },
      period: { id: "own-period", name: "本人来源验收周期", startsAt: "2026-09-01T00:00:00.000Z", endsAt: "2026-10-01T00:00:00.000Z", status: "open" },
      payslip: null, dailyBreakdown: [], components: [{ id: "cited-own-component", type: "base", label: "本人已核对基础工时", quantity: "3600", unit: "second", rate: "123.00", multiplier: "1.00", amount: "123.00" }],
    }],
  } }));
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/payroll?source=cited-own-component");
  await expect(page.getByRole("heading", { name: "我的薪资", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "计薪明细", exact: true })).toBeVisible();
  await expect(page.getByText("本人已核对基础工时", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "薪资管理", exact: true })).toHaveCount(0);
  await page.goto("/payroll?source=unknown-old-source");
  await expect(page.getByRole("alert").filter({ hasText: "该来源未出现在当前授权与日期范围内" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "计薪明细", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "查看当前可用薪资批次" }).click();
  await expect(page).toHaveURL(/\/payroll\/history$/);
  await expect(page.getByRole("paragraph").filter({ hasText: /^本人已核对基础工时$/ })).toBeVisible();
});

test("contact verification consumes a fragment capability without leaving it in the address bar", async ({
  page,
}) => {
  const token = "v".repeat(43);
  await page.route("**/api/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "test-csrf-token" } }),
  );
  await page.route("**/api/me", (route) =>
    route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
  await page.route("**/api/auth/credentials/verify", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ token });
    await route.fulfill({
      json: {
        verified: true,
        credential: {
          id: "00000000-0000-4000-8000-000000000032",
          kind: "phone",
          maskedIdentifier: "+********0000",
          verifiedAt: "2026-09-03T01:00:00.000Z",
          createdAt: "2026-09-03T00:00:00.000Z",
        },
      },
    });
  });

  await page.goto(`/verify-contact#token=${token}`);
  await expect(page).not.toHaveURL(new RegExp(token));
  await page.getByRole("button", { name: "确认验证联系方式" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "手机号已验证。现在可使用这项方式登录或找回密码。",
  );
});

test("initial Owner setup submits an optional E.164 phone as pending alongside the email bootstrap", async ({
  page,
}) => {
  const setupToken = "s".repeat(43);
  await page.route("**/api/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "test-csrf-token" } }),
  );
  await page.route("**/api/me", (route) =>
    route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
  await page.route("**/api/setup/status", (route) =>
    route.fulfill({ json: { completed: false, setupAvailable: true } }),
  );
  // The setup page deliberately adopts the browser's IANA time zone. Resolve
  // it from the same page context instead of making this request-contract test
  // depend on the machine where Playwright happens to run.
  let browserTimezone = "Asia/Shanghai";
  await page.route("**/api/setup/initial-owner", async (route) => {
    expect(route.request().headers()["x-setup-token"]).toBe(setupToken);
    expect(route.request().postDataJSON()).toEqual({
      organizationName: "示例工作室",
      displayName: "林知夏",
      email: "owner@example.test",
      phone: "+8613812345678",
      password: "ChangeMe-OnlyForLocalDev-123!",
      timezone: browserTimezone,
    });
    await route.fulfill({
      status: 201,
      json: {
        organizationId: "00000000-0000-4000-8000-000000000003",
        userId: "00000000-0000-4000-8000-000000000001",
        membershipId: "00000000-0000-4000-8000-000000000002",
        phoneVerificationPending: true,
      },
    });
  });

  await page.goto("/setup");
  browserTimezone = await page.evaluate(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
  );
  await page.getByLabel("组织名称").fill("示例工作室");
  await page.getByLabel("Owner 姓名").fill("林知夏");
  await page.getByLabel("Owner 邮箱").fill("owner@example.test");
  await page.getByLabel("Owner 手机号（可选）").fill("+8613812345678");
  await page
    .getByLabel("Owner 密码")
    .fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByLabel("初始化令牌").fill(setupToken);
  const response = page.waitForResponse(
    (candidate) =>
      new URL(candidate.url()).pathname === "/api/setup/initial-owner" &&
      candidate.request().method() === "POST",
  );
  await page.getByRole("button", { name: "创建组织与唯一 Owner" }).click();
  expect((await response).status()).toBe(201);
  await expect(page).toHaveURL(/\/login$/);
});

test("account security creates a pending phone binding through the authenticated channel", async ({
  page,
}, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/auth/credentials", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        json: {
          credentials: [
            {
              id: "00000000-0000-4000-8000-000000000031",
              kind: "email",
              maskedIdentifier: "o***r@example.test",
              verifiedAt: "2026-09-01T01:00:00.000Z",
              createdAt: "2026-09-01T01:00:00.000Z",
            },
          ],
          verifiedCount: 1,
        },
      });
      return;
    }
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({
      kind: "phone",
      identifier: "+8613812345678",
      password: "ChangeMe-OnlyForLocalDev-123!",
    });
    await route.fulfill({
      status: 202,
      json: {
        credential: {
          id: "00000000-0000-4000-8000-000000000032",
          kind: "phone",
          maskedIdentifier: "+********5678",
          verifiedAt: null,
          createdAt: "2026-09-03T01:00:00.000Z",
        },
        delivery: {
          kind: "phone",
          expiresAt: "2026-09-04T01:00:00.000Z",
          status: "sent",
        },
      },
    });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/security");
  await expect(page.getByRole("heading", { name: "账户安全" })).toBeVisible();
  if (page.viewportSize()!.width < 640) {
    const identityHeader = page.locator('[data-ui="card-header"]').filter({ has: page.getByRole("heading", { name: "我的专业身份", exact: true }) });
    const emptyGap = await identityHeader.evaluate((element) => {
      const text = element.querySelector("div > p:last-child")!.getBoundingClientRect();
      const badge = element.querySelector('[data-ui="badge"]')!.getBoundingClientRect();
      return badge.top - text.bottom;
    });
    expect(emptyGap).toBeLessThanOrEqual(16);
  }
  await page.screenshot({ path: testInfo.outputPath("security-layout.png"), fullPage: true });
  await page.getByLabel("新联系方式类型").selectOption("phone");
  await page.getByLabel("新手机号").fill("+8613812345678");
  await page
    .getByLabel("当前账户密码（用于联系方式操作）")
    .fill("ChangeMe-OnlyForLocalDev-123!");
  const deliveryResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/auth/credentials" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "发送验证链接" }).click();
  expect((await deliveryResponse).status()).toBe(202);
  await expect(page.getByRole("status").filter({ hasText: "手机号验证消息已发送" })).toContainText("手机号验证消息已发送");
});

test("notification panel marks one item read or unread and supports all read", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const notifications = [{
    id: "00000000-0000-4000-8000-000000000041",
    title: "待审核提醒",
    body: "有一条工时等待处理",
    severity: "warning",
    actionUrl: "/approvals",
    readAt: null,
    createdAt: "2026-09-02T01:00:00.000Z",
  }, {
    id: "00000000-0000-4000-8000-000000000042",
    title: "项目到期提醒",
    body: "有一个项目节点即将到期",
    severity: "info",
    actionUrl: "/projects",
    readAt: null as string | null,
    createdAt: "2026-09-02T01:30:00.000Z",
  }];
  await page.route("**/api/notifications", (route) =>
    route.fulfill({ json: { items: notifications } }),
  );
  await page.route("**/api/notifications/*/read", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    const notification = notifications.find((item) => item.id === id)!;
    notification.readAt = "2026-09-02T02:00:00.000Z";
    await route.fulfill({ json: { notification } });
  });
  await page.route("**/api/notifications/*/unread", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    const notification = notifications.find((item) => item.id === id)!;
    notification.readAt = null;
    await route.fulfill({ json: { notification } });
  });
  await page.route("**/api/notifications/read-all", async (route) => {
    notifications.forEach((item) => { item.readAt = "2026-09-02T02:00:00.000Z"; });
    await route.fulfill({ json: { updatedCount: notifications.length } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByRole("button", { name: /通知，2 条未读/ }).click();
  await expect(page.getByText("待审核提醒")).toBeVisible();
  await page.getByRole("button", { name: "标已读", exact: true }).first().click();
  await expect(page.getByRole("button", { name: "标未读", exact: true })).toHaveCount(1);
  await page.getByRole("button", { name: "标未读", exact: true }).click();
  await expect(page.getByText("2 条未读")).toBeVisible();
  await page.getByRole("button", { name: "全部已读" }).click();
  await expect(page.getByText("0 条未读")).toBeVisible();
  await expect(page.getByRole("button", { name: "标未读", exact: true })).toHaveCount(2);
});

test("notification preferences can disable a worker-backed category", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const preference = {
    category: "timer_long_running",
    inAppEnabled: true,
    pushEnabled: false,
    emailEnabled: false,
    quietHours: {},
    mutedUntil: null,
  };
  let quietHoursUpdate: unknown;
  await page.route("**/api/notification-preferences", async (route) => {
    if (route.request().method() === "GET")
      await route.fulfill({ json: { items: [preference] } });
    else {
      expect(route.request().postDataJSON()).toEqual({ category:preference.category, inAppEnabled:false });
      await route.fulfill({
        json: { preference: { ...preference, inAppEnabled: false } },
      });
    }
  });
  await page.route("**/api/push/configuration", (route) =>
    route.fulfill({
      json: { available: false, publicKey: null, activeSubscriptions: [] },
    }),
  );
  await page.route(
    "**/api/notification-preferences/quiet-hours",
    async (route) => {
      quietHoursUpdate = route.request().postDataJSON();
      await route.fulfill({
        json: {
          quietHours: {
            start: "02:00",
            end: "05:00",
            timeZone: "Asia/Shanghai",
          },
          categoryCount: 15,
        },
      });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/notification-preferences");
  await expect(page.getByRole("heading", { name: "通知设置" })).toBeVisible();
  await expect(page.getByText("服务器还未启用推送。")).toBeVisible();
  await page
    .getByText("长时间计时")
    .locator("xpath=../..")
    .getByRole("button", { name: "站内 已开" })
    .click();
  await page.getByRole("button", { name: "应用到全部分类" }).click();
  await expect.poll(() => quietHoursUpdate).toEqual({
    quietHours: {
      start: "02:00",
      end: "05:00",
      timeZone: "Asia/Shanghai",
    },
  });
});

test("CSV import blocks invalid previews and confirms only the previewed content", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const csv =
    "startAt,endAt,content\n2026-09-02T01:00:00.000Z,2026-09-02T02:00:00.000Z,导入验收";
  await page.route("**/api/imports/work-sessions/preview", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ csv });
    await route.fulfill({
      json: {
        importId: "00000000-0000-4000-8000-000000000051",
        hash: "a".repeat(64),
        rowCount: 1,
        validCount: 1,
        errors: [],
      },
    });
  });
  await page.route(
    "**/api/imports/00000000-0000-4000-8000-000000000051/confirm",
    async (route) => {
      expect(route.request().postDataJSON()).toEqual({ csv });
      await route.fulfill({ json: { importedCount: 1 } });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "林知夏，今天好" }),
  ).toBeVisible();
  await page.goto("/imports");
  await page.getByLabel("工时 CSV 文件").setInputFiles({
    name: "work.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await page.getByRole("button", { name: "预览并校验" }).click();
  await expect(page.getByText("校验通过，可以确认导入。")).toBeVisible();
  await page.getByRole("button", { name: "确认原子导入" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已原子导入" })).toHaveText(
    "已原子导入 1 条工时记录。",
  );
});

test("CSV import keeps confirmation disabled when server validation reports a row error", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const csv = "startAt,endAt,content\ninvalid,2026-09-02T02:00:00.000Z,错误行";
  await page.route("**/api/imports/work-sessions/preview", (route) =>
    route.fulfill({
      json: {
        importId: "00000000-0000-4000-8000-000000000052",
        hash: "b".repeat(64),
        rowCount: 1,
        validCount: 0,
        errors: [{ row: 2, field: "startAt", message: "Invalid ISO datetime" }],
      },
    }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "林知夏，今天好" }),
  ).toBeVisible();
  await page.goto("/imports");
  await page.getByLabel("工时 CSV 文件").setInputFiles({
    name: "invalid.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await page.getByRole("button", { name: "预览并校验" }).click();
  await expect(page.getByText("Invalid ISO datetime")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "确认原子导入" }),
  ).toBeDisabled();
});

test("mobile navigation exposes the five primary destinations", async ({
  page,
}, testInfo) => {
  test.skip(
    !testInfo.project.name.startsWith("mobile"),
    "mobile-only assertion",
  );
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  const navigation = page.getByRole("navigation", { name: "移动端主导航" });
  for (const label of ["今日", "记录", "项目", "分析", "薪资管理"]) {
    await expect(navigation.getByText(label, { exact: true })).toBeVisible();
  }
  // Rotating from tablet to phone must not mistake the sliding selection
  // highlight for a wider, natively scrollable set of destinations.
  await page.setViewportSize({ width: 813, height: 889 });
  const links = navigation.getByRole("link");
  await links.last().tap();
  await expect(links.last()).toHaveAttribute("aria-current", "page");
  await expect(navigation).toHaveAttribute("data-lens", "");
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(navigation).not.toHaveAttribute("data-overflow", "");
  const start = (await links.last().boundingBox())!;
  const end = (await links.nth(1).boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  try {
    for (let step = 0; step <= 10; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: step === 0 ? "touchStart" : "touchMove",
        touchPoints: [{ x: start.x + start.width / 2 + (end.x - start.x) * step / 10, y: start.y + start.height / 2 }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(links.nth(1)).toHaveAttribute("aria-current", "page");
    await links.first().tap();
    await expect(links.first()).toHaveAttribute("aria-current", "page");
    await page.goBack();
    await expect(links.nth(1)).toHaveAttribute("aria-current", "page");
  } finally {
    await cdp.detach();
  }
});

test("mobile sidebar stays usable after a desktop collapse preference", async ({
  page,
}, testInfo) => {
  test.skip(
    !testInfo.project.name.startsWith("mobile"),
    "mobile-only assertion",
  );
  await page.addInitScript(() => {
    localStorage.setItem("workbench-sidebar-collapsed", "true");
    localStorage.setItem("workbench-sidebar-width", "420");
  });
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByRole("button", { name: "打开导航" }).click();
  const sidebar = page.getByRole("complementary", { name: "主导航" });
  await expect(sidebar).toBeVisible();
  await expect(sidebar.getByText("数据分析", { exact: true })).toBeVisible();
  const box = await sidebar.boundingBox();
  expect(box?.width).toBeLessThanOrEqual(420);
  expect(box?.width).toBeLessThanOrEqual(390);
  await sidebar.getByRole("button", { name: "关闭导航" }).click();
  await expect(page.locator("#workspace-sidebar")).toHaveClass(/-translate-x-full/);
  await expect(page.locator("#workspace-sidebar")).toHaveAttribute("inert", "");
  await expect(sidebar).toHaveCount(0);
});

test("manual work recording persists primary and auxiliary project-node associations", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const project = {
    id: "00000000-0000-4000-8000-000000000004",
    key: "WIP",
    name: "工作台正式版",
    description: null,
    color: "#5b5ce2",
    status: "active",
    version: 3,
    updatedAt: "2026-09-02T01:00:00.000Z",
  };
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [project] } }),
  );
  await page.route("**/api/work-sessions/project-node-recommendations?**", (route) =>
    route.fulfill({
      json: {
        items: [{
          id: "00000000-0000-4000-8000-000000000007",
          projectId: project.id,
          projectKey: project.key,
          projectName: project.name,
          projectColor: project.color,
          title: "实现项目画布",
          description: "关联项目节点的补录",
          type: "task",
          status: "in_progress",
          progress: "65",
          progressMode: "manual",
          score: 122,
          reasons: ["内容高度匹配", "正在推进"],
        }],
      },
    }),
  );
  await page.route("**/api/work-sessions", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({
      content: "关联项目节点的补录",
      primaryProjectNodeId: "00000000-0000-4000-8000-000000000007",
      projectNodeIds: [
        "00000000-0000-4000-8000-000000000007",
        "00000000-0000-4000-8000-000000000006",
      ],
      projectProgressUpdates: [{ projectNodeId: "00000000-0000-4000-8000-000000000007", progress: 85 }],
      source: "manual",
    });
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await expect(
    page.getByRole("button", { name: "移动端快速记录工作" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "手工录入" }).click();
  await wizardStep(page, 1, "work");
  await page.getByLabel("工作内容").fill("关联项目节点的补录");
  await wizardStep(page, 3);
  await page.getByRole("option", { name: /实现项目画布/ }).click();
  await wizardStep(page, 3, "work");
  await page
    .getByLabel("关联项目（可选）", { exact: true })
    .selectOption(project.id);
  await wizardStep(page, 3, "work");
  await page
    .getByLabel("主项目节点", { exact: true })
    .selectOption("00000000-0000-4000-8000-000000000007");
  await page.getByLabel("关联 工作台正式版", { exact: true }).check();
  await page.getByLabel("更新 实现项目画布 的进度").check();
  await page.getByLabel("实现项目画布完成度", { exact: true }).fill("85");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
  await wizardStep(page, 4);
  await expect(
    page.getByRole("button", { name: "保存真实工时草稿" }),
  ).toBeEnabled();
  await wizardStep(page, 4);
  await page.getByRole("button", { name: "保存真实工时草稿" }).click();
});

test("work progress review submission keeps failures actionable and mobile-safe", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const sessionId = "00000000-0000-4000-8000-000000000071";
  let submitted = false;
  let attempts = 0;
  const workItem = () => ({
    id: sessionId,
    startAt: "2026-09-06T01:00:00.000Z",
    endAt: "2026-09-06T02:00:00.000Z",
    timezone: "Asia/Shanghai",
    netSeconds: 3600,
    content: "这是一个用于验证移动端不会因为非常非常长的工作进度标题与项目节点名称而横向溢出的提交审核记录",
    result: "完成响应式修复",
    blockers: "",
    nextStep: "等待审核",
    parallelWork: false,
    primaryProjectNodeId: null,
    projectLinks: [{
      projectId: "00000000-0000-4000-8000-000000000004",
      projectNodeId: "00000000-0000-4000-8000-000000000072",
      projectNodeTitle: "一个同样很长很长的项目功能节点名称用于验证标签换行与容器宽度约束",
      isPrimary: true,
      allocationBasisPoints: 10000,
    }],
    source: "manual",
    recordKind: "fact",
    submissionStatus: submitted ? "submitted" : "draft",
    approvalStatus: submitted ? "pending_review" : "not_requested",
    version: submitted ? 2 : 1,
    visibility: "management_only",
    breaks: [],
  });
  await page.route("**/api/work-sessions?**", (route) =>
    route.fulfill({ json: { items: [workItem()], nextCursor: null } }),
  );
  await page.route(`**/api/work-sessions/${sessionId}/submit`, async (route) => {
    attempts += 1;
    expect(route.request().postDataJSON()).toEqual({ expectedVersion: 1 });
    if (attempts === 1) {
      await route.fulfill({
        status: 422,
        json: { error: "evidence_required", message: "提交审核前需要一项审核人可见的证据。" },
      });
      return;
    }
    submitted = true;
    await route.fulfill({ json: { session: workItem() } });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await openWorkCards(page);
  await page.getByRole("button", { name: "提交审核", exact: true }).click();
  await expect(page.getByText("这条工作进度尚未提交成功")).toBeVisible();
  await expect(page.getByText(/审核人可见的证据/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await openWorkCards(page);
  await page.getByRole("button", { name: "提交审核", exact: true }).click();
  await expect(page.locator(".work-record-entry > .fx-disclosure-head").getByText("待审核", { exact: true })).toBeVisible();
  await expect(page.getByText(/工作进度已提交审核/)).toBeVisible();
});

test("one manual submission persists multiple completed work segments atomically", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const evidenceReferences: Array<{
    pathname: string;
    body: { kind: string; textContent: string; visibility: string };
  }> = [];
  let batchPayload: {
    entries: Array<{
      recordKind: string;
      input: { content: string; result: string; startAt: string; endAt: string };
    }>;
  } | null = null;
  await page.route("**/api/evidence/capabilities", (route) =>
    route.fulfill({
      json: {
        fileUploads: { available: false, maxBytes: 104_857_600 },
        references: { url: true, text: true },
      },
    }),
  );
  await page.route("**/api/work-entries/batch", async (route) => {
    batchPayload = route.request().postDataJSON() as typeof batchPayload;
    await route.fulfill({
      status: 201,
      json: {
        sessions: batchPayload!.entries.map((entry, index) => ({
          id: `batch-session-${index + 1}`,
          ...entry.input,
          recordKind: entry.recordKind,
          timezone: "Asia/Shanghai",
          netSeconds: 3_600,
          source: "manual",
          submissionStatus: "draft",
          approvalStatus: "not_requested",
          visibility: entry.recordKind === "plan" ? "private" : "management_only",
          version: 1,
          breaks: [],
          projectLinks: [],
        })),
      },
    });
  });
  await page.route("**/api/work-sessions/*/attachments/reference", async (route) => {
    evidenceReferences.push({
      pathname: new URL(route.request().url()).pathname,
      body: route.request().postDataJSON() as {
        kind: string;
        textContent: string;
        visibility: string;
      },
    });
    await route.fulfill({
      status: 201,
      json: { attachment: { id: `batch-evidence-${evidenceReferences.length}` } },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await page.getByRole("button", { name: "手工录入" }).click();
  await wizardStep(page, 0, "work");
  await page.getByLabel("开始时间").fill("2026-09-03T08:00");
  await wizardStep(page, 0, "work");
  await page.getByLabel("结束时间").fill("2026-09-03T12:00");
  await wizardStep(page, 1, "work");
  await page.getByLabel("工作内容").fill("上午交付工作");
  await wizardStep(page, 1, "work");
  await page.getByLabel("工作结果").fill("上午部分已完成");
  await wizardStep(page, 2, "work");
  await page.getByLabel("本段文字证据").fill("上午交付清单与验收记录");
  await page.getByRole("button", { name: "添加一段" }).click();
  await page.getByLabel("开始", { exact: true }).fill("2026-09-03T13:00");
  await page.getByLabel("结束", { exact: true }).fill("2026-09-03T14:00");
  await wizardStep(page, 2, "work");
  await page.getByLabel("本段工作内容").fill("下午联调工作");
  await wizardStep(page, 2, "work");
  await page.getByLabel("本段结果（可选）").fill("联调通过");
  await wizardStep(page, 2, "work");
  await page.getByLabel("本段文字证据").nth(1).fill("下午联调日志与通过结论");
  await wizardStep(page, 4);
  await page.getByRole("button", { name: "保存真实工时草稿" }).click();

  await expect.poll(() => batchPayload?.entries.length ?? 0).toBe(2);
  expect(batchPayload!.entries).toMatchObject([
    {
      recordKind: "fact",
      input: { content: "上午交付工作", result: "上午部分已完成" },
    },
    {
      recordKind: "fact",
      input: { content: "下午联调工作", result: "联调通过" },
    },
  ]);
  await expect.poll(() => evidenceReferences.length).toBe(2);
  expect(evidenceReferences).toEqual([
    {
      pathname: "/api/work-sessions/batch-session-1/attachments/reference",
      body: {
        kind: "text",
        textContent: "上午交付清单与验收记录",
        visibility: "management_only",
      },
    },
    {
      pathname: "/api/work-sessions/batch-session-2/attachments/reference",
      body: {
        kind: "text",
        textContent: "下午联调日志与通过结论",
        visibility: "management_only",
      },
    },
  ]);
});

test("evidence uploads arbitrary file formats one by one and completes every selected file", async (
  { page },
  testInfo,
) => {
  await mockAuthenticatedWorkspace(page);
  const sessionId = "00000000-0000-4000-8000-000000000091";
  const startedAt = new Date();
  startedAt.setHours(9, 0, 0, 0);
  const completedAttachmentIds: string[] = [];
  const uploadIntents: Array<Record<string, unknown>> = [];
  const session = {
    id: sessionId,
    startAt: startedAt.toISOString(),
    endAt: new Date(startedAt.getTime() + 60 * 60_000).toISOString(),
    timezone: "Asia/Shanghai",
    netSeconds: 3600,
    content: "多格式证据验收",
    result: "",
    blockers: "",
    nextStep: "",
    parallelWork: false,
    primaryProjectNodeId: null,
    projectLinks: [],
    source: "manual",
    recordKind: "fact",
    submissionStatus: "draft",
    approvalStatus: "not_requested",
    version: 1,
    visibility: "management_only",
    breaks: [],
  };
  await page.route("**/api/work-sessions?**", (route) =>
    route.fulfill({ json: { items: [session], nextCursor: null } }),
  );
  await page.route("**/api/evidence/capabilities", (route) =>
    route.fulfill({
      json: {
        fileUploads: {
          available: true,
          maxBytes: 100 * 1024 * 1024,
          acceptsArbitraryFormats: true,
        },
        references: { url: true, text: true },
      },
    }),
  );
  await page.route(`**/api/work-sessions/${sessionId}/attachments`, (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route(
    `**/api/work-sessions/${sessionId}/attachments/upload-intent`,
    async (route) => {
      const input = route.request().postDataJSON() as Record<string, unknown>;
      uploadIntents.push(input);
      const id = `00000000-0000-4000-8000-${String(uploadIntents.length).padStart(12, "0")}`;
      await route.fulfill({
        status: 201,
        json: {
          attachment: { id },
          uploadUrl: `https://object-storage.example.test/evidence/${id}`,
          requiredHeaders: {
            "content-type": "application/octet-stream",
            "x-amz-checksum-sha256": "dGVzdC1jaGVja3N1bQ==",
            "x-amz-meta-sha256": "a".repeat(64),
            "x-amz-meta-declared-mime":
              uploadIntents.at(-1)?.mimeType as string,
          },
        },
      });
    },
  );
  await page.route("https://object-storage.example.test/**", async (route) => {
    expect(route.request().method()).toBe("PUT");
    expect(route.request().headers()["content-type"]).toBe(
      "application/octet-stream",
    );
    expect(route.request().headers()["x-amz-checksum-sha256"]).toBeTruthy();
    expect(route.request().headers()["x-amz-meta-sha256"]).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(route.request().headers()["x-amz-meta-declared-mime"]).toBeTruthy();
    await route.fulfill({
      status: 200,
      headers: { "access-control-allow-origin": "*" },
    });
  });
  await page.route("**/api/attachments/*/complete", async (route) => {
    completedAttachmentIds.push(route.request().url().split("/").at(-2)!);
    await route.fulfill({ json: { attachment: { id: completedAttachmentIds.at(-1), status: "available" } } });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await openWorkCards(page);
  await page.getByRole("button", { name: "证据", exact: true }).click();
  const evidencePicker = page.getByLabel("选择工作证据文件");
  await expect(evidencePicker).toHaveAttribute("accept", "*/*");
  await evidencePicker.setInputFiles([
    {
      name: "现场采集.tracebundle",
      mimeType: "",
      buffer: Buffer.from("opaque trace evidence"),
    },
    {
      name: "专项记录.acmeproof",
      mimeType: "application/x-acme-work-proof",
      buffer: Buffer.from("custom work evidence"),
    },
    {
      name: "验收报告.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.7 test evidence"),
    },
    {
      name: "现场说明.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("plain text evidence"),
    },
    {
      name: "完整材料.zip",
      mimeType: "application/zip",
      buffer: Buffer.from("PK test archive evidence"),
    },
  ]);
  await expect(page.getByText("现场采集.tracebundle", { exact: true })).toBeVisible();
  await expect(page.getByText("专项记录.acmeproof", { exact: true })).toBeVisible();
  await expect(page.getByText("验收报告.pdf", { exact: true })).toBeVisible();
  await expect(page.getByText("现场说明.txt", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("完整材料.zip", { exact: true })).toBeVisible();
  await expect(page.getByTitle("待上传 PDF：验收报告.pdf")).toBeVisible();
  await expect(page.getByText("plain text evidence", { exact: true })).toBeVisible();
  await expect(
    page.getByText(/浏览器不适合直接展示此格式/).first(),
  ).toBeVisible();
  const uploadQueueButton = page.getByRole("button", { name: /上传中|重试未完成项/ });
  if (testInfo.project.name.startsWith("mobile")) {
    // The bottom navigation is fixed.  A control scrolled into view must keep
    // a real tap clearance above it instead of merely being present in the
    // DOM underneath the navigation's pointer target.
    await uploadQueueButton.scrollIntoViewIfNeeded();
    const navigationClearance = await uploadQueueButton.evaluate((element) => {
      const navigation = document.querySelector('[aria-label="移动端主导航"]');
      if (!navigation) return null;
      return (
        navigation.getBoundingClientRect().top -
        element.getBoundingClientRect().bottom
      );
    });
    expect(navigationClearance).not.toBeNull();
    expect(navigationClearance!).toBeGreaterThanOrEqual(8);
  }
  await expect.poll(() => completedAttachmentIds.length).toBe(5);
  expect(uploadIntents).toHaveLength(5);
  expect(uploadIntents[0]).toMatchObject({
    originalName: "现场采集.tracebundle",
    mimeType: "application/octet-stream",
  });
  expect(uploadIntents[1]).toMatchObject({
    originalName: "专项记录.acmeproof",
    mimeType: "application/x-acme-work-proof",
  });
  expect(uploadIntents.slice(2).map((item) => [item.originalName, item.mimeType])).toEqual([
    ["验收报告.pdf", "application/pdf"],
    ["现场说明.txt", "text/plain"],
    ["完整材料.zip", "application/zip"],
  ]);
  await expect(
    page.getByText(/现场采集\.tracebundle.*已完成/),
  ).toBeVisible();
  await expect(
    page.getByText(/专项记录\.acmeproof.*已完成/),
  ).toBeVisible();
});

test("the uploader can inspect rich file details and use direct preview or download links", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  const sessionId = "00000000-0000-4000-8000-000000000089";
  const attachmentId = "00000000-0000-4000-8000-000000000090";
  const startedAt = new Date();
  startedAt.setHours(8, 0, 0, 0);
  let evidenceUpdate: Record<string, unknown> | null = null;
  await page.route("**/api/work-sessions?**", (route) => route.fulfill({ json: {
    items: [{
      id: sessionId,
      startAt: startedAt.toISOString(),
      endAt: new Date(startedAt.getTime() + 3_600_000).toISOString(),
      timezone: "Asia/Shanghai",
      netSeconds: 3_600,
      content: "附件详情验收",
      result: "",
      blockers: "",
      nextStep: "",
      parallelWork: false,
      primaryProjectNodeId: null,
      projectLinks: [],
      source: "manual",
      recordKind: "fact",
      submissionStatus: "draft",
      approvalStatus: "not_requested",
      version: 1,
      visibility: "management_only",
      breaks: [],
    }],
    nextCursor: null,
  } }));
  await page.route("**/api/evidence/capabilities", (route) => route.fulfill({ json: {
    fileUploads: { available: true, maxBytes: 100 * 1024 * 1024, acceptsArbitraryFormats: true },
    references: { url: true, text: true },
  } }));
  await page.route(`**/api/work-sessions/${sessionId}/attachments`, (route) => route.fulfill({ json: {
    items: [{
      id: attachmentId,
      kind: "file",
      status: "available",
      originalName: "现场说明.txt",
      externalUrl: null,
      mimeType: "text/plain",
      sizeBytes: 1_024,
      visibility: "management_only",
      note: "由提交人核对",
      sha256: "b".repeat(64),
      version: 3,
      uploadedAt: startedAt.toISOString(),
      createdAt: startedAt.toISOString(),
      updatedAt: new Date(startedAt.getTime() + 60_000).toISOString(),
    }],
  } }));
  await page.route(`**/api/attachments/${attachmentId}`, async (route) => {
    expect(route.request().method()).toBe("PATCH");
    evidenceUpdate = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      json: {
        attachment: {
          id: attachmentId,
          version: 4,
          visibility: "project_visible",
          note: "由提交人与项目成员共同核对",
        },
      },
    });
  });

  await page.route(`**/api/attachments/${attachmentId}/content`, (route) => route.fulfill({ json: { text: "现场验收内容：<script>window.bad = true</script>", truncated: false } }));
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await openWorkCards(page);
  await page.getByRole("button", { name: "证据", exact: true }).click();
  await expect(page.getByText("现场说明.txt", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "预览" })).toHaveAttribute("href", `/api/attachments/${attachmentId}/open?mode=preview`);
  await expect(page.getByRole("link", { name: "下载" })).toHaveAttribute("href", `/api/attachments/${attachmentId}/open?mode=download`);
  await expect(page.locator(".evidence-text-content")).toHaveText("现场验收内容：<script>window.bad = true</script>");
  expect(await page.evaluate(() => "bad" in window)).toBe(false);
  await page.getByText("查看内容详情", { exact: true }).click();
  await expect(page.getByText("由提交人核对", { exact: true })).toBeVisible();
  await expect(page.getByText("b".repeat(64), { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByLabel("编辑证据备注").fill("由提交人与项目成员共同核对");
  await page.getByLabel("编辑证据可见范围").selectOption("project_visible");
  await page.getByRole("button", { name: "保存证据修改" }).click();
  await expect.poll(() => evidenceUpdate).toEqual({
    expectedVersion: 3,
    visibility: "project_visible",
    note: "由提交人与项目成员共同核对",
  });
});

test("evidence keeps text references usable when private object storage is not configured", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const sessionId = "00000000-0000-4000-8000-000000000092";
  const startedAt = new Date();
  startedAt.setHours(10, 0, 0, 0);
  const session = {
    id: sessionId,
    startAt: startedAt.toISOString(),
    endAt: new Date(startedAt.getTime() + 30 * 60_000).toISOString(),
    timezone: "Asia/Shanghai",
    netSeconds: 1800,
    content: "无对象存储时的文字证据",
    result: "",
    blockers: "",
    nextStep: "",
    parallelWork: false,
    primaryProjectNodeId: null,
    projectLinks: [],
    source: "manual",
    recordKind: "fact",
    submissionStatus: "draft",
    approvalStatus: "not_requested",
    version: 1,
    visibility: "management_only",
    breaks: [],
  };
  let textReferenceSaved = false;
  await page.route("**/api/work-sessions?**", (route) =>
    route.fulfill({ json: { items: [session], nextCursor: null } }),
  );
  await page.route("**/api/evidence/capabilities", (route) =>
    route.fulfill({
      json: {
        fileUploads: {
          available: false,
          maxBytes: 100 * 1024 * 1024,
          acceptsArbitraryFormats: true,
        },
        references: { url: true, text: true },
      },
    }),
  );
  await page.route(`**/api/work-sessions/${sessionId}/attachments`, (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route(
    `**/api/work-sessions/${sessionId}/attachments/reference`,
    async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({
        kind: "text",
        textContent: "会议纪要：已向客户演示并记录反馈。",
      });
      textReferenceSaved = true;
      await route.fulfill({ status: 201, json: { attachment: { id: "text-proof" } } });
    },
  );

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await openWorkCards(page);
  await page.getByRole("button", { name: "证据", exact: true }).click();
  await expect(
    page.getByText(/文件对象存储尚未配置.*暂时可添加链接或文字证据/),
  ).toBeVisible();
  await expect(page.getByLabel("选择工作证据文件")).toHaveCount(0);
  await page
    .getByPlaceholder("粘贴简短文字证据、会议纪要、命令输出或说明…")
    .fill("会议纪要：已向客户演示并记录反馈。");
  await page.getByRole("button", { name: "保存文字" }).click();
  await expect.poll(() => textReferenceSaved).toBe(true);
});

test("future plan uses the isolated cloud-plan endpoint", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  const plannedStart = new Date(Date.now() + 24 * 60 * 60_000);
  const plannedEnd = new Date(plannedStart.getTime() + 90 * 60_000);
  await page.route("**/api/work-plans", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({
      content: "明天的跨端计划",
      source: "manual",
      visibility: "private",
    });
    await route.fulfill({ json: { session: { id: "plan-created" } } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await page.getByRole("button", { name: "手工录入" }).click();
  await wizardStep(page, 1, "work");
  await page.getByLabel("工作内容").fill("明天的跨端计划");
  await wizardStep(page, 0, "work");
  await page
    .getByLabel("开始时间")
    .fill(plannedStart.toISOString().slice(0, 16));
  await wizardStep(page, 0, "work");
  await page
    .getByLabel("结束时间")
    .fill(plannedEnd.toISOString().slice(0, 16));
  await wizardStep(page, 4);
  await page.getByRole("button", { name: "保存云端计划" }).click();
});

test("a completed cloud plan becomes fact only through the explicit realization action", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const endedAt = new Date(Date.now() - 30 * 60_000);
  const startedAt = new Date(endedAt.getTime() - 60 * 60_000);
  const plan = {
    id: "00000000-0000-4000-8000-000000000089",
    startAt: startedAt.toISOString(),
    endAt: endedAt.toISOString(),
    timezone: "Asia/Shanghai",
    netSeconds: 3600,
    content: "已经结束的云端计划",
    result: "",
    blockers: "",
    nextStep: "",
    source: "manual",
    recordKind: "plan",
    parallelWork: false,
    primaryProjectNodeId: null,
    submissionStatus: "draft",
    approvalStatus: "not_requested",
    visibility: "private",
    version: 2,
    breaks: [],
    projectLinks: [],
  };
  await page.route("**/api/work-sessions?**", (route) =>
    route.fulfill({ json: { items: [plan], nextCursor: null } }),
  );
  await page.route(`**/api/work-plans/${plan.id}/realize`, async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ expectedVersion: 2 });
    await route.fulfill({ json: { session: { ...plan, recordKind: "fact" } } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await expect(page.getByText("1 个计划")).toBeVisible();
  await openWorkCards(page);
  await page.getByRole("button", { name: "转为真实草稿" }).click();
});

test("timer transitions disable competing actions until the server has responded", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  const timerId = "00000000-0000-4000-8000-000000000077";
  let status = "running";
  const timer = () => ({ id: timerId, status, metadata: { content: "防止重复计时事件" }, accumulatedSeconds: 60, startedAt: new Date(Date.now() - 60000).toISOString(), stateChangedAt: new Date().toISOString(), version: 1 });
  await page.route("**/api/timer", (route) => route.fulfill({ json: { timer: timer() } }));
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let requests = 0;
  await page.route(`**/api/timer/${timerId}/events`, async (route) => {
    requests += 1;
    expect(route.request().postDataJSON().eventType).toBe("pause");
    await pending;
    status = "paused";
    await route.fulfill({ json: { timer: timer() } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  try {
    await page.getByRole("button", { name: "暂停", exact: true }).click();
    await expect.poll(() => requests).toBe(1);
    for (const name of ["暂停", "休息", "结束并生成工时"]) {
      await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
    }
  } finally { release(); }
  await expect(page.getByRole("button", { name: "继续", exact: true })).toBeEnabled();
  expect(requests).toBe(1);
});

test("timer start persists primary and auxiliary project-node associations", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const project = {
    id: "00000000-0000-4000-8000-000000000004",
    key: "WIP",
    name: "工作台正式版",
    description: null,
    color: "#5b5ce2",
    status: "active",
    version: 3,
    updatedAt: "2026-09-02T01:00:00.000Z",
  };
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [project] } }),
  );
  await page.route("**/api/timer/start", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({
      content: "关联项目节点的计时",
      primaryProjectNodeId: "00000000-0000-4000-8000-000000000007",
      projectNodeIds: [
        "00000000-0000-4000-8000-000000000007",
        "00000000-0000-4000-8000-000000000006",
      ],
      visibility: "management_only",
    });
    await route.fulfill({
      status: 201,
      json: {
        timer: {
          id: "00000000-0000-4000-8000-000000000077",
          status: "running",
          metadata: { content: "关联项目节点的计时" },
        },
      },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await page.getByLabel("准备做什么").fill("关联项目节点的计时");
  await page.getByText("关联项目节点（可选）", { exact: true }).click();
  await page.getByLabel("计时关联项目（可选）").selectOption(project.id);
  await page
    .getByLabel("计时主项目节点")
    .selectOption("00000000-0000-4000-8000-000000000007");
  await page.getByLabel("计时关联 工作台正式版").check();
  await expect(page.getByText("已关联 2 / 32", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "开始计时" }).click();
});

test("calendar offers day week month views and versioned draft rescheduling", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const sessionStart = new Date();
  sessionStart.setHours(9, 0, 0, 0);
  const sessionEnd = new Date(sessionStart.getTime() + 60 * 60_000);
  const session = {
    id: "00000000-0000-4000-8000-000000000031",
    startAt: sessionStart.toISOString(),
    endAt: sessionEnd.toISOString(),
    netSeconds: 3_600,
    content: "日历改期验证",
    result: "",
    source: "manual",
    submissionStatus: "draft",
    approvalStatus: "not_requested",
    version: 2,
    visibility: "management_only",
  };
  await page.route("**/api/work-sessions?**", (route) =>
    route.fulfill({ json: { items: [session], nextCursor: null } }),
  );
  await page.route(
    "**/api/work-sessions/00000000-0000-4000-8000-000000000031/schedule",
    async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({
        expectedVersion: 2,
      });
      await route.fulfill({ json: { session } });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/calendar");
  await expect(
    page.getByLabel("工作日历视图").getByText("日历改期验证", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "月", exact: true }).click();
  await page.getByRole("button", { name: "前一天" }).click();
});

test("calendar period navigation changes the active date anchor", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/calendar");
  await page.getByRole("button", { name: "月", exact: true }).click();
  const period = page.locator(".calendar-period-bar h2");
  const before = await period.textContent();
  await page.getByRole("button", { name: "上一周期" }).click();
  await expect(period).not.toHaveText(before ?? "");
  await page.getByRole("button", { name: "今天" }).click();
  await expect(period).toHaveText(before ?? "");
});

test("calendar keeps project milestones opt-in and loads their permitted date range", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const dueAt = new Date();
  dueAt.setHours(16, 0, 0, 0);
  let requestedMilestones = false;
  await page.route("**/api/projects/calendar-milestones?**", (route) => {
    const requestUrl = new URL(route.request().url());
    const startAt = requestUrl.searchParams.get("startAt");
    const endAt = requestUrl.searchParams.get("endAt");
    expect(startAt).not.toBeNull();
    expect(endAt).not.toBeNull();
    expect(new Date(endAt ?? 0).getTime()).toBeGreaterThan(
      new Date(startAt ?? 0).getTime(),
    );
    requestedMilestones = true;
    return route.fulfill({
      json: {
        items: [
          {
            nodeId: "00000000-0000-4000-8000-000000000082",
            projectId: "00000000-0000-4000-8000-000000000004",
            projectKey: "WIP",
            projectName: "工作台正式版",
            projectColor: "#5b5ce2",
            title: "发布验收",
            dueAt: dueAt.toISOString(),
            status: "in_progress",
            progress: "75.00",
          },
        ],
      },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/calendar");
  await expect(page.getByText("发布验收", { exact: true })).toHaveCount(0);
  await expect(page.locator(".calendar-workbench")).toBeVisible();
  const filters = page.getByRole("button", { name: "日期与筛选" });
  if (await filters.isVisible()) await filters.click();
  await page.getByRole("button", { name: "显示项目里程碑" }).click();
  await expect.poll(() => requestedMilestones).toBe(true);
  await expect(page.getByText("发布验收", { exact: true })).toBeVisible();
});

test("analytics uses accessible, server-backed responsive chart containers", async ({
  page,
}, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  const analyticsUrls: string[] = [];
  const factUrls: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/analytics/summary?")) analyticsUrls.push(request.url());
    if (request.url().includes("/api/analytics/records?")) factUrls.push(request.url());
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/analytics");
  await expect(
    page.getByRole("img", { name: "每日净工时趋势图" }),
  ).toBeVisible();
  await expect(page.locator(".fact-explorer")).toHaveCount(0);
  expect(factUrls).toEqual([]);
  await expect(
    page.getByRole("button", { name: "下载每日净工时趋势图图片" }),
  ).toBeVisible();
  const chartTool = page.getByRole("button", { name: "下载每日净工时趋势图图片" });
  // Measure both axes after motion, removing sub-pixel subtraction noise.
  await expect.poll(() => chartTool.evaluate((element) => {
    const { width, height } = element.getBoundingClientRect();
    return Math.round(Math.min(width, height) * 100) / 100;
  })).toBeGreaterThanOrEqual(testInfo.project.name.startsWith("mobile") ? 44 : 36);
  if (testInfo.project.name.startsWith("mobile")) {
    const chartSpacing = await page
      .getByRole("img", { name: "每日净工时趋势图" })
      .evaluate((canvas) => {
        const frame = canvas.closest(".analytics-chart-frame");
        const tools = frame?.querySelector(".analytics-chart-tools");
        if (!frame || !tools) return null;
        const canvasBox = canvas.getBoundingClientRect();
        const toolBox = tools.getBoundingClientRect();
        return {
          canvasTop: canvasBox.top,
          toolsBottom: toolBox.bottom,
          frameWidth: frame.getBoundingClientRect().width,
          canvasWidth: canvasBox.width,
        };
      });
    expect(chartSpacing).not.toBeNull();
    expect(chartSpacing!.toolsBottom).toBeLessThanOrEqual(
      chartSpacing!.canvasTop,
    );
    expect(chartSpacing!.canvasWidth).toBeLessThanOrEqual(
      chartSpacing!.frameWidth + 1,
    );
  }
  await expect(
    page.getByRole("button", { name: "全屏查看每日净工时趋势图" }),
  ).toBeVisible();
  await expect(page.getByRole("img", { name: "项目投入分布图" })).toBeVisible();
  await expect(page.getByRole("img", { name: "事实与未来工时预测带" })).toBeVisible();
  await page.getByLabel("预测范围").selectOption("14");
  await expect(page.getByRole("heading", { name: "事实与未来 14 天预测" })).toBeVisible();
  await expect.poll(() => analyticsUrls.some((url) =>
    new URL(url).searchParams.get("forecastDays") === "14",
  )).toBe(true);
  await expect(page.getByRole("img", { name: "项目工作类型与审核流向桑基图" })).toBeVisible();
  await expect(page.getByRole("img", { name: "项目与工作类型旭日图" })).toBeVisible();
  await expect(page.getByRole("img", { name: "项目工时与加权进度图" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "阻塞节点" })).toBeVisible();
  if (testInfo.project.name.startsWith("mobile")) {
    await page.getByRole("button", { name: /^筛选/ }).click();
  }
  await page.getByLabel("筛选项目").selectOption("00000000-0000-4000-8000-000000000004");
  await page.getByLabel("筛选审核状态").selectOption("approved");
  await expect.poll(() => analyticsUrls.some((url) => {
    const params = new URL(url).searchParams;
    return params.get("projectIds") === "00000000-0000-4000-8000-000000000004"
      && params.get("approvalStates") === "approved";
  })).toBe(true);
  const requestCountBeforeClear = analyticsUrls.length;
  await page.getByRole("button", { name: "清除筛选 · 2" }).click();
  await expect.poll(() => analyticsUrls.slice(requestCountBeforeClear).some((url) => {
    const params = new URL(url).searchParams;
    return !params.has("projectIds") && !params.has("approvalStates");
  })).toBe(true);
  await expect(page.getByRole("button", { name: "工作台正式版", exact: true })).toBeVisible();
});

test("authorized analytics users can create, cancel, retry, and download background exports", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page, { canExport: true });
  const exportId = "00000000-0000-4000-8000-000000000091";
  let status: "queued" | "failed" | "cancelled" | "completed" = "queued";
  let hasJob = false;
  let createPayload: Record<string, unknown> | null = null;
  let cancelRequests = 0;
  let retryRequests = 0;
  let downloadAuthorizations = 0;
  const job = () => ({
    id: exportId,
    exportType: "work_sessions",
    format: "xlsx",
    status,
    progress: status === "completed" ? 100 : 0,
    attempt: status === "failed" ? 3 : 0,
    maxAttempts: 3,
    fileName: status === "completed" ? "work-sessions.xlsx" : null,
    contentType:
      status === "completed"
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : null,
    byteSize: status === "completed" ? 4_096 : null,
    rowCount: status === "completed" ? 2 : null,
    sha256: status === "completed" ? "a".repeat(64) : null,
    errorCode: status === "failed" ? "export_upload_failed" : null,
    createdAt: "2026-09-04T06:00:00.000Z",
    startedAt: null,
    completedAt: status === "completed" ? "2026-09-04T06:01:00.000Z" : null,
    expiresAt: status === "completed" ? "2099-09-05T06:01:00.000Z" : null,
    downloadReady: status === "completed",
  });
  await page.route("**/api/exports**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (pathname === "/api/exports/capabilities") {
      await route.fulfill({
        json: {
          available: true,
          formats: ["csv", "json", "xlsx", "pdf"],
          retentionHours: 24,
        },
      });
      return;
    }
    if (pathname === `/api/exports/${exportId}/download`) {
      downloadAuthorizations += 1;
      await route.fulfill({
        json: {
          url: "/test-export-download",
          expiresInSeconds: 300,
          fileName: "work-sessions.xlsx",
          sha256: "a".repeat(64),
        },
      });
      return;
    }
    if (pathname === `/api/exports/${exportId}/retry`) {
      retryRequests += 1;
      status = "queued";
      await route.fulfill({ json: job() });
      return;
    }
    if (pathname === `/api/exports/${exportId}` && method === "DELETE") {
      cancelRequests += 1;
      status = "cancelled";
      await route.fulfill({ json: job() });
      return;
    }
    if (pathname === "/api/exports" && method === "POST") {
      createPayload = route.request().postDataJSON() as Record<string, unknown>;
      hasJob = true;
      status = "queued";
      await route.fulfill({ status: 202, json: job() });
      return;
    }
    if (pathname === "/api/exports" && method === "GET") {
      await route.fulfill({ json: { items: hasJob ? [job()] : [] } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: "unexpected_export_route" } });
  });
  await page.route("**/test-export-download", (route) =>
    route.fulfill({
      body: "xlsx-test-body",
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      headers: { "content-disposition": 'attachment; filename="work-sessions.xlsx"' },
    }),
  );

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/analytics");
  await expect(page.getByRole("heading", { name: "后台导出" })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "创建导出" }).click();
  await expect.poll(() => createPayload).not.toBeNull();
  expect(createPayload).toMatchObject({ exportType: "work_sessions", format: "xlsx" });
  await expect(page.getByText("等待处理", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect.poll(() => cancelRequests).toBe(1);
  await expect(page.getByText("已取消", { exact: true })).toBeVisible();

  status = "failed";
  await page.reload();
  await expect(page.getByText("文件上传失败，可以重试。")).toBeVisible();
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect.poll(() => retryRequests).toBe(1);

  status = "completed";
  await page.reload();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载", exact: true }).click();
  await expect.poll(() => downloadAuthorizations).toBe(1);
  expect((await download).suggestedFilename()).toBe("work-sessions.xlsx");
});

test("CSV export remains usable when private object storage is unavailable", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page, { canExport: true });
  await page.route("**/api/exports/capabilities", (route) =>
    route.fulfill({
      json: {
        available: false,
        formats: ["csv", "json", "xlsx", "pdf"],
        retentionHours: 24,
        unavailableReason:
          "私有对象存储尚未完整配置（缺少 S3_ACCESS_KEY_ID、S3_SECRET_ACCESS_KEY）。",
      },
    }),
  );
  await page.route("**/api/exports", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/**", (route) => {
    if (
      new URL(route.request().url()).pathname !==
      "/api/exports/work-sessions.csv"
    ) {
      return route.fallback();
    }
    return route.fulfill({
      body: "id,startAt,endAt\n1,2026-09-01,2026-09-01\n",
      contentType: "text/csv; charset=utf-8",
      headers: {
        "content-disposition": 'attachment; filename="work-sessions.csv"',
      },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/analytics");
  await expect(page.getByLabel("导出格式")).toHaveValue("csv");
  await expect(page.getByText(/CSV 与 JSON 已切换为服务器直接生成下载/)).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "直接导出" }).click();
  const completedDownload = await download;
  expect(completedDownload.suggestedFilename()).toMatch(/^工作记录-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/);
  const stream = await completedDownload.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks).toString("utf8")).toContain("id,startAt,endAt");
});

test("AI page does not expose team analysis without an organization-scoped grant", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/ai/reports", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/ai");
  await expect(page.getByRole("combobox")).toHaveValue("self");
  await expect(page.getByRole("option", { name: "团队范围" })).toHaveCount(
    0,
  );
});

test("AI provider configuration is visible only to the unique Owner", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page, { isOwner: false });
  await page.route("**/api/ai/reports", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("member@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/ai");
  await expect(
    page.getByRole("button", { name: "组织 AI 配置" }),
  ).toHaveCount(0);
});

test("Owner can verify the saved AI provider and review a redacted health record", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  let checkRequest: Record<string, unknown> | null = null;
  let checkRows: Array<Record<string, unknown>> = [];
  await page.route("**/api/ai/reports", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/ai/settings", (route) =>
    route.fulfill({
      json: {
        source: "organization",
        enabled: true,
        baseUrl: "https://provider.example/v1",
        model: "safe-model",
        hasApiKey: true,
        encryptionReady: true,
        usable: true,
        dailyRequestLimit: 20,
        monthlyRequestLimit: 300,
        maxOutputTokens: 1_200,
        usage: { daily: 1, monthly: 4, timezone: "Asia/Shanghai" },
      },
    }),
  );
  await page.route("**/api/ai/settings/checks", (route) =>
    route.fulfill({ json: { items: checkRows } }),
  );
  await page.route("**/api/ai/settings/check", async (route) => {
    checkRequest = route.request().postDataJSON() as Record<string, unknown>;
    checkRows = [
      {
        id: "00000000-0000-4000-8000-000000000088",
        source: "organization",
        endpointHost: "provider.example",
        model: "safe-model",
        status: "succeeded",
        latencyMs: 218,
        httpStatus: 200,
        errorSummary: null,
        providerRequestId: "request-redacted",
        checkedAt: "2026-09-04T02:00:00.000Z",
      },
    ];
    await route.fulfill({ json: { check: checkRows[0] } });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/ai");
  if(page.viewportSize()!.width<=760) {
    await page.getByRole("button",{name:"对话记录",exact:true}).click();
    await page.getByRole("link",{name:"模型与审核设置",exact:true}).click();
  } else await page.getByRole("button", { name: "组织 AI 配置" }).click();
  await wizardStep(page, 3, "ai");
  await page.getByLabel("当前 Owner 密码").fill("Current-owner-password-123!");
  await page.getByRole("button", { name: "测试已保存配置" }).click();

  await expect.poll(() => checkRequest).not.toBeNull();
  expect(checkRequest).toEqual({ password: "Current-owner-password-123!" });
  await expect(page.getByText("连接成功", { exact: true })).toBeVisible();
  await expect(page.getByText(/provider\.example · safe-model/)).toBeVisible();
  await expect(page.getByText(/218 ms/)).toBeVisible();
});

test("AI report requests keep a stable five-minute range for cost-safe deduplication", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page, { canAnalyzeTeam: true });
  const requests: Array<{ taskType: string; scope: string; from: string; to: string }> = [];
  await page.route("**/api/ai/reports", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { items: [] } });
      return;
    }
    expect(route.request().method()).toBe("POST");
    requests.push(
      route.request().postDataJSON() as {
        taskType: string;
        scope: string;
        from: string;
        to: string;
      },
    );
    await route.fulfill({
      status: 202,
      json: { job: { id: `job-${requests.length}`, status: "queued" } },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/ai/compose");
  const generate = page.getByRole("button", {
    name: "生成所选洞察",
    exact: true,
  });
  await generate.click();
  await expect.poll(() => requests.length).toBe(1);
  await page.goto("/ai/compose");
  await generate.click();
  await expect.poll(() => requests.length).toBe(2);
  await page.goto("/ai/compose");

  expect(requests[1]).toEqual(requests[0]);
  const request = requests[0]!;
  const from = new Date(request.from);
  const to = new Date(request.to);
  expect(request.scope).toBe("self");
  expect(request.taskType).toBe("weekly_summary");
  expect(to.getUTCSeconds()).toBe(0);
  expect(to.getUTCMilliseconds()).toBe(0);
  expect(to.getUTCMinutes() % 5).toBe(0);
  expect(to.getTime() - from.getTime()).toBe(7 * 86_400_000);

  await expect(page.getByRole("button", { name: /运营执行简报/ })).toBeVisible();
  await page.getByRole("button", { name: /老板决策简报/ }).click();
  await generate.click();
  await expect.poll(() => requests.length).toBe(3);
  expect(requests[2]).toMatchObject({ taskType: "executive_brief", scope: "team" });
  expect(new Date(requests[2]!.to).getTime() - new Date(requests[2]!.from).getTime()).toBe(31 * 86_400_000);
});

test("AI salary explanation is explicitly self-scoped and uses a bounded payroll range", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  let request: {
    taskType: string;
    scope: string;
    from: string;
    to: string;
  } | null = null;
  await page.route("**/api/ai/reports", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { items: [] } });
      return;
    }
    request = route.request().postDataJSON() as typeof request;
    await route.fulfill({
      status: 202,
      json: { job: { id: "salary-job", status: "queued" } },
    });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/ai/compose");
  await page.getByRole("button", { name: "解释我的薪资", exact: true }).click();
  await page.getByRole("button", { name: "生成所选洞察", exact: true }).click();

  await expect.poll(() => request).not.toBeNull();
  expect(request).toMatchObject({
    taskType: "salary_explanation",
    scope: "self",
  });
  expect(requestedDuration(request)).toBe(93 * 86_400_000);
});

test("AI salary explanation is hidden when the account cannot view its own payroll", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page, { canViewPayroll: false });
  await page.route("**/api/ai/reports", (route) =>
    route.fulfill({ json: { items: [] } }),
  );

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("member@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/ai/compose");

  await expect(
    page.getByRole("button", { name: "解释我的薪资", exact: true }),
  ).toHaveCount(0);
});

test("AI salary report exposes its authorized payroll provenance without exposing raw identifiers", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const jobId = "00000000-0000-4000-8000-000000000091";
  const reportId = "00000000-0000-4000-8000-000000000092";
  const reportRecord = {
    job: {
      id: jobId,
      taskType: "salary_explanation",
      status: "completed",
      errorSummary: null,
      queuedAt: "2026-09-04T01:00:00.000Z",
      scope: { scope: "self", from: "2026-06-03T00:00:00.000Z", to: "2026-09-04T00:00:00.000Z" },
    },
    report: {
      id: reportId,
      title: "2026 年 9 月本人薪资解释",
      summary: "本期最终金额为 CNY 1280.000000，当前仍为预估状态。",
      structuredOutput: {
        highlights: ["基础计薪分项为 CNY 1200.000000。"],
        risks: ["仍有 3600 秒待审核工时。"],
        suggestions: ["先核对待审工时，再确认最终工资。"],
      },
      sourceCount: 2,
      generatedAt: "2026-09-04T01:01:00.000Z",
    },
  };
  await page.route("**/api/ai/reports", (route) =>
    route.fulfill({ json: { items: [reportRecord] } }),
  );
  await page.route(`**/api/ai/reports/${reportId}`, (route) =>
    route.fulfill({
      json: {
        ...reportRecord,
        sources: [
          {
            id: "00000000-0000-4000-8000-000000000093",
            entityType: "payroll_item",
            entityId: "00000000-0000-4000-8000-000000000094",
            entityVersion: null,
            label: "工资事实 · 2026 年 9 月",
          },
          {
            id: "00000000-0000-4000-8000-000000000095",
            entityType: "pay_period",
            entityId: "00000000-0000-4000-8000-000000000096",
            entityVersion: null,
            label: "薪资周期 · 2026 年 9 月",
          },
        ],
      },
    }),
  );

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/ai/reports");

  await expect(page.getByRole("heading", { name: "2026 年 9 月本人薪资解释" })).toBeVisible();
  await expect(page.getByText("工资事实 · 2026 年 9 月", { exact: true })).toBeVisible();
  await expect(page.getByText("薪资周期 · 2026 年 9 月", { exact: true })).toBeVisible();
  await expect(page.getByText("工资事实", { exact: true })).toBeVisible();
  await expect(page.getByText("待确认项", { exact: true })).toBeVisible();
  await expect(page.getByText("核对建议", { exact: true })).toBeVisible();
  await expect(page.getByText("00000000-0000-4000-8000-000000000094")).toHaveCount(0);
});

test("AI conversation keeps the composer visible and its height stable as history grows", async ({ page }, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  let populated = false;
  await page.route("**/api/ai/reports**", (route) => route.fulfill({ json: { items: populated ? Array.from({ length: 16 }, (_, i) => ({
    job: { id: `layout-${i}`, taskType: "assistant_chat", status: "failed", errorSummary: "连接超时，请检查 Base URL、网络或提高请求超时。", queuedAt: new Date().toISOString(), scope: { conversationId: "chat_check_history", scope:"self", question: `第 ${i + 1} 个工作问题：${"需要保留完整工作说明及后续处理事项。".repeat(12)}` } }, report: null,
  })) : [] } }));
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/ai?conversation=chat_check_history");
  const geometry = () => page.locator(".ai-chat-viewport").evaluate((element) => {
    const composer = element.querySelector("form")!.getBoundingClientRect();
    const transcript = element.querySelector(".ai-chat-transcript")!;
    return { height: element.clientHeight, bottom: composer.bottom, viewport: window.innerHeight, scrollHeight: transcript.scrollHeight, visibleHeight: transcript.clientHeight, pageWidth: document.documentElement.scrollWidth, viewportWidth: window.innerWidth };
  });
  await expect(page.getByRole("heading", { name: "今天想先做什么？" })).toBeVisible();
  await expect.poll(async () => (await geometry()).bottom).toBeLessThanOrEqual(page.viewportSize()!.height);
  await page.locator(".fx-page-content").evaluate(async (element) => { await Promise.all(element.getAnimations({ subtree: true }).filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => undefined))); });
  const empty = await geometry();
  await page.screenshot({ path: testInfo.outputPath("ai-chat-empty.png"), fullPage: true });
  await page.getByLabel("向 AI 提问", { exact: true }).fill("继续校对本周工作");
  expect((await geometry()).height).toBe(empty.height);
  populated = true;
  if (page.viewportSize()!.width <= 760) {
    await page.getByRole("button", {name:"对话记录",exact:true}).click();
    await page.getByRole("dialog").getByRole("link",{name:"报告历史",exact:true}).click();
  } else await page.getByRole("navigation", { name: "AI 工作区导航" }).getByRole("link", { name: "报告历史", exact: true }).click();
  await page.getByRole("navigation", { name: "AI 工作区导航" }).getByRole("link", { name: "对话", exact: true }).click();
  await page.evaluate(() => { window.dispatchEvent(new Event("offline")); window.dispatchEvent(new Event("online")); });
  await expect(page.getByRole("button", { name: "重试", exact: true })).toHaveCount(16);
  await expect.poll(async () => (await geometry()).bottom).toBeLessThanOrEqual(page.viewportSize()!.height);
  const full = await geometry();
  expect(Math.abs(full.height - empty.height)).toBeLessThanOrEqual(2);
  expect(full.scrollHeight).toBeGreaterThan(full.visibleHeight);
  expect(full.pageWidth).toBeLessThanOrEqual(full.viewportWidth);
  await expect(page.getByLabel("向 AI 提问", { exact: true })).toHaveValue("继续校对本周工作");
  await page.screenshot({ path: testInfo.outputPath("ai-chat-history.png"), fullPage: true });
});

test("AI workspace sends a persistent fact-scoped conversation turn", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let request: Record<string, unknown> | null = null;
  await page.route("**/api/ai/reports", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { items: [] } });
      return;
    }
    request = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 202,
      json: { job: { id: "chat-job", status: "queued" } },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/ai");
  await page.getByLabel("向 AI 提问").fill("当前有哪些项目受阻？");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => request).not.toBeNull();
  expect(request).toMatchObject({
    taskType: "assistant_chat",
    scope: "self",
    question: "当前有哪些项目受阻？",
    conversationId: expect.stringMatching(/^chat_[a-z0-9-]+$/),
  });
  expect(requestedDuration(request)).toBe(31 * 86_400_000);
});

test("AI background jobs can be cancelled and deliberately retried without changing core facts", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  let status: "queued" | "cancelled" = "queued";
  let cancelRequests = 0;
  let retryRequests = 0;
  const jobId = "00000000-0000-4000-8000-000000000099";
  await page.route("**/api/ai/reports", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            job: {
              id: jobId,
              taskType: "weekly_summary",
              status,
              errorSummary: null,
              queuedAt: "2026-09-04T01:00:00.000Z",
              scope: { scope: "self" },
            },
            report: null,
          },
        ],
      },
    }),
  );
  await page.route(`**/api/ai/jobs/${jobId}/cancel`, async (route) => {
    cancelRequests += 1;
    status = "cancelled";
    await route.fulfill({ json: { job: { id: jobId, status } } });
  });
  await page.route(`**/api/ai/jobs/${jobId}/retry`, async (route) => {
    retryRequests += 1;
    status = "queued";
    await route.fulfill({ status: 202, json: { job: { id: jobId, status } } });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/ai/reports");
  await page.getByRole("button", { name: "取消任务" }).click();
  await expect.poll(() => cancelRequests).toBe(1);
  await expect(page.getByRole("heading", { name: "任务已取消" })).toBeVisible();
  await page.getByRole("button", { name: "重新生成", exact: true }).click();
  await expect.poll(() => retryRequests).toBe(1);
  await expect(page.getByRole("heading", { name: "正在整理事实" })).toBeVisible();
});

test("critical workspace widths do not introduce horizontal document overflow", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/analytics");
    await expect(page.getByRole("heading", { name: "数据分析" })).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);
  }
});

test("many long work updates never force the mobile workspace into desktop width", async ({
  page,
}, testInfo) => {
  test.skip(
    !testInfo.project.name.startsWith("mobile"),
    "mobile-only dynamic-content containment coverage",
  );
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const nodeId = "00000000-0000-4000-8000-000000000006";
  const longContent = `移动端进度-${"LONG_UNBROKEN_TOKEN_".repeat(24)}`;
  const workItems = Array.from({ length: 14 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 200).padStart(12, "0")}`,
    startAt: `2026-09-03T${String(8 + (index % 8)).padStart(2, "0")}:00:00.000Z`,
    endAt: `2026-09-03T${String(9 + (index % 8)).padStart(2, "0")}:00:00.000Z`,
    activityAt: `2026-09-03T${String(9 + (index % 8)).padStart(2, "0")}:00:00.000Z`,
    timezone: "Asia/Shanghai",
    netSeconds: 3_600,
    content: `${longContent}-${index}`,
    result: "已完成",
    blockers: "",
    nextStep: "",
    parallelWork: false,
    primaryProjectNodeId: nodeId,
    projectLinks: [],
    source: "manual",
    recordKind: "fact",
    submissionStatus: "draft",
    approvalStatus: "not_requested",
    visibility: "management_only",
    version: 1,
    breaks: [],
    displayName: "林知夏",
    hasFullTiming: true,
    isPrimary: true,
  }));
  await page.route("**/api/work-sessions?**", (route) =>
    route.fulfill({ json: { items: workItems, nextCursor: null } }),
  );
  await page.route(
    `**/api/projects/${projectId}/nodes/${nodeId}/work-sessions`,
    (route) => route.fulfill({ json: { items: workItems } }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);

  for (const route of ["/work", `/projects/${projectId}`]) {
    await page.goto(route);
    if (route.startsWith("/projects/")) {
      await page
        .locator(".react-flow")
        .getByText("工作台正式版", { exact: true })
        .click();
      await expect(page.getByText("关联工作记录", { exact: true })).toBeVisible();
    }
    const dimensions = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      mainWidth: document.querySelector(".app-main")?.getBoundingClientRect().width ?? 0,
    }));
    expect(dimensions.documentWidth).toBeLessThanOrEqual(dimensions.viewportWidth + 1);
    expect(dimensions.mainWidth).toBeLessThanOrEqual(dimensions.viewportWidth + 1);
  }
});

test("project tree renders a pannable canvas with a list fallback", async ({
  page,
}, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/projects/00000000-0000-4000-8000-000000000004");
  await expect(page.getByText("实现项目画布")).toBeVisible();
  await expect(page.locator(".react-flow")).toBeVisible();
  await page.getByRole("button", { name: "画布信息", exact: true }).click();
  await expect(page.getByText("完成 0 · 受阻 0", { exact: true })).toBeVisible();
  await expect(
    page.locator('.react-flow__node[aria-label*="个直接子节点"]').first(),
  ).toBeVisible();
  const nodeTitleFontSize = await page
    .locator(".project-flow-node-title")
    .first()
    .evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
  expect(nodeTitleFontSize).toBeGreaterThanOrEqual(13);

  const draggedNode = page.locator(".react-flow__node").first();
  const stationaryNode = page.locator(".react-flow__node").nth(1);
  const dragHandle = draggedNode.locator(".project-flow-node-title");
  await draggedNode.scrollIntoViewIfNeeded();
  const [draggedBefore, stationaryBefore, handleBox, viewportTransform] =
    await Promise.all([
      draggedNode.boundingBox(),
      stationaryNode.boundingBox(),
      dragHandle.boundingBox(),
      page.locator(".react-flow__viewport").getAttribute("style"),
    ]);
  expect(draggedBefore).not.toBeNull();
  expect(stationaryBefore).not.toBeNull();
  expect(handleBox).not.toBeNull();
  const startX = handleBox!.x + handleBox!.width / 2;
  const startY = handleBox!.y + handleBox!.height / 2;
  const deltaX = testInfo.project.name.startsWith("mobile") ? -72 : 72;
  if (testInfo.project.name.startsWith("mobile")) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: startX, y: startY }],
    });
    for (let step = 1; step <= 8; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          {
            x: startX + (deltaX * step) / 8,
            y: startY + (36 * step) / 8,
          },
        ],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await cdp.detach();
  } else {
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + deltaX, startY + 36, { steps: 8 });
    await page.mouse.up();
  }
  await expect
    .poll(async () =>
      Math.abs(((await draggedNode.boundingBox())?.x ?? 0) - draggedBefore!.x),
    )
    .toBeGreaterThan(45);
  const stationaryAfter = await stationaryNode.boundingBox();
  expect(Math.abs(stationaryAfter!.x - stationaryBefore!.x)).toBeLessThan(2);
  expect(Math.abs(stationaryAfter!.y - stationaryBefore!.y)).toBeLessThan(2);
  await expect(page.locator(".react-flow__viewport")).toHaveAttribute(
    "style",
    viewportTransform ?? "",
  );

  await page.getByRole("button", { name: "列表", exact: true }).click();
  await expect(page.getByText(/任务 · .*v1/)).toBeVisible();
});

test("project canvas card actions create children and relations without reopening the full editor", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const rootNodeId = "00000000-0000-4000-8000-000000000006";
  const childNodeId = "00000000-0000-4000-8000-000000000007";
  let nodeCreated = false;
  let relationCreated = false;
  await page.route(`**/api/projects/${projectId}/nodes`, async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({
      branchId: "00000000-0000-4000-8000-000000000005",
      parentId: rootNodeId,
      type: "task",
      title: "直接从连接点新增",
    });
    nodeCreated = true;
    await route.fulfill({
      status: 201,
      json: {
        node: {
          id: "00000000-0000-4000-8000-000000000019",
          branchId: "00000000-0000-4000-8000-000000000005",
          parentId: rootNodeId,
          type: "task",
          title: "直接从连接点新增",
          status: "not_started",
          progress: "0",
          progressMode: "manual",
          weight: "1",
          version: 1,
          sortOrder: 2,
          startAt: null,
          dueAt: null,
        },
      },
    });
  });
  await page.route(`**/api/projects/${projectId}/edges/batch`, async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({
      sourceNodeId: rootNodeId,
      targetNodeIds: [childNodeId],
      type: "depends_on",
    });
    relationCreated = true;
    await route.fulfill({
      status: 201,
      json: { edge: { id: "00000000-0000-4000-8000-000000000018" } },
    });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto(`/projects/${projectId}`);

  await page
    .getByRole("button", { name: "在 工作台正式版 下新建子节点" })
    .click();
  const createDialog = page.getByRole("dialog");
  await expect(createDialog.getByText("在“工作台正式版”下新增")).toBeVisible();
  await expect(createDialog.getByLabel("进度计算")).not.toBeVisible();
  await createDialog.getByLabel("节点标题").fill("直接从连接点新增");
  await createDialog.getByRole("button", { name: "创建版本化节点" }).click();
  await expect.poll(() => nodeCreated).toBe(true);

  // The shared fixture deliberately returns a static tree snapshot. Reload to
  // model the next server-confirmed canvas state before exercising the second
  // independent quick action.
  await page.reload();

  await page
    .getByRole("button", { name: "从 工作台正式版 建立节点关联" })
    .click();
  const relationDialog = page.getByRole("dialog");
  await expect(relationDialog.getByText("快捷关联", { exact: true })).toBeVisible();
  await relationDialog.getByLabel("关联目标 实现项目画布").check();
  await relationDialog.getByRole("button", { name: "创建 1 条关联" }).click();
  await expect.poll(() => relationCreated).toBe(true);
});

test("command palette only navigates through authorized workspace destinations", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "林知夏，今天好" }),
  ).toBeVisible();
  await page.keyboard.press("Control+K");
  await expect(page.getByRole("dialog", { name: "全局导航" })).toBeVisible();
  await page.getByLabel("搜索工作台").fill("日历");
  await page.getByRole("option", { name: "日历 工作空间" }).click();
  await expect(page.getByRole("heading", { name: "工作日历" })).toBeVisible();
});

test("global search returns only server-authorized business entities", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.keyboard.press("Control+K");
  await page.getByLabel("搜索工作台").fill("实现");
  const result = page.getByRole("option", {
    name: /实现项目画布 节点 · 工作台正式版/,
  });
  await expect(result).toBeVisible();
  await result.click();
  await expect(
    page.getByRole("complementary", { name: "实现项目画布 节点详情" }),
  ).toBeVisible();
});

test("project color chips keep readable text for light server colors", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/projects/catalog", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: "00000000-0000-4000-8000-000000000061",
            key: "LT",
            name: "浅色项目",
            description: "对比度验证",
            color: "#ffffff",
            status: "active",
            version: 1,
            updatedAt: "2026-09-02T01:00:00.000Z",
            isMember: true,
            canAccess: true,
          },
        ],
      },
    }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/projects");
  const colorChip = page.getByText("LT", { exact: true });
  await expect(colorChip).toBeVisible();
  await expect
    .poll(() =>
      colorChip.evaluate((element) => getComputedStyle(element).color),
    )
    .toBe("rgb(23, 32, 54)");
});

test("an employee can discover and actively join an organization project", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page, { isOwner: false, canManageProjects: false });
  const projectId = "00000000-0000-4000-8000-000000000073";
  let joined = false;
  await page.route("**/api/projects/catalog", (route) =>
    route.fulfill({
      json: {
        items: [{
          id: projectId,
          key: "JOIN",
          name: "员工自主加入项目",
          description: "加入后即可关联项目节点与工作记录",
          color: "#3468f5",
          status: "active",
          version: 1,
          updatedAt: "2026-09-06T01:00:00.000Z",
          isMember: joined,
          memberRole: joined ? "member" : null,
          canAccess: joined,
        }],
      },
    }),
  );
  await page.route(`**/api/projects/${projectId}/members/self`, async (route) => {
    expect(route.request().method()).toBe("POST");
    joined = true;
    await route.fulfill({ json: { member: { projectId, role: "member" } } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/projects");
  await page.getByRole("button", { name: "加入项目 员工自主加入项目" }).click();
  await expect.poll(() => joined).toBe(true);
  await expect(page.getByText("已加入", { exact: true })).toBeVisible();
  await expect(page.getByRole("link").filter({ hasText: "员工自主加入项目" })).toBeVisible();
});

test("employee self-claim is available without project management permissions", async ({ page }) => {
  await mockAuthenticatedWorkspace(page, { isOwner: false, canManageProjects: false });
  const projectId = "00000000-0000-4000-8000-000000000004";
  const nodeId = "00000000-0000-4000-8000-000000000007";
  let claimed = false;
  await page.route(`**/api/projects/${projectId}/nodes/${nodeId}/assignees/self`, async (route) => {
    expect(route.request().postDataJSON()).toEqual({ expectedVersion: 1 });
    claimed = true;
    await route.fulfill({ json: { node: { id: nodeId, version: 2 } } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("employee@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto(`/projects/${projectId}`);
  await page.getByText("实现项目画布", { exact: true }).first().click();
  const inspector = page.getByRole("complementary", { name: "实现项目画布 节点详情" });
  await expect(inspector.getByRole("button", { name: "保存负责人分配" })).toHaveCount(0);
  await inspector.getByRole("button", { name: "认领此节点" }).click();
  await expect.poll(() => claimed).toBe(true);
});

test("image evidence retries verification and submits work with mobile progress controls", async ({ page }, testInfo) => {
  await mockAuthenticatedWorkspace(page, { isOwner: false, canManageProjects: false });
  const projectId = "00000000-0000-4000-8000-000000000004";
  const parentId = "00000000-0000-4000-8000-000000000006";
  const nodeId = "00000000-0000-4000-8000-000000000007";
  const sessionId = "00000000-0000-4000-8000-000000000801";
  const attachmentId = "00000000-0000-4000-8000-000000000802";
  let record: Record<string, unknown> | null = null;
  let created = 0;
  let intents = 0;
  let puts = 0;
  let verifies = 0;
  let submitted = false;
  await page.route("**/api/work-sessions/project-node-recommendations?**", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/projects", (route) => route.fulfill({ json: { items: [{ id: projectId, key: "WIP", name: "工作台正式版" }] } }));
  await page.route(`**/api/projects/${projectId}/tree`, (route) => route.fulfill({ json: { nodes: [
    { id: parentId, parentId: null, title: "自动汇总阶段", type: "phase", progress: "40", progressMode: "weighted_children", status: "in_progress" },
    { id: nodeId, parentId, title: "移动端验收任务", type: "task", progress: "40", progressMode: "manual", status: "in_progress" },
  ] } }));
  await page.route("**/api/evidence/capabilities", (route) => route.fulfill({ json: { fileUploads: { available: true, maxBytes: 10485760, acceptsArbitraryFormats: true }, references: { text: true, url: true } } }));
  await page.route("**/api/work-sessions?**", (route) => route.fulfill({ json: { items: record ? [record] : [] } }));
  await page.route("**/api/work-sessions", async (route) => {
    created += 1;
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ primaryProjectNodeId: parentId, projectProgressUpdates: [{ projectNodeId: nodeId, progress: 75 }] });
    record = { ...body, id: sessionId, membershipId: "00000000-0000-4000-8000-000000000002", recordKind: "fact", submissionStatus: "draft", approvalStatus: "not_requested", netSeconds: 3600, version: 1, projectLinks: [] };
    await route.fulfill({ json: { session: record } });
  });
  await page.route(`**/api/work-sessions/${sessionId}/attachments/upload-intent`, async (route) => {
    intents += 1;
    expect(route.request().postDataJSON()).toMatchObject({ originalName: "手机验收.png", mimeType: "image/png", visibility: "management_only" });
    await route.fulfill({ json: { attachment: { id: attachmentId }, uploadUrl: "https://proof.example.test/photo", requiredHeaders: { "content-type": "application/octet-stream" } } });
  });
  await page.route("https://proof.example.test/photo", async (route) => { puts += 1; await route.fulfill({ status: 200 }); });
  await page.route(`**/api/attachments/${attachmentId}/complete`, async (route) => {
    verifies += 1;
    await route.fulfill(verifies <= 3 ? { status: 503, json: { message: "核验服务暂时繁忙" } } : { json: { attachment: { id: attachmentId, status: "available" } } });
  });
  await page.route(`**/api/work-sessions/${sessionId}/submit`, async (route) => {
    expect(verifies).toBe(4);
    expect(route.request().postDataJSON()).toEqual({ expectedVersion: 1 });
    submitted = true;
    record = { ...record, submissionStatus: "submitted", approvalStatus: "pending_review", version: 2 };
    await route.fulfill({ json: { session: record } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("employee@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await page.getByRole("button", { name: "手工录入" }).click();
  await wizardStep(page, 1, "work");
  await page.getByLabel("工作内容").fill("手机验收并上传图片");
  await wizardStep(page, 3, "work");
  await page.getByLabel("关联项目（可选）", { exact: true }).selectOption(projectId);
  await page.getByLabel("关联 自动汇总阶段", { exact: true }).check();
  await expect(page.getByLabel("更新 自动汇总阶段 的进度")).toHaveCount(0);
  await page.getByLabel("自动汇总阶段的子节点").selectOption(nodeId);
  const progressButton = page.getByRole("button", { name: "75%", exact: true });
  if (testInfo.project.name.startsWith("mobile")) await progressButton.tap();
  else await progressButton.click();
  await expect(page.getByLabel("移动端验收任务完成度", { exact: true })).toHaveValue("75");
  const slider = page.getByLabel("移动端验收任务完成度滑块");
  expect((await slider.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.locator('.work-direct-file input[type="file"]').setInputFiles({ name: "手机验收.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tOIAAAAASUVORK5CYII=", "base64") });
  await wizardStep(page, 4);
  await page.getByRole("button", { name: "保存真实工时草稿" }).click();
  await expect(page.getByRole("button", { name: "重试未完成证据", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "重试未完成证据", exact: true }).click();
  await expect(page.getByText("证据已全部保存并完成核验，可在对应工作记录中提交审核。", { exact: true })).toBeVisible();
  await openWorkCards(page);
  await page.getByRole("button", { name: "提交审核", exact: true }).click();
  await expect.poll(() => submitted).toBe(true);
  expect({ created, intents, puts, verifies }).toEqual({ created: 1, intents: 1, puts: 1, verifies: 4 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test("a custom accent is rendered exactly while its foreground remains readable", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByRole("button", { name: "外观设置" }).click();
  await page.getByLabel("强调色 HEX 值").fill("#ffffff");
  const contrast = await page.evaluate(() => {
    const accent = getComputedStyle(document.documentElement)
      .getPropertyValue("--accent")
      .trim();
    const foreground = getComputedStyle(document.documentElement)
      .getPropertyValue("--accent-foreground")
      .trim();
    return { accent, foreground };
  });
  expect(contrast.accent).toBe("#ffffff");
  expect(contrastRatio(contrast.accent, contrast.foreground)).toBeGreaterThanOrEqual(4.5);
});

test("light semantic status palettes keep text readable on their own surfaces", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();

  const pairs = await page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement);
    const token = (name: string) => styles.getPropertyValue(name).trim();
    return [
      [token("--text-subtle"), token("--surface")],
      [token("--positive"), token("--positive-soft")],
      [token("--success"), token("--success-soft")],
      [token("--warning"), token("--warning-soft")],
      [token("--danger"), token("--danger-soft")],
      [token("--info"), token("--info-soft")],
    ] as const;
  });

  for (const [text, surface] of pairs) {
    expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5);
  }
});

test("mobile dark theme keeps its primary navigation on a semantic dark surface", async ({
  page,
}, testInfo) => {
  test.skip(
    !testInfo.project.name.startsWith("mobile"),
    "mobile-only assertion",
  );
  await mockAuthenticatedWorkspace(page);
  await page.addInitScript(() =>
    localStorage.setItem("workbench-theme", "dark"),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();

  const mobileNavigation = page.getByRole("navigation", {
    name: "移动端主导航",
  });
  await expect(mobileNavigation).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
    .toBe("dark");
  const themeAndNavigation = await page.evaluate(() => {
    const navigation = document.querySelector('[aria-label="移动端主导航"]');
    return {
      theme: document.documentElement.dataset.theme,
      background: navigation ? getComputedStyle(navigation).backgroundColor : "",
    };
  });
  expect(themeAndNavigation.theme).toBe("dark");
  expect(themeAndNavigation.background).not.toContain("255");
});

test("mobile system theme applies the same dark navigation surface when the device is dark", async ({
  page,
}, testInfo) => {
  test.skip(
    !testInfo.project.name.startsWith("mobile"),
    "mobile-only assertion",
  );
  await page.emulateMedia({ colorScheme: "dark" });
  await mockAuthenticatedWorkspace(page);
  await page.addInitScript(() =>
    localStorage.setItem("workbench-theme", "system"),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();

  const mobileNavigation = page.getByRole("navigation", {
    name: "移动端主导航",
  });
  await expect(mobileNavigation).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
    .toBe("system");
  const background = await mobileNavigation.evaluate(
    (navigation) => getComputedStyle(navigation).backgroundColor,
  );
  expect(background).not.toContain("255");
});

test("header notification and appearance popovers do not overlap", async ({
  page,
}, testInfo) => {
  const clickOutsideUtilityPopover = async () => {
    if (testInfo.project.name.startsWith("mobile")) {
      const viewport = page.viewportSize();
      if (!viewport) throw new Error("测试视口不可用。");
      // On a narrow screen the picker can cover the heading itself. Tap the
      // visible lower canvas instead of forcing a click through the popover.
      await page.mouse.click(8, viewport.height - 120);
      return;
    }
    await page.getByRole("heading", { name: "工作脉搏" }).click();
  };
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "林知夏，今天好" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "外观设置" }).click();
  await expect(page.getByLabel("自定义强调色")).toBeVisible();
  await clickOutsideUtilityPopover();
  await expect(page.getByLabel("自定义强调色")).toHaveCount(0);
  await page.getByRole("button", { name: "外观设置" }).click();
  await page.getByLabel("强调色 HEX 值").fill("#c34359");
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement)
          .getPropertyValue("--accent")
          .trim(),
      ),
    )
    .toBe("#c34359");
  await page.getByRole("button", { name: "通知" }).click();
  await expect(page.getByLabel("自定义强调色")).toHaveCount(0);
  await expect(page.getByText("通知中心")).toBeVisible();
  await clickOutsideUtilityPopover();
  await expect(page.getByText("通知中心")).toHaveCount(0);
});

test("desktop sidebar resizes with pointer controls and keeps its collapse state", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name.startsWith("mobile"),
    "desktop-only interaction",
  );
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "林知夏，今天好" }),
  ).toBeVisible();

  const resizeHandle = page.getByRole("separator", {
    name: "调整侧边栏宽度",
  });
  await expect(resizeHandle).toHaveAttribute("aria-valuenow", "272");
  const bounds = await resizeHandle.boundingBox();
  expect(bounds).not.toBeNull();
  if (!bounds) throw new Error("侧边栏宽度拖拽手柄未渲染。");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + 64, bounds.y + bounds.height / 2);
  await page.mouse.up();
  await expect(resizeHandle).toHaveAttribute("aria-valuenow", "336");

  await page.getByRole("button", { name: "收起侧栏" }).click();
  await expect(resizeHandle).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("workbench-sidebar-collapsed")),
    )
    .toBe("true");
  await page.getByRole("button", { name: "展开侧栏" }).click();
  await expect(resizeHandle).toHaveAttribute("aria-valuenow", "336");
});

test("AI context panel closes from its backdrop and Escape", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name.startsWith("mobile"),
    "desktop-only interaction",
  );
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByRole("button", { name: "打开 AI 上下文" }).click();
  await expect(page.getByRole("dialog", { name: "AI 上下文面板" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "AI 上下文面板" })).toHaveCount(0);
  await page.getByRole("button", { name: "打开 AI 上下文" }).click();
  await page.getByRole("button", { name: "关闭 AI 上下文" }).first().click();
  await expect(page.getByRole("dialog", { name: "AI 上下文面板" })).toHaveCount(0);
});

test("page Copilot sends a real page-scoped AI conversation on desktop and mobile", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  let request: Record<string, unknown> | null = null;
  await page.route("**/api/ai/reports", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { items: [] } });
      return;
    }
    request = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 202,
      json: { job: { id: "page-copilot-job", status: "queued" } },
    });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/analytics");

  const open = page.getByRole("button", { name: "打开 AI 上下文" });
  await expect(open).toBeVisible();
  await open.click();
  await expect(
    page.getByRole("dialog", { name: "AI 上下文面板" }),
  ).toContainText("数据分析");
  await page
    .getByRole("textbox", { name: "向页面 AI 提问" })
    .fill("解释当前时间范围的关键变化");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  await expect.poll(() => request).not.toBeNull();
  expect(request).toMatchObject({
    taskType: "assistant_chat",
    scope: "self",
    conversationId: "page_analytics",
    pageContext: { area: "analytics" },
  });

  request = null;
  await page
    .getByRole("button", { name: "在 AI 工作洞察中继续" })
    .click();
  await expect(page).toHaveURL(/\/ai\?.*conversation=page_analytics/);
  await page.getByRole("textbox", { name: "向 AI 提问" }).fill("继续解释异常来源");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => request).not.toBeNull();
  expect(request).toMatchObject({
    taskType: "assistant_chat",
    conversationId: "page_analytics",
    pageContext: { area: "analytics" },
  });
});

test("organization keeps access role, org position, and professional identity as separate real layers", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const memberId = "00000000-0000-4000-8000-000000000002";
  const unitId = "00000000-0000-4000-8000-000000000071";
  const roleId = "00000000-0000-4000-8000-000000000072";
  const identityId = "00000000-0000-4000-8000-000000000073";
  await page.route("**/api/organization", (route) =>
    route.fulfill({
      json: {
        organization: {
          id: "00000000-0000-4000-8000-000000000003",
          name: "顺势而为",
          timezone: "Asia/Shanghai",
        },
        ownerMembershipId: memberId,
        units: [
          {
            id: unitId,
            parentId: null,
            name: "产品研发",
            description: "负责产品交付",
            leaderMembershipId: memberId,
            sortOrder: 0,
            version: 1,
          },
        ],
        roles: [
          {
            id: roleId,
            name: "Owner",
            kind: "owner",
            description: "唯一组织所有者",
            isSystem: true,
          },
        ],
        professionalIdentities: [
          {
            id: identityId,
            name: "产品设计",
            description: "面向体验与交付的专业身份",
            isCustom: false,
          },
        ],
        members: [
          {
            membership: {
              id: memberId,
              status: "active",
              positionTitle: "产品负责人",
              orgUnitId: unitId,
            },
            user: { displayName: "林知夏" },
            positionTitle: "产品负责人",
            unitName: "产品研发",
            isOwner: true,
            accessRoles: [
              {
                membershipId: memberId,
                roleId,
                roleName: "Owner",
                roleKind: "owner",
                scopeKind: "organization",
                scopeId: null,
                expiresAt: null,
              },
            ],
            professionalIdentities: [
              {
                membershipId: memberId,
                identityId,
                identityName: "产品设计",
                source: "organization",
                verifiedAt: "2026-09-02T01:00:00.000Z",
              },
            ],
          },
        ],
      },
    }),
  );
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/organization");
  await expect(page.getByRole("heading", { name: "组织与人员" })).toBeVisible();
  await expect(
    page.getByText("访问角色", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByText("组织岗位", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByText("专业身份", { exact: true }).first(),
  ).toBeVisible();
  await page.getByRole("tab", { name: /成员/ }).click();
  await expect(page.getByText("产品负责人", { exact: true })).toBeVisible();
  await expect(
    page
      .locator(".fx-member-board")
      .getByText("产品设计", { exact: true }),
  ).toBeVisible();
});

test("an owner can white-list both contacts and copy a manual one-time invitation", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const ownerMembershipId = "00000000-0000-4000-8000-000000000002";
  const roleId = "00000000-0000-4000-8000-000000000074";
  await page.route("**/api/organization", (route) =>
    route.fulfill({
      json: {
        organization: {
          id: "00000000-0000-4000-8000-000000000003",
          name: "顺势而为",
          timezone: "Asia/Shanghai",
        },
        ownerMembershipId,
        units: [],
        roles: [
          {
            id: roleId,
            name: "成员",
            kind: "member",
            description: "仅本人范围",
            isSystem: true,
          },
        ],
        professionalIdentities: [],
        members: [
          {
            membership: {
              id: ownerMembershipId,
              status: "active",
              positionTitle: "负责人",
              orgUnitId: null,
            },
            user: { displayName: "林知夏" },
            positionTitle: "负责人",
            unitName: null,
            isOwner: true,
            accessRoles: [],
            professionalIdentities: [],
          },
        ],
      },
    }),
  );
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/organization/invitations", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({
      displayName: "新成员",
      email: "member@example.test",
      phone: "+8613812345678",
      deliveryMode: "manual",
      orgUnitId: null,
      roleId,
    });
    await route.fulfill({
      status: 201,
      json: {
        membership: { id: "00000000-0000-4000-8000-000000000075" },
        delivery: {
          mode: "manual",
          credentialKinds: ["email", "phone"],
          expiresAt: "2026-09-10T01:00:00.000Z",
        },
        manualLink:
          "https://app.example.test/invite#token=manual-invitation-test-token",
      },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/organization");
  await page.getByRole("button", { name: "目录与邀请", exact: true }).click();
  await page.getByText("添加成员并生成加入链接").click();
  await expect(
    page.getByRole("option", { name: "通过邮件自动投递（尚未配置）" }),
  ).toBeDisabled();
  await expect(
    page.getByText("邮件和短信均未配置；默认手工链接可立即使用，不会尝试伪造投递。"),
  ).toBeVisible();
  await page.getByLabel("邀请成员姓名", { exact: true }).fill("新成员");
  await page.getByRole("button", { name: "加入白名单并生成链接" }).click();
  await expect(
    page.getByText("请至少填写一个邮箱或手机号。两个都填也可以。"),
  ).toBeVisible();
  await page.getByLabel("白名单邮箱（可选）").fill("member@example.test");
  await page.getByLabel("白名单手机号（可选）").fill("+8613812345678");
  await page.getByPlaceholder("岗位（可选）").fill("");
  await expect(page.getByLabel("初始访问角色")).toHaveValue(roleId);
  await expect(page.getByText("默认已选“成员”")).toBeVisible();
  await page.getByRole("button", { name: "加入白名单并生成链接" }).click();
  await expect(page.getByText("一次性邀请链接已生成")).toBeVisible();
  await expect(page.getByLabel("邀请一次性链接")).toHaveValue(
    "https://app.example.test/invite#token=manual-invitation-test-token",
  );
  await expect(page.getByText(/私密渠道单独发送给当事人/)).toBeVisible();
});

test("owner can see invitation activation state and withdraw a pending member", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const ownerId = "00000000-0000-4000-8000-000000000002";
  const invitedId = "00000000-0000-4000-8000-000000000075";
  let removed = false;
  await page.route("**/api/organization", (route) =>
    route.fulfill({
      json: {
        organization: {
          id: "00000000-0000-4000-8000-000000000003",
          name: "顺势而为",
          timezone: "Asia/Shanghai",
        },
        ownerMembershipId: ownerId,
        ownershipTransfer: null,
        units: [],
        roles: [],
        professionalIdentities: [],
        members: [
          {
            membership: {
              id: ownerId,
              status: "active",
              positionTitle: "负责人",
              orgUnitId: null,
              joinedAt: "2026-09-01T01:00:00.000Z",
              leftAt: null,
            },
            user: { displayName: "林知夏" },
            positionTitle: "负责人",
            unitName: null,
            isOwner: true,
            activity: {
              onlineNow: true,
              activeSessionCount: 2,
              lastSeenAt: "2026-09-04T05:00:00.000Z",
            },
            accessRoles: [],
            professionalIdentities: [],
          },
          ...(!removed
            ? [
                {
                  membership: {
                    id: invitedId,
                    status: "invited",
                    positionTitle: null,
                    orgUnitId: null,
                    joinedAt: null,
                    leftAt: null,
                  },
                  user: { displayName: "待加入成员" },
                  positionTitle: null,
                  unitName: null,
                  isOwner: false,
                  activity: {
                    onlineNow: false,
                    activeSessionCount: 0,
                    lastSeenAt: null,
                  },
                  accessRoles: [],
                  professionalIdentities: [],
                },
              ]
            : []),
        ],
      },
    }),
  );
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route(
    `**/api/organization/invitations/${invitedId}`,
    async (route) => {
      expect(route.request().method()).toBe("DELETE");
      removed = true;
      await route.fulfill({ status: 204, body: "" });
    },
  );

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto("/organization");
  await page.getByRole("tab", { name: /成员/ }).click();
  await expect(page.getByText("当前在线 · 2 个活跃端")).toBeVisible();
  await page
    .locator(".fx-member-card")
    .filter({ hasText: "待加入成员" })
    .click();
  await page.getByRole("tablist", { name: "人员详情分区" }).getByRole("tab", { name: "账户管理" }).click();
  await expect(
    page
      .getByLabel("待加入成员 的成员详情")
      .getByText("尚未接受邀请", { exact: true }),
  ).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page
    .getByRole("button", {
      name: "撤销 待加入成员 的邀请并释放白名单联系方式",
    })
    .click();
  await expect(
    page.locator(".fx-member-card").filter({ hasText: "待加入成员" }),
  ).toHaveCount(0);
});

test("white-list invitation never submits a required role select with no assignable role", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const ownerMembershipId = "00000000-0000-4000-8000-000000000002";
  await page.route("**/api/organization", (route) =>
    route.fulfill({
      json: {
        organization: {
          id: "00000000-0000-4000-8000-000000000003",
          name: "顺势而为",
          timezone: "Asia/Shanghai",
        },
        ownerMembershipId,
        ownershipTransfer: null,
        units: [],
        roles: [
          {
            id: "00000000-0000-4000-8000-000000000072",
            name: "Owner",
            kind: "owner",
            description: "唯一组织所有者",
            isSystem: true,
          },
        ],
        professionalIdentities: [],
        members: [
          {
            membership: {
              id: ownerMembershipId,
              status: "active",
              positionTitle: "组织负责人",
              orgUnitId: null,
            },
            user: { displayName: "林知夏" },
            positionTitle: "组织负责人",
            unitName: null,
            isOwner: true,
            accessRoles: [],
            professionalIdentities: [],
          },
        ],
      },
    }),
  );
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [] } }),
  );

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/organization");
  await page.getByRole("button", { name: "目录与邀请", exact: true }).click();
  await page.getByText("添加成员并生成加入链接").click();

  await expect(page.getByLabel("初始访问角色")).toBeDisabled();
  await expect(
    page.getByText("正在恢复可邀请角色目录；在目录可用前不会提交缺少访问角色的邀请。"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "加入白名单并生成链接" }),
  ).toBeDisabled();
});

test("an employee submits a professional identity request from personal security without gaining management access", async ({
  page,
}) => {
  let authenticated = false;
  const membershipId = "00000000-0000-4000-8000-000000000073";
  const requestedIdentityId = "00000000-0000-4000-8000-000000000074";
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/auth/login", async (route) => {
    authenticated = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/me", (route) =>
    authenticated
      ? route.fulfill({
          json: {
            user: {
              id: "00000000-0000-4000-8000-000000000075",
              membershipId,
              organizationId: "00000000-0000-4000-8000-000000000003",
              displayName: "周清言",
            },
            permissions: [
              {
                permission: "work.view_own",
                scopeKind: "self",
                scopeId: membershipId,
              },
            ],
          },
        })
      : route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
  await page.route("**/api/organization/my-identities", (route) =>
    route.fulfill({
      json: {
        identities: [
          {
            identityId: "00000000-0000-4000-8000-000000000076",
            identityName: "前端开发",
            description: "负责界面实现",
            source: "self_declared",
            verifiedAt: "2026-09-02T01:00:00.000Z",
          },
        ],
        availableIdentities: [
          {
            id: requestedIdentityId,
            name: "Agent 开发",
            description: "负责智能体能力",
          },
        ],
        requests: [],
      },
    }),
  );
  await page.route(
    "**/api/organization/my-identities/requests",
    async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({
        action: "add",
        identityId: requestedIdentityId,
        reason: "负责当前智能体能力的开发与维护",
      });
      await route.fulfill({
        status: 201,
        json: { request: { id: "00000000-0000-4000-8000-000000000077" } },
      });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("employee@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/security");
  await expect(page.getByText("我的专业身份", { exact: true })).toBeVisible();
  await page.getByText("申请新增专业身份", { exact: true }).click();
  await page
    .getByLabel("组织已有身份（可选）")
    .selectOption(requestedIdentityId);
  await page.getByLabel("申请说明").fill("负责当前智能体能力的开发与维护");
  await expect(page.getByRole("link", { name: /组织与人员/ })).toHaveCount(0);
  await page.getByRole("button", { name: "提交身份申请" }).click();
});

test("a manager reviews a pending professional identity request through the organization workflow", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const memberId = "00000000-0000-4000-8000-000000000073";
  const requestId = "00000000-0000-4000-8000-000000000078";
  await page.route("**/api/organization", (route) =>
    route.fulfill({
      json: {
        organization: {
          id: "00000000-0000-4000-8000-000000000003",
          name: "顺势而为",
          timezone: "Asia/Shanghai",
        },
        ownerMembershipId: "00000000-0000-4000-8000-000000000002",
        ownershipTransfer: null,
        units: [],
        roles: [
          {
            id: "00000000-0000-4000-8000-000000000072",
            name: "Owner",
            kind: "owner",
            description: "唯一组织所有者",
            isSystem: true,
          },
        ],
        professionalIdentities: [],
        members: [
          {
            membership: {
              id: memberId,
              status: "active",
              positionTitle: "前端工程师",
              orgUnitId: null,
            },
            user: { displayName: "周清言" },
            positionTitle: "前端工程师",
            unitName: null,
            isOwner: false,
            accessRoles: [],
            professionalIdentities: [],
          },
        ],
      },
    }),
  );
  await page.route("**/api/organization/identity-change-requests", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: requestId,
            membershipId: memberId,
            memberName: "周清言",
            action: "add",
            requestedName: "Agent 开发",
            requestedIdentityId: null,
            reason: "负责当前智能体能力的开发与维护",
            status: "pending",
            reviewNote: null,
            createdAt: "2026-09-02T01:00:00.000Z",
          },
        ],
      },
    }),
  );
  await page.route(
    `**/api/organization/identity-change-requests/${requestId}/review`,
    async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({ decision: "approved" });
      await route.fulfill({
        json: { request: { id: requestId, status: "approved" } },
      });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/organization");
  await page.getByRole("button", { name: "目录与邀请", exact: true }).click();
  await expect(page.getByText("待审身份申请", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "批准身份申请 Agent 开发" }).click();
});

test("organization Owner can issue a manual reset link and start a dual-confirmation transfer", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const ownerId = "00000000-0000-4000-8000-000000000002";
  const managerId = "00000000-0000-4000-8000-000000000074";
  const unitId = "00000000-0000-4000-8000-000000000071";
  const ownerRoleId = "00000000-0000-4000-8000-000000000072";
  const managerRoleId = "00000000-0000-4000-8000-000000000075";
  await page.route("**/api/organization", (route) =>
    route.fulfill({
      json: {
        organization: {
          id: "00000000-0000-4000-8000-000000000003",
          name: "顺势而为",
          timezone: "Asia/Shanghai",
        },
        ownerMembershipId: ownerId,
        ownershipTransfer: null,
        units: [
          {
            id: unitId,
            parentId: null,
            name: "产品研发",
            description: "负责产品交付",
            leaderMembershipId: ownerId,
            sortOrder: 0,
            version: 1,
          },
        ],
        roles: [
          {
            id: ownerRoleId,
            name: "Owner",
            kind: "owner",
            description: "唯一组织所有者",
            isSystem: true,
          },
          {
            id: managerRoleId,
            name: "Manager",
            kind: "manager",
            description: "组织级管理",
            isSystem: true,
          },
        ],
        professionalIdentities: [],
        members: [
          {
            membership: {
              id: ownerId,
              status: "active",
              positionTitle: "组织负责人",
              orgUnitId: unitId,
            },
            user: { displayName: "林知夏" },
            positionTitle: "组织负责人",
            unitName: "产品研发",
            isOwner: true,
            accessRoles: [
              {
                membershipId: ownerId,
                roleId: ownerRoleId,
                roleName: "Owner",
                roleKind: "owner",
                scopeKind: "organization",
                scopeId: null,
                expiresAt: null,
              },
            ],
            professionalIdentities: [],
          },
          {
            membership: {
              id: managerId,
              status: "active",
              positionTitle: "交付经理",
              orgUnitId: unitId,
            },
            user: { displayName: "陈远航" },
            positionTitle: "交付经理",
            unitName: "产品研发",
            isOwner: false,
            accessRoles: [
              {
                membershipId: managerId,
                roleId: managerRoleId,
                roleName: "Manager",
                roleKind: "manager",
                scopeKind: "organization",
                scopeId: null,
                expiresAt: null,
              },
            ],
            professionalIdentities: [],
          },
        ],
      },
    }),
  );
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/organization/ownership-transfers", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({
      toMembershipId: managerId,
      password: "ChangeMe-OnlyForLocalDev-123!",
    });
    await route.fulfill({
      status: 201,
      json: {
        transfer: {
          id: "00000000-0000-4000-8000-000000000076",
          fromMembershipId: ownerId,
          toMembershipId: managerId,
          status: "pending",
        },
      },
    });
  });
  await page.route(
    `**/api/organization/members/${managerId}/password-reset-link`,
    async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({
        password: "ChangeMe-OnlyForLocalDev-123!",
      });
      await route.fulfill({
        status: 201,
        json: {
          manualLink:
            "https://app.example.test/reset-password#token=manual-reset-test-token",
          expiresAt: "2026-09-03T02:00:00.000Z",
        },
      });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/organization");
  await page.getByRole("tab", { name: /成员/ }).click();
  await page
    .locator(".fx-member-card")
    .filter({ hasText: "陈远航" })
    .click();
  await page.getByRole("tablist", { name: "人员详情分区" }).getByRole("tab", { name: "账户管理" }).click();
  await expect(page.getByText("手工密码重置链接", { exact: true })).toBeVisible();
  await page
    .getByLabel("当前 Owner 密码（二次验证）")
    .fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "生成一次性重置链接" }).click();
  await expect(page.getByText("一次性密码重置链接已生成")).toBeVisible();
  await expect(page.getByLabel("密码重置一次性链接")).toHaveValue(
    "https://app.example.test/reset-password#token=manual-reset-test-token",
  );
  await page.getByRole("button", { name: /^关闭.*人员详情与编辑$/ }).click();
  await page
    .locator(".fx-member-card")
    .filter({ hasText: "林知夏" })
    .click();
  await page.getByRole("tablist", { name: "人员详情分区" }).getByRole("tab", { name: "账户管理" }).click();
  await page.getByLabel("新 Owner（组织级 Manager）").selectOption(managerId);
  await page
    .getByLabel("当前密码（发起转移二次验证）")
    .fill("ChangeMe-OnlyForLocalDev-123!");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "发起双向确认转移" }).click();
});

test("ownership recipient confirms the pending transfer from personal security without member-management access", async ({
  page,
}) => {
  let authenticated = false;
  const ownerId = "00000000-0000-4000-8000-000000000002";
  const managerId = "00000000-0000-4000-8000-000000000074";
  const unitId = "00000000-0000-4000-8000-000000000071";
  const ownerRoleId = "00000000-0000-4000-8000-000000000072";
  const managerRoleId = "00000000-0000-4000-8000-000000000075";
  const transferId = "00000000-0000-4000-8000-000000000076";
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/auth/login", async (route) => {
    authenticated = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/me", (route) =>
    authenticated
      ? route.fulfill({
          json: {
            user: {
              id: "00000000-0000-4000-8000-000000000073",
              membershipId: managerId,
              organizationId: "00000000-0000-4000-8000-000000000003",
              displayName: "陈远航",
            },
            permissions: [
              {
                permission: "work.view_own",
                scopeKind: "self",
                scopeId: managerId,
              },
            ],
          },
        })
      : route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
  await page.route("**/api/auth/mfa/totp", (route) =>
    route.fulfill({ json: { enabled: true, pending: false } }),
  );
  await page.route(
    "**/api/organization/ownership-transfers/pending-for-me",
    (route) =>
      route.fulfill({
        json: {
          transfer: {
            id: transferId,
            fromDisplayName: "林知夏",
            requestedAt: "2026-09-02T01:00:00.000Z",
          },
        },
      }),
  );
  await page.route("**/api/organization", (route) =>
    route.fulfill({
      json: {
        organization: {
          id: "00000000-0000-4000-8000-000000000003",
          name: "顺势而为",
          timezone: "Asia/Shanghai",
        },
        ownerMembershipId: ownerId,
        ownershipTransfer: {
          id: transferId,
          fromMembershipId: ownerId,
          toMembershipId: managerId,
          status: "pending",
          createdAt: "2026-09-02T01:00:00.000Z",
        },
        units: [
          {
            id: unitId,
            parentId: null,
            name: "产品研发",
            description: "负责产品交付",
            leaderMembershipId: ownerId,
            sortOrder: 0,
            version: 1,
          },
        ],
        roles: [
          {
            id: ownerRoleId,
            name: "Owner",
            kind: "owner",
            description: "唯一组织所有者",
            isSystem: true,
          },
          {
            id: managerRoleId,
            name: "Manager",
            kind: "manager",
            description: "组织级管理",
            isSystem: true,
          },
        ],
        professionalIdentities: [],
        members: [
          {
            membership: {
              id: ownerId,
              status: "active",
              positionTitle: "组织负责人",
              orgUnitId: unitId,
            },
            user: { displayName: "林知夏" },
            positionTitle: "组织负责人",
            unitName: "产品研发",
            isOwner: true,
            accessRoles: [
              {
                membershipId: ownerId,
                roleId: ownerRoleId,
                roleName: "Owner",
                roleKind: "owner",
                scopeKind: "organization",
                scopeId: null,
                expiresAt: null,
              },
            ],
            professionalIdentities: [],
          },
          {
            membership: {
              id: managerId,
              status: "active",
              positionTitle: "交付经理",
              orgUnitId: unitId,
            },
            user: { displayName: "陈远航" },
            positionTitle: "交付经理",
            unitName: "产品研发",
            isOwner: false,
            accessRoles: [
              {
                membershipId: managerId,
                roleId: managerRoleId,
                roleName: "Manager",
                roleKind: "manager",
                scopeKind: "organization",
                scopeId: null,
                expiresAt: null,
              },
            ],
            professionalIdentities: [],
          },
        ],
      },
    }),
  );
  await page.route(
    `**/api/organization/ownership-transfers/${transferId}/confirm`,
    async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({
        password: "ChangeMe-OnlyForLocalDev-123!",
        totpCode: "123456",
      });
      await route.fulfill({
        json: { transfer: { id: transferId, status: "confirmed" } },
      });
    },
  );
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("manager@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "待确认组织所有权转移" }),
  ).toBeVisible();
  await page.goto("/security");
  await expect(
    page.getByRole("heading", { name: "待确认组织所有权转移" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "移动端快速记录工作" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "确认接任 Owner" }),
  ).toBeDisabled();
  await page
    .getByLabel("当前密码（用于二次验证）")
    .fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByLabel("动态验证码（6 位）").fill("123456");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "确认接任 Owner" }).click();
});

test("calendar exposes mini navigation and reserves drag scheduling for drafts", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const sessionStart = new Date();
  sessionStart.setHours(9, 0, 0, 0);
  const sessionEnd = new Date(sessionStart.getTime() + 60 * 60_000);
  const session = {
    id: "00000000-0000-4000-8000-000000000081",
    startAt: sessionStart.toISOString(),
    endAt: sessionEnd.toISOString(),
    netSeconds: 3600,
    content: "可拖拽草稿",
    result: "",
    source: "manual",
    recordKind: "fact",
    submissionStatus: "draft",
    approvalStatus: "not_requested",
    version: 1,
  };
  const plan = {
    ...session,
    id: "00000000-0000-4000-8000-000000000082",
    startAt: new Date(sessionEnd.getTime() + 60 * 60_000).toISOString(),
    endAt: new Date(sessionEnd.getTime() + 2 * 60 * 60_000).toISOString(),
    content: "可拖拽云端计划",
    recordKind: "plan",
  };
  const overnightStart = new Date(sessionStart);
  // Both halves must belong to the visible week, including Monday runs.
  overnightStart.setDate(overnightStart.getDate() - (overnightStart.getDay() === 1 ? 0 : 1));
  overnightStart.setHours(23, 30, 0, 0);
  const overnight = {
    ...session,
    id: "00000000-0000-4000-8000-000000000083",
    startAt: overnightStart.toISOString(),
    endAt: new Date(overnightStart.getTime() + 90 * 60_000).toISOString(),
    content: "跨午夜工作",
  };
  let sawFactOnlyRead = false;
  let sawCalendarRangeRead = false;
  await page.route("**/api/work-sessions?**", (route) => {
    const query = new URL(route.request().url()).searchParams;
    sawFactOnlyRead ||= query.get("recordKind") === "fact";
    sawCalendarRangeRead ||= Boolean(query.get("from") && query.get("to"));
    return route.fulfill({
      json: { items: [session, plan, overnight], nextCursor: null },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  // The post-login home route issues the fact-only summary read. Wait for it
  // before navigating away so this assertion exercises the real query rather
  // than racing an immediate calendar navigation.
  await expect.poll(() => sawFactOnlyRead).toBe(true);
  await page.goto("/calendar");
  await page.getByRole("button", { name: "周", exact: true }).click();
  await expect.poll(() => sawCalendarRangeRead).toBe(true);
  await expect(page.locator(".calendar-workbench")).toBeVisible();
  const filters = page.getByRole("button", { name: "日期与筛选" });
  if (await filters.isVisible()) await filters.click();
  await expect(page.locator(".calendar-mini")).toBeVisible();
  await expect(page.getByText("草稿可改期")).toBeVisible();
  await expect(page.getByText("云端计划", { exact: true })).toBeVisible();
  await expect(
    page
      .getByLabel("工作日历视图")
      .locator(".calendar-event")
      .filter({ hasText: "可拖拽草稿" }),
  ).toHaveAttribute("draggable", "true");
  await expect(
    page
      .getByLabel("工作日历视图")
      .locator(".calendar-event")
      .filter({ hasText: "跨午夜工作" }),
  ).toHaveCount(2);
  await expect(
    page
      .getByLabel("工作日历视图")
      .locator(".calendar-event.is-plan")
      .filter({ hasText: "可拖拽云端计划" }),
  ).toHaveAttribute("draggable", "true");
  await page.getByRole("button", { name: /^云端计划/ }).click();
  await expect(page.getByText("0 条事实", { exact: true })).toBeVisible();
  await expect(page.getByText("1 个计划", { exact: true })).toBeVisible();
});

test("project workbench exposes versioned node editing instead of a visual-only canvas", async ({
  page,
}, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/projects/00000000-0000-4000-8000-000000000004");
  await page.getByText("实现项目画布", { exact: true }).first().click();
  await expect(page.getByText("节点详情", { exact: true })).toBeVisible();
  const inspector = page.getByRole("complementary", { name: "实现项目画布 节点详情" });
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  // Check the settled sheet bounds while retaining the strict one-pixel allowance.
  await expect.poll(async () => { const box = await inspector.boundingBox(); return box ? box.y + box.height : Infinity; }).toBeLessThanOrEqual(viewport!.height + 1);
  await expect(inspector).toHaveCSS("overflow-y", "auto");
  await expect(inspector.locator(".project-node-inspector-scroll")).toHaveCSS("overflow-y", "visible");
  await expect(page.getByLabel("变更说明")).toHaveValue("更新项目节点");
  await expect(
    page.getByRole("button", { name: "保存节点版本" }),
  ).toBeVisible();
  if (testInfo.project.name.startsWith("mobile")) {
    // The bottom-sheet inspector covers the backdrop's centre on a handset.
    // Click a real uncovered point in the backdrop rather than forcing the
    // event, so this verifies the same outside-dismiss path a person uses.
    await page
      .getByRole("button", { name: "关闭节点详情" })
      .click({ position: { x: 8, y: 8 } });
  } else {
    await page.keyboard.press("Escape");
  }
  await expect(page.getByText("节点详情", { exact: true })).toHaveCount(0);
});

test("deleted project nodes disappear from the active structure immediately", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const childNodeId = "00000000-0000-4000-8000-000000000007";
  let deleted = false;
  await page.route(
    `**/api/projects/${projectId}/nodes/${childNodeId}`,
    async (route) => {
      expect(route.request().method()).toBe("DELETE");
      expect(route.request().postDataJSON()).toEqual({ expectedVersion: 1 });
      deleted = true;
      await route.fulfill({ status: 204, body: "" });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto(`/projects/${projectId}`);
  const canvas = page.locator(".react-flow");
  await expect(canvas.getByText("实现项目画布", { exact: true })).toBeVisible();
  await canvas.getByText("实现项目画布", { exact: true }).click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "移入回收站" }).click();
  await expect.poll(() => deleted).toBe(true);
  await expect(canvas.getByText("实现项目画布", { exact: true })).toHaveCount(0);
  await expect(canvas.getByText("工作台正式版", { exact: true })).toBeVisible();
});

test("project relation, version history, and recycle recovery use real mutation contracts", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const rootNodeId = "00000000-0000-4000-8000-000000000006";
  const childNodeId = "00000000-0000-4000-8000-000000000007";
  await page.route(`**/api/projects/${projectId}/edges/batch`, async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({
      sourceNodeId: rootNodeId,
      targetNodeIds: [childNodeId],
      type: "relates_to",
    });
    await route.fulfill({
      status: 201,
      json: { edge: { id: "00000000-0000-4000-8000-000000000010" } },
    });
  });
  await page.route(
    `**/api/projects/${projectId}/nodes/${rootNodeId}/work-sessions`,
    (route) =>
      route.fulfill({
        json: {
          items: [
            {
              id: "00000000-0000-4000-8000-000000000012",
              membershipId: "00000000-0000-4000-8000-000000000002",
              displayName: "林知夏",
              startAt: "2026-09-02T01:00:00.000Z",
              endAt: "2026-09-02T02:00:00.000Z",
              netSeconds: 3600,
              content: "节点投入追踪",
              source: "manual",
              submissionStatus: "draft",
              approvalStatus: "not_requested",
              isPrimary: true,
              allocationBasisPoints: 5000,
            },
          ],
        },
      }),
  );
  await page.route(`**/api/projects/${projectId}/recycle-bin`, (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: "00000000-0000-4000-8000-000000000011",
            entityId: childNodeId,
            snapshot: { title: "已删除节点" },
            deletedAt: "2026-09-02T01:00:00.000Z",
            restoreUntil: "2026-10-02T01:00:00.000Z",
          },
        ],
      },
    }),
  );
  await page.route(
    `**/api/projects/${projectId}/nodes/${childNodeId}/restore`,
    async (route) => {
      expect(route.request().method()).toBe("POST");
      await route.fulfill({ json: { node: { id: childNodeId } } });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto(`/projects/${projectId}`);
  const canvas = page.locator(".react-flow");
  await expect(canvas).toBeVisible();
  await canvas.getByText("工作台正式版", { exact: true }).click();
  await expect(page.getByText("关联工作记录", { exact: true })).toBeVisible();
  await expect(page.getByText("节点投入追踪", { exact: true })).toBeVisible();
  await expect(page.getByText("30分", { exact: true })).toBeVisible();
  await expect(page.getByText("主关联 · 50%", { exact: true })).toBeVisible();
  await expect(page.getByText("版本历史与回滚", { exact: true })).toBeVisible();
  await expect(page.getByText(/v2 · 工作台正式版/)).toBeVisible();
  await expect(page.getByText(/更新阶段进度.*1 位协作者/)).toBeVisible();
  await page.getByLabel("关系类型").selectOption("relates_to");
  await page.getByLabel("关联目标 实现项目画布").check();
  await page.getByRole("button", { name: "创建 1 条节点关联" }).click();
  await page.getByRole("button", { name: "打开项目回收站" }).click();
  await expect(page.getByText("已删除节点", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "恢复" }).click();
});

test("project branch management keeps rename, merge, archive, and recovery actions explicit", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const mainBranchId = "00000000-0000-4000-8000-000000000005";
  const featureBranchId = "00000000-0000-4000-8000-000000000013";
  const experimentBranchId = "00000000-0000-4000-8000-000000000014";
  const archivedBranchId = "00000000-0000-4000-8000-000000000015";
  // Refetches must see the mutations, as the real project API does. Returning
  // the initial tree forever races the client's cache refresh on mobile.
  let mainName = "主线";
  let featureMerged = false;
  let experimentArchived = false;
  let restoredArchived = false;
  await page.route(`**/api/projects/${projectId}/tree`, (route) =>
    route.fulfill({
      json: {
        project: {
          id: projectId,
          key: "WIP",
          name: "工作台正式版",
          version: 3,
          color: "#5b5ce2",
        },
        branches: [
          {
            id: mainBranchId,
            name: mainName,
            description: "稳定交付路径",
            isDefault: true,
            version: mainName === "主线" ? 2 : 3,
            archivedAt: null,
            mergedAt: null,
          },
          {
            id: featureBranchId,
            name: "交付优化",
            description: "验证交付流程",
            isDefault: false,
            version: featureMerged ? 2 : 1,
            archivedAt: null,
            mergedAt: featureMerged ? "2026-09-02T00:00:00.000Z" : null,
          },
          {
            id: experimentBranchId,
            name: "实验分支",
            description: null,
            isDefault: false,
            version: experimentArchived ? 5 : 4,
            archivedAt: experimentArchived ? "2026-09-02T00:00:00.000Z" : null,
            mergedAt: null,
          },
          {
            id: archivedBranchId,
            name: "旧验证分支",
            description: "可恢复的独立验证",
            isDefault: false,
            version: restoredArchived ? 4 : 3,
            archivedAt: restoredArchived ? null : "2026-09-01T01:00:00.000Z",
            mergedAt: null,
          },
        ],
        nodes: [
          {
            id: "00000000-0000-4000-8000-000000000006",
            branchId: mainBranchId,
            parentId: null,
            type: "phase",
            title: "工作台正式版",
            status: "in_progress",
            progress: "40",
            version: 2,
            sortOrder: 0,
            startAt: null,
            dueAt: null,
          },
        ],
        edges: [],
      },
    }),
  );
  await page.route(
    `**/api/projects/${projectId}/branches/${mainBranchId}`,
    async (route) => {
      expect(route.request().method()).toBe("PATCH");
      expect(route.request().postDataJSON()).toEqual({
        expectedVersion: 2,
        name: "稳定主线",
        description: "稳定交付路径",
        parentBranchId: null,
        changeSummary: "更新分支信息",
      });
      mainName = "稳定主线";
      await route.fulfill({ json: { branch: { id: mainBranchId } } });
    },
  );
  await page.route(
    `**/api/projects/${projectId}/branches/${featureBranchId}/merge`,
    async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({
        expectedVersion: 1,
        targetBranchId: mainBranchId,
      });
      featureMerged = true;
      await route.fulfill({
        json: {
          result: {
            branch: { id: featureBranchId },
            copiedNodeCount: 2,
            copiedEdgeCount: 1,
          },
        },
      });
    },
  );
  await page.route(
    `**/api/projects/${projectId}/branches/${experimentBranchId}/archive`,
    async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({ expectedVersion: 4 });
      experimentArchived = true;
      await route.fulfill({ json: { branch: { id: experimentBranchId } } });
    },
  );
  await page.route(
    `**/api/projects/${projectId}/branches/${archivedBranchId}/restore`,
    async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({ expectedVersion: 3 });
      restoredArchived = true;
      await route.fulfill({ json: { branch: { id: archivedBranchId } } });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto(`/projects/${projectId}`);
  const branchRail = page.getByLabel("项目分支");
  await expect(
    branchRail.getByText("实验分支", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "管理项目分支" }).click();
  await expect(page.getByText("工作线生命周期", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "编辑分支 主线" }).click();
  await page.getByLabel("分支名称").fill("稳定主线");
  await page.getByRole("button", { name: "保存分支" }).click();
  await page.getByRole("button", { name: "合并工作线 交付优化" }).click();
  await page.getByLabel("合并到活跃分支").selectOption(mainBranchId);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "确认合并" }).click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "删除工作线 实验分支" }).click();
  await expect(
    branchRail.getByText("实验分支", { exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "恢复分支 旧验证分支" }).click();
  await expect(branchRail.getByText("旧验证分支", { exact: true })).toBeVisible();
  await page.reload();
  await expect(branchRail.getByText("实验分支", { exact: true })).toHaveCount(0);
  await expect(branchRail.getByText("旧验证分支", { exact: true })).toBeVisible();
  await expect(branchRail.getByRole("button", { name: /稳定主线/ })).toBeVisible();
});

test("a project node can derive a connected work line with an entry node", async ({
  page,
}, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const mainBranchId = "00000000-0000-4000-8000-000000000005";
  const sourceNodeId = "00000000-0000-4000-8000-000000000006";
  let submitted = false;
  await page.route(`**/api/projects/${projectId}/branches`, async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({
      name: "移动端并行验收",
      parentBranchId: mainBranchId,
      sourceNodeId,
    });
    submitted = true;
    await route.fulfill({
      status: 201,
      json: {
        branch: {
          id: "00000000-0000-4000-8000-000000000099",
          name: "移动端并行验收",
          parentBranchId: mainBranchId,
          sourceNodeId,
        },
      },
    });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto(`/projects/${projectId}`);
  await expect(
    page.getByRole("button", { name: "从当前节点派生并行工作线" }),
  ).toBeDisabled();
  if (testInfo.project.name.startsWith("mobile")) {
    await page
      .getByRole("button", { name: "从 工作台正式版 卡片快捷派生工作线" })
      .click();
  } else {
    await page
      .locator(".react-flow")
      .getByText("工作台正式版", { exact: true })
      .click();
    await page
      .getByRole("button", { name: "从当前节点派生并行工作线" })
      .click();
  }
  await page
    .getByPlaceholder("从“工作台正式版”派生并行工作线")
    .fill("移动端并行验收");
  await page.getByRole("button", { name: "创建并生成入口节点" }).click();
  await expect.poll(() => submitted).toBe(true);
});

test("project progress modes and node assignees use versioned server-side contracts", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const branchId = "00000000-0000-4000-8000-000000000005";
  const rootNodeId = "00000000-0000-4000-8000-000000000006";
  const memberId = "00000000-0000-4000-8000-000000000020";
  await page.route(`**/api/projects/${projectId}/tree`, (route) =>
    route.fulfill({
      json: {
        project: {
          id: projectId,
          key: "WIP",
          name: "工作台正式版",
          color: "#5b5ce2",
        },
        branches: [{ id: branchId, name: "主线", isDefault: true }],
        nodes: [
          {
            id: rootNodeId,
            branchId,
            parentId: null,
            type: "phase",
            title: "工作台正式版",
            status: "in_progress",
            progress: "65.00",
            progressMode: "weighted_children",
            weight: "1.00",
            version: 2,
            sortOrder: 0,
            startAt: null,
            dueAt: null,
          },
          {
            id: "00000000-0000-4000-8000-000000000007",
            branchId,
            parentId: rootNodeId,
            type: "task",
            title: "实现项目画布",
            status: "in_progress",
            progress: "65.00",
            progressMode: "manual",
            weight: "2.00",
            version: 1,
            sortOrder: 0,
            startAt: null,
            dueAt: null,
          },
        ],
        nodeAssignees: [
          {
            nodeId: rootNodeId,
            membershipId: "00000000-0000-4000-8000-000000000002",
            isResponsible: true,
            assignedAt: "2026-09-02T01:00:00.000Z",
            displayName: "林知夏",
            avatarUrl: null,
          },
        ],
        edges: [],
      },
    }),
  );
  await page.route(`**/api/projects/${projectId}/members`, (route) =>
    route.fulfill({
      json: {
        items: [
          {
            membershipId: "00000000-0000-4000-8000-000000000002",
            role: "lead",
            publicActivityVisible: true,
            joinedAt: "2026-09-01T01:00:00.000Z",
            displayName: "林知夏",
            avatarUrl: null,
          },
          {
            membershipId: memberId,
            role: "member",
            publicActivityVisible: true,
            joinedAt: "2026-09-01T01:00:00.000Z",
            displayName: "陈一",
            avatarUrl: null,
          },
        ],
      },
    }),
  );
  await page.route(
    `**/api/projects/${projectId}/nodes/${rootNodeId}/assignees`,
    async (route) => {
      expect(route.request().method()).toBe("PUT");
      expect(route.request().postDataJSON()).toEqual({
        expectedVersion: 2,
        assignments: [
          {
            membershipId: "00000000-0000-4000-8000-000000000002",
            isResponsible: false,
          },
          { membershipId: memberId, isResponsible: true },
        ],
      });
      await route.fulfill({ json: { node: { id: rootNodeId, version: 3 } } });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto(`/projects/${projectId}`);
  const canvas = page.locator(".react-flow");
  await expect(canvas).toBeVisible();
  await canvas.getByText("工作台正式版", { exact: true }).click();
  await expect(page.getByText("协作者与负责人", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("spinbutton", { name: "进度", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("combobox", { name: /进度计算/ }),
  ).toHaveValue("weighted_children");
  await page.getByRole("checkbox", { name: /陈一/ }).check();
  await page.getByRole("radio", { name: "指定 陈一 为节点负责人" }).check();
  await page.getByRole("button", { name: "保存负责人分配" }).click();
});

test("project team membership keeps collaboration roles separate from organization identities", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const candidateId = "00000000-0000-4000-8000-000000000021";
  await page.route(`**/api/projects/${projectId}/members`, (route) =>
    route.fulfill({
      json: {
        items: [
          {
            membershipId: "00000000-0000-4000-8000-000000000002",
            role: "lead",
            publicActivityVisible: true,
            joinedAt: "2026-09-01T01:00:00.000Z",
            displayName: "林知夏",
            avatarUrl: null,
          },
        ],
      },
    }),
  );
  await page.route(`**/api/projects/${projectId}/member-candidates`, (route) =>
    route.fulfill({
      json: {
        items: [
          {
            membershipId: "00000000-0000-4000-8000-000000000002",
            displayName: "林知夏",
            avatarUrl: null,
          },
          {
            membershipId: candidateId,
            displayName: "顾衡",
            avatarUrl: null,
          },
        ],
      },
    }),
  );
  await page.route(
    `**/api/projects/${projectId}/members/${candidateId}`,
    async (route) => {
      expect(route.request().method()).toBe("PUT");
      expect(route.request().postDataJSON()).toEqual({
        role: "member",
        publicActivityVisible: true,
      });
      await route.fulfill({ json: { member: { membershipId: candidateId } } });
    },
  );
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto(`/projects/${projectId}`);
  await page.getByRole("button", { name: "团队成员" }).click();
  await expect(page.locator(".project-team-panel")).toBeVisible();
  await expect(
    page.getByText("不等同于组织访问权限、组织岗位或专业身份"),
  ).toBeVisible();
  await page.getByLabel("加入组织成员").selectOption(candidateId);
  await page.getByRole("button", { name: "加入项目" }).click();
});

test("project node schedule edits persist through the same versioned mutation", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  const nodeId = "00000000-0000-4000-8000-000000000006";
  await page.route(`**/api/projects/${projectId}/nodes/${nodeId}`, async (route) => {
    expect(route.request().method()).toBe("PATCH");
    expect(route.request().postDataJSON()).toMatchObject({
      expectedVersion: 2,
      startAt: "2026-09-03T01:00:00.000Z",
      dueAt: "2026-09-06T09:00:00.000Z",
      changeSummary: "更新项目节点",
    });
    await route.fulfill({ json: { node: { id: nodeId, version: 3 } } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto(`/projects/${projectId}`);
  await page
    .locator(".react-flow")
    .getByText("工作台正式版", { exact: true })
    .click();
  await wizardStep(page, 0, "work");
  await page.getByLabel("开始时间").fill("2026-09-03T09:00");
  await page.getByLabel("截止时间").fill("2026-09-06T17:00");
  await page.getByRole("button", { name: "保存节点版本" }).click();
});

test("employees can open organization content without timing or attachment metadata", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page, { isOwner: false });
  const activityAt = "2026-09-04T05:00:00.000Z";
  const sessionId = "00000000-0000-4000-8000-000000000091";
  let evidenceFetched = false;
  let timelineFetched = false;
  await page.route("**/api/team-activity/timeline?**", (route) => {
    timelineFetched = true;
    return route.fulfill({ status: 403, json: { error: "forbidden" } });
  });
  await page.route("**/api/team-activity?**", (route) =>
    route.fulfill({
      json: {
        scope: "organization",
        canViewTiming: false,
        members: [
          {
            membershipId: "00000000-0000-4000-8000-000000000090",
            displayName: "陈一",
            avatarUrl: null,
            positionTitle: "产品经理",
            projectNames: ["工作台正式版"],
            professionalIdentities: ["产品设计"],
            lastActivity: {
              id: sessionId,
              membershipId: "00000000-0000-4000-8000-000000000090",
              displayName: "陈一",
              content: "完成移动端流程核对",
              result: "已提交验收",
              projectName: "工作台正式版",
              activityAt,
              hasFullTiming: true,
              startAt: "2026-09-04T03:00:00.000Z",
              endAt: activityAt,
              netSeconds: 7200,
            },
          },
        ],
        items: [
          {
            id: sessionId,
            membershipId: "00000000-0000-4000-8000-000000000090",
            displayName: "陈一",
            content: "完成移动端流程核对",
            result: "已提交验收",
            projectName: "工作台正式版",
            activityAt,
            hasFullTiming: true,
            startAt: "2026-09-04T03:00:00.000Z",
            endAt: activityAt,
            netSeconds: 7200,
          },
        ],
      },
    }),
  );
  await page.route(`**/api/work-sessions/${sessionId}/attachments`, async (route) => {
    evidenceFetched = true;
    await route.fulfill({
      json: {
        items: [
          {
            id: "00000000-0000-4000-8000-000000000092",
            kind: "text",
            status: "available",
            originalName: null,
            externalUrl: null,
            textContent: "完整验收证据：移动端、平板端与桌面端均已逐项核对。",
            mimeType: null,
            sizeBytes: null,
            visibility: "project_visible",
            note: "验收记录",
            sha256: null,
            version: 1,
            uploadedAt: activityAt,
            updatedAt: activityAt,
          },
        ],
      },
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("employee@example.test");
  await page.getByLabel("密码").fill("Employee-Secure-Password-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await expect(page.locator('a[href="/team"]').first()).toBeVisible();
  await page.goto("/team");

  await expect(page.getByText("产品经理 · 产品设计")).toBeVisible();
  await expect(page.getByText("完成移动端流程核对")).toBeVisible();
  await expect(page.getByText("全组织", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "每日工作流水图" })).toHaveCount(0);
  await expect(page.locator(".team-activity-layout time")).toHaveCount(0);
  await expect(page.locator(".fx-swim-block")).toHaveCount(0);
  await expect(page.getByLabel("流水图日期")).toHaveCount(0);
  await expect(page.getByText(/2\s*小时/)).toHaveCount(0);
  await page.locator(".team-activity-summary").filter({ hasText: "完成移动端流程核对" }).click();
  const detail = page.getByRole("region", { name: "完整工作内容" });
  await expect(detail).toContainText("完成移动端流程核对");
  await expect(detail).toContainText("已提交验收");
  await expect(detail).not.toContainText(/完整时段|净工时|13:00|03:00/);
  expect(evidenceFetched).toBe(false);
  expect(timelineFetched).toBe(false);
});

test("approvers can inspect full work details and authorized evidence before deciding", async ({
  page,
}) => {
  await mockAuthenticatedWorkspace(page);
  const sessionId = "00000000-0000-4000-8000-000000000095";
  await page.route(`**/api/work-facts/${sessionId}`, (route) => route.fulfill({ json: {
    session: {
      id: sessionId, content: "提交客户研究报告", result: "已形成最终版", blockers: "", nextStep: "",
      startAt: "2026-09-04T01:00:00.000Z", endAt: "2026-09-04T05:00:00.000Z",
      version: 3, approvalStatus: "pending_review",
    },
    evidenceSummary: { total: 2, verified: 2 },
    links: [], reasons: [], neighbors: [], history: [], versions: [],
  } }));
  const preview = await page.pdf();
  await page.route("**/api/attachments/00000000-0000-4000-8000-000000000098/open?**", (route) =>
    route.fulfill({ contentType: "application/pdf", body: preview }),
  );
  await page.route("**/api/approvals?**", (route) =>
    route.fulfill({
      json: {
        items: [{
          request: {
            id: "00000000-0000-4000-8000-000000000096",
            priority: "normal",
            requestedAt: "2026-09-04T06:00:00.000Z",
            anomalyFlags: [],
          },
          session: {
            id: sessionId,
            content: "提交客户研究报告",
            result: "已形成最终版",
            startAt: "2026-09-04T01:00:00.000Z",
            endAt: "2026-09-04T05:00:00.000Z",
            netSeconds: 14_400,
            version: 3,
          },
          requesterOrgUnitId: null,
        }],
      },
    }),
  );
  await page.route("**/api/work-session-corrections/pending?**", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route(`**/api/work-sessions/${sessionId}/attachments`, (route) =>
    route.fulfill({
      json: {
        items: [{
          id: "00000000-0000-4000-8000-000000000097",
          kind: "url",
          status: "available",
          originalName: null,
          externalUrl: "https://example.test/research/final",
          mimeType: null,
          sizeBytes: null,
          visibility: "management_only",
          note: "最终交付地址",
          sha256: null,
          version: 1,
          uploadedAt: "2026-09-04T05:01:00.000Z",
          updatedAt: "2026-09-04T05:01:00.000Z",
        }, {
          id: "00000000-0000-4000-8000-000000000098",
          kind: "file",
          status: "available",
          originalName: "客户研究报告.pdf",
          externalUrl: null,
          mimeType: "application/pdf",
          sizeBytes: 245_760,
          visibility: "management_only",
          note: "最终 PDF 交付件",
          sha256: "a".repeat(64),
          version: 2,
          uploadedAt: "2026-09-04T05:02:00.000Z",
          createdAt: "2026-09-04T05:01:00.000Z",
          updatedAt: "2026-09-04T05:02:00.000Z",
        }],
      },
    }),
  );

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/approvals");
  await openApprovalCards(page);
  await page.getByRole("button", { name: "查看工作与附件" }).click();
  const facts = page.getByRole("region", { name: "记录核对与修复路径" });
  await expect(facts.getByText("已形成最终版", { exact: true })).toBeVisible();
  await expect(facts.getByText("已接收材料 2/2")).toBeVisible();
  await expect(facts.getByText("已核验证据 2/2")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "https://example.test/research/final" })).toBeVisible();
  await expect(page.getByText("客户研究报告.pdf", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "预览" })).toHaveAttribute(
    "href",
    `/api/attachments/00000000-0000-4000-8000-000000000098/open?mode=preview`,
  );
  await expect(page.getByRole("link", { name: "下载" })).toHaveAttribute(
    "href",
    `/api/attachments/00000000-0000-4000-8000-000000000098/open?mode=download`,
  );
  await expect(page.getByTitle("附件内容：客户研究报告.pdf")).toBeVisible();
  await expect(page.getByRole("button", { name: "批准" })).toBeVisible();
});

test("account switching never reuses another member's analytics cache", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop account-switch coverage");
  await mockAuthenticatedWorkspace(page);
  let activeAccount: "first" | "second" | null = null;
  await page.route("**/api/auth/login", async (route) => {
    const identifier = String(route.request().postDataJSON()?.identifier ?? "");
    activeAccount = identifier.startsWith("second") ? "second" : "first";
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/auth/logout", async (route) => {
    activeAccount = null;
    await route.fulfill({ status: 204, body: "" });
  });
  await page.route("**/api/me", (route) => {
    if (!activeAccount) {
      return route.fulfill({ status: 401, json: { error: "unauthorized" } });
    }
    const second = activeAccount === "second";
    return route.fulfill({
      json: {
        user: {
          id: second
            ? "00000000-0000-4000-8000-000000000102"
            : "00000000-0000-4000-8000-000000000101",
          membershipId: second
            ? "00000000-0000-4000-8000-000000000112"
            : "00000000-0000-4000-8000-000000000111",
          organizationId: "00000000-0000-4000-8000-000000000003",
          displayName: second ? "第二位成员" : "第一位成员",
          isOwner: false,
        },
        permissions: [
          {
            permission: "work.view_own",
            scopeKind: "self",
            scopeId: second
              ? "00000000-0000-4000-8000-000000000112"
              : "00000000-0000-4000-8000-000000000111",
          },
        ],
      },
    });
  });
  await page.route("**/api/analytics/summary?**", async (route) => {
    const second = activeAccount === "second";
    if (second) await new Promise((resolve) => setTimeout(resolve, 450));
    const count = second ? 0 : 7;
    await route.fulfill({
      json: {
        range: {
          from: "2026-08-05T00:00:00.000Z",
          to: "2026-09-04T00:00:00.000Z",
          timezone: "Asia/Shanghai",
        },
        totals: {
          sessionCount: count,
          totalSeconds: count * 3_600,
          approvedSeconds: 0,
          pendingSeconds: 0,
        },
        appliedFilters: {},
        availableFilters: {
          members: [],
          projects: [],
          workTypes: [],
          orgUnits: [],
          approvalStates: [],
          sourceTypes: [],
        },
        byDay: [],
        byMember: [],
        byProject: [],
        byWorkType: [],
        byOrgUnit: [],
        bySource: [],
        byApproval: [],
        byHour: Array.from({ length: 24 }, (_, hour) => ({
          hour,
          seconds: 0,
          count: 0,
        })),
        projectWorkTypes: [],
        flow: { nodes: [], links: [] },
        anomalies: [],
        projectHealth: [],
        forecast: {
          observed: [],
          predicted: [],
          model: {
            method: "adaptive_weekday_backtest_v3",
            sampleDays: 0,
            nonZeroSampleDays: 0,
            horizonDays: 0,
            validationPoints: 0,
            validationWape: null,
            intervalCoverage: null,
            seasonalityStrength: 0,
            trendPerDay: 0,
          },
        },
        funnel: [
          { stage: "已记录", count },
          { stage: "已提交", count: 0 },
          { stage: "已批准", count: 0 },
          { stage: "可计薪", count: 0 },
        ],
      },
    });
  });

  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("first@example.test");
  await page.getByLabel("密码").fill("First-Secure-Password-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "第一位成员，今天好" })).toBeVisible();
  await page.goto("/analytics");
  await expect(page.getByText("7 条", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("邮箱或手机号").fill("second@example.test");
  await page.getByLabel("密码").fill("Second-Secure-Password-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "第二位成员，今天好" })).toBeVisible();
  await page.goto("/analytics");
  await expect(page.getByText("7 条", { exact: true })).toHaveCount(0);
  await expect(page.getByText("0 条", { exact: true })).toBeVisible();
});

test("mobile project canvas enters a true viewport-sized mode with list fallback", async ({
  page,
}, testInfo) => {
  test.skip(!testInfo.project.name.startsWith("mobile"), "mobile-only PWA workspace coverage");
  await mockAuthenticatedWorkspace(page);
  const projectId = "00000000-0000-4000-8000-000000000004";
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto(`/projects/${projectId}`);

  await page.getByRole("button", { name: "进入项目全屏" }).click();
  const workbench = page.locator(".project-workbench.is-mobile-fullscreen");
  await expect(workbench).toBeVisible();
  const box = await workbench.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(Math.abs(box!.width - viewport!.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(box!.height - viewport!.height)).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await expect(page.locator(".project-workbench-tree-list")).toBeVisible();
  await page.getByRole("button", { name: "退出项目全屏" }).click();
  await expect(workbench).toHaveCount(0);
});


test("work entry updates selected nodes across projects without reselecting unrelated nodes", async ({ page }, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  const a = "00000000-0000-4000-8000-000000000901";
  const b = "00000000-0000-4000-8000-000000000902";
  const first = "00000000-0000-4000-8000-000000000911";
  const second = "00000000-0000-4000-8000-000000000912";
  const unrelated = "00000000-0000-4000-8000-000000000913";
  const recordId = "00000000-0000-4000-8000-000000000921";
  let submitted: Record<string, unknown> | null = null;
  let recommendationStarted = false;
  let releaseRecommendations!: () => void;
  let secondTreeStarted = false;
  let releaseSecondTree!: () => void;
  await page.route("**/api/projects", (route) => route.fulfill({ json: { items: [{ id: a, key: "A", name: "项目甲" }, { id: b, key: "B", name: "项目乙" }] } }));
  await page.route("**/api/projects/" + a + "/tree", (route) => route.fulfill({ json: { nodes: [{ id: first, title: "项目甲交付", type: "task", status: "in_progress", progress: "10", progressMode: "manual" }, { id: unrelated, title: "未选任务", type: "task", status: "in_progress", progress: "5", progressMode: "manual" }] } }));
  await page.route("**/api/projects/" + b + "/tree", async (route) => {
    secondTreeStarted = true;
    await new Promise<void>((resolve) => { releaseSecondTree = resolve; });
    await route.fulfill({ json: { nodes: [{ id: second, title: "项目乙验收", type: "task", status: "in_progress", progress: "20", progressMode: "manual" }] } });
  });
  await page.route("**/api/work-sessions/project-node-recommendations?**", async (route) => {
    recommendationStarted = true;
    await new Promise<void>((resolve) => { releaseRecommendations = resolve; });
    await route.fulfill({ json: { items: [{ id: first, projectId: a, projectKey: "A", projectName: "项目甲", projectColor: "#3468f5", title: "项目甲交付", type: "task", status: "in_progress", progress: "10", progressMode: "manual", reasons: ["工作内容相关"] }] } });
  });
  await page.route("**/api/work-sessions?**", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/work-sessions", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ json: { session: { ...submitted, id: recordId, version: 1, recordKind: "fact" } } });
  });
  await page.route("**/api/work-sessions/" + recordId + "/attachments/reference", (route) => route.fulfill({ json: { attachment: { id: "proof", status: "available" } } }));
  await page.route("**/api/evidence/capabilities", (route) => route.fulfill({ json: { fileUploads: { available: false, maxBytes: 1024 }, references: { text: true, url: true } } }));
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/work");
  await page.getByRole("button", { name: "手工录入" }).click();
  await wizardStep(page, 1, "work");
  await page.getByLabel("工作内容").fill("同一时段推进两个项目");
  await wizardStep(page, 2, "work");
  await page.getByLabel("本段文字证据").fill("项目甲代码交付记录及项目乙验收说明");
  await wizardStep(page, 3, "work");
  await page.getByLabel("关联项目（可选）", { exact: true }).selectOption(a);
  await page.getByLabel("关联 项目甲交付", { exact: true }).check();
  await expect(page.getByLabel("主项目节点", { exact: true }).locator("option")).toHaveCount(2);
  await expect(page.getByLabel("主项目节点", { exact: true })).not.toContainText("未选任务");
  await page.getByLabel("更新 项目甲交付 的进度").check();
  await page.getByLabel("项目甲交付完成度", { exact: true }).fill("25");
  await expect.poll(() => recommendationStarted).toBe(true);
  const progressTopBefore = await page.getByLabel("项目甲交付进度更新").evaluate((element) => element.getBoundingClientRect().top);
  releaseRecommendations();
  await expect(page.getByRole("listbox", { name: "推荐项目节点" })).toBeVisible();
  const progressTopAfter = await page.getByLabel("项目甲交付进度更新").evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(progressTopAfter - progressTopBefore)).toBeLessThanOrEqual(1);
  await expect(page.getByLabel("项目甲交付完成度", { exact: true })).toHaveValue("25");
  await wizardStep(page, 3, "work");
  await page.getByLabel("关联项目（可选）", { exact: true }).selectOption(b);
  await expect.poll(() => secondTreeStarted).toBe(true);
  const selectedNodeTopBefore = await page.getByLabel("项目甲交付进度更新").evaluate((element) => element.getBoundingClientRect().top);
  releaseSecondTree();
  await expect(page.getByLabel("关联 项目乙验收", { exact: true })).toBeVisible();
  const selectedNodeTopAfter = await page.getByLabel("项目甲交付进度更新").evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(selectedNodeTopAfter - selectedNodeTopBefore)).toBeLessThanOrEqual(1);
  await page.getByLabel("关联 项目乙验收", { exact: true }).check();
  await page.getByLabel("更新 项目乙验收 的进度").check();
  await page.getByLabel("项目乙验收完成度", { exact: true }).fill("75");
  await page.getByRole("button", { name: "移除关联 项目乙验收", exact: true }).click();
  await page.getByLabel("关联 项目乙验收", { exact: true }).check();
  await expect(page.getByLabel("更新 项目乙验收 的进度")).not.toBeChecked();
  await page.getByLabel("更新 项目乙验收 的进度").check();
  await page.getByLabel("项目乙验收完成度", { exact: true }).fill("100");
  await wizardStep(page, 3, "work");
  await page.getByLabel("主项目节点", { exact: true }).selectOption(second);
  await expect(page.getByLabel("项目甲交付完成度", { exact: true })).toHaveValue("25");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("multi-project-progress.png"), fullPage: true });
  await wizardStep(page, 4);
  await page.getByRole("button", { name: "保存真实工时草稿" }).click();
  await expect.poll(() => submitted).toMatchObject({ primaryProjectNodeId: second, projectNodeIds: [first, second], projectProgressUpdates: [{ projectNodeId: first, progress: 25 }, { projectNodeId: second, progress: 100 }] });
  await expect(page.getByText("已保存 1 段工作。", { exact: true })).toBeVisible();
});

test("Owner saves and tests a new provider with editable generation settings", async ({ page }, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  let settings: Record<string, unknown> = { source: "organization", enabled: true, baseUrl: "https://old.example/v1", model: "old-model", hasApiKey: true, encryptionReady: true, usable: true, dailyRequestLimit: 20, monthlyRequestLimit: 300, maxOutputTokens: 1200, usage: { daily: 0, monthly: 0, timezone: "Asia/Shanghai" } };
  let saved: Record<string, unknown> | null = null;
  let rejectNextCheck = false;
  const sequence: string[] = [];
  const checks: Array<Record<string, unknown>> = [];
  await page.route("**/api/ai/reports", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/ai/settings", async (route) => {
    if (route.request().method() === "PUT") {
      saved = route.request().postDataJSON();
      sequence.push("save");
      settings = { ...settings, baseUrl: saved!.baseUrl, model: saved!.model, maxOutputTokens: saved!.maxOutputTokens, generationOptions: saved!.generationOptions };
    }
    await route.fulfill({ json: settings });
  });
  await page.route("**/api/ai/settings/checks", (route) => route.fulfill({ json: { items: checks } }));
  await page.route("**/api/ai/settings/check", async (route) => {
    sequence.push("check");
    if (rejectNextCheck) return route.fulfill({ status: 409, json: { message: "连接测试最多每 30 秒执行一次，请稍后再试。" } });
    checks.push({ id: "test-check", source: "organization", endpointHost: "new.example", model: settings.model, status: "succeeded", latencyMs: 80, httpStatus: 200, checkedAt: new Date().toISOString() });
    await route.fulfill({ json: { check: checks[0] } });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:[?#].*)?$/);
  await page.goto("/ai");
  if(page.viewportSize()!.width<=760) {
    await page.getByRole("button",{name:"对话记录",exact:true}).click();
    await page.getByRole("link",{name:"模型与审核设置",exact:true}).click();
  } else await page.getByRole("button", { name: "组织 AI 配置" }).click();
  await wizardStep(page, 0, "ai");
  await page.getByLabel("AI Base URL").fill("https://new.example/v1");
  await wizardStep(page, 0, "ai");
  await page.getByLabel("模型标识").fill("vendor/reasoning-model");
  await wizardStep(page, 0, "ai");
  await page.getByLabel("API Key", { exact: true }).fill("new-test-secret-key");
  await wizardStep(page, 1, "ai");
  await page.getByLabel("请求超时（秒）").fill("150");
  await page.getByLabel("最大尝试次数").fill("4");
  await wizardStep(page, 1, "ai");
  await page.getByLabel("最大输出 Token").fill("8000");
  await page.getByLabel("温度（Temperature，可选）").fill("");
  await wizardStep(page, 1, "ai");
  await page.getByLabel("Top P（可选）").fill("0.8");
  await wizardStep(page, 1, "ai");
  await page.getByLabel("输出 Token 参数").selectOption("max_completion_tokens");
  await wizardStep(page, 1, "ai");
  await page.getByLabel("响应格式").selectOption("json_object");
  await wizardStep(page, 3, "ai");
  await page.getByLabel("当前 Owner 密码").fill("Current-owner-password-123!");
  await wizardStep(page, 3, "ai");
  await page.getByRole("button", { name: "保存并测试新配置" }).click();
  await expect(page.getByText("连接成功", { exact: true })).toBeVisible();
  expect(sequence).toEqual(["save", "check"]);
  expect(saved).toMatchObject({ baseUrl: "https://new.example/v1", model: "vendor/reasoning-model", generationOptions: { requestTimeoutMs: 150000, maxAttempts: 4, temperature: null, topP: 0.8, tokenLimitParameter: "max_completion_tokens", responseFormat: "json_object" } });
  await expect(page.getByLabel("API Key", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("请求超时（秒）")).toHaveValue("150");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("configurable-ai.png"), fullPage: true });
  rejectNextCheck = true;
  await wizardStep(page, 0, "ai");
  await page.getByLabel("AI Base URL").fill("https://third.example/v1");
  await page.getByLabel("API Key", { exact: true }).fill("third-test-secret-key");
  await wizardStep(page, 3, "ai");
  await page.getByLabel("当前 Owner 密码").fill("Current-owner-password-123!");
  await wizardStep(page, 3, "ai");
  await page.getByRole("button", { name: "保存并测试新配置" }).click();
  await expect(page.getByRole("status").filter({ hasText: "配置已保存，连接测试未完成" })).toBeVisible();
  await expect(page.getByLabel("AI Base URL")).toHaveValue("https://third.example/v1");
  await expect(page.getByLabel("当前 Owner 密码")).toHaveValue("");
});

async function loginForResilience(page: Page, path: string) {
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("owner@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "林知夏，今天好" })).toBeVisible();
  await page.goto(path);
}

test("resilience: blocked preference storage never blanks the workspace", async ({ page }) => {
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => { throw new DOMException("blocked", "SecurityError"); };
    Storage.prototype.setItem = () => { throw new DOMException("blocked", "QuotaExceededError"); };
  });
  await mockAuthenticatedWorkspace(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await loginForResilience(page, "/work");
  await expect(page.getByRole("heading", { name: "工作记录", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "外观设置" }).click();
  await page.getByRole("button", { name: "深色", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(errors).toEqual([]);
});

test("resilience: failed analytics can be retried without pretending to be an empty result", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let fail = true;
  await page.route("**/api/analytics/summary?**", (route) => fail
    ? route.fulfill({ status: 403, json: { error: "forbidden", message: "测试暂时无法读取分析" } })
    : route.fallback());
  await loginForResilience(page, "/analytics");
  await expect(page.getByRole("alert")).toContainText("测试暂时无法读取分析");
  await expect(page.getByRole("img", { name: "每日净工时趋势图" })).toHaveCount(0);
  fail = false;
  await page.getByRole("button", { name: "重新加载", exact: true }).click();
  await expect(page.getByRole("img", { name: "每日净工时趋势图" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("resilience: all chart families expose data, export PNG and recover from denied fullscreen", async ({ page }, testInfo) => {
  await mockAuthenticatedWorkspace(page);
  await page.addInitScript(() => {
    Element.prototype.requestFullscreen = () => Promise.reject(new DOMException("unsupported", "NotSupportedError"));
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await loginForResilience(page, "/analytics");
  const names = ["每日净工时趋势图", "项目投入分布图", "24 小时工作节奏图", "工作记录日历热力图", "审核状态分布图", "记录到计薪漏斗图", "事实与未来工时预测带", "项目工作类型与审核流向桑基图", "项目与工作类型旭日图", "成员工作量分布图", "项目工时与加权进度图", "异常记录类别图"];
  for (const name of names) {
    const summary = page.getByText(`查看${name}数据`, { exact: true });
    await summary.click();
    const table = page.getByRole("region", { name: `${name}数据表`, exact: true });
    await expect(table).toBeVisible();
    expect(await table.locator("tbody tr").count()).toBeGreaterThan(0);
    await summary.click();
  }
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载每日净工时趋势图图片" }).click();
  expect((await downloadEvent).suggestedFilename()).toBe("每日净工时趋势图.png");
  const enter = page.getByRole("button", { name: "全屏查看每日净工时趋势图" });
  await enter.click();
  const expanded = page.getByRole("dialog", { name: "每日净工时趋势图", exact: true });
  await expect(expanded).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "全局导航", exact: true })).toHaveCount(0);
  const box = await expanded.boundingBox();
  expect(box?.width).toBe(page.viewportSize()!.width);
  expect(await expanded.evaluate((element) => [[8, 8], [innerWidth - 8, 8], [8, innerHeight - 8], [innerWidth / 2, innerHeight / 2]]
    .every(([x, y]) => element.contains(document.elementFromPoint(x!, y!))))).toBe(true);
  await expanded.getByRole("button", { name: "退出全屏每日净工时趋势图" }).focus();
  await page.keyboard.press("Tab");
  const dataSummary = expanded.locator("summary");
  await expect(dataSummary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(expanded.getByRole("region", { name: "每日净工时趋势图数据表" })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.screenshot({ path: testInfo.outputPath("chart-fullscreen-recovery.png") });
  await page.keyboard.press("Escape");
  await expect(expanded).toHaveCount(0);
  await expect(enter).toBeFocused();
  expect(errors).toEqual([]);
});

for (const capability of ["disabled", "resolved-without-entering"] as const) {
  test(`resilience: chart fullscreen recovers when the native API is ${capability}`, async ({ page }) => {
    await mockAuthenticatedWorkspace(page);
    await page.addInitScript((mode) => {
      Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: mode !== "disabled" });
      Element.prototype.requestFullscreen = () => {
        document.documentElement.dataset.fullscreenRequested = "true";
        return Promise.resolve();
      };
    }, capability);
    await loginForResilience(page, "/analytics");
    const enter = page.getByRole("button", { name: "全屏查看每日净工时趋势图", exact: true });
    await enter.click();
    const dialog = page.getByRole("dialog", { name: "每日净工时趋势图", exact: true });
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.fullscreenRequested === "true")).toBe(capability !== "disabled");
    expect(await dialog.evaluate((element) => element.getBoundingClientRect().width / innerWidth)).toBeGreaterThan(0.95);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(enter).toBeFocused();
    await expect(enter).toBeEnabled();
  });
}

test("resilience: global search traps keyboard focus and restores its opener", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  await loginForResilience(page, "/work");
  // Authentication resolves after navigation. Only inspect the layout once
  // the target workspace has mounted, including on a cold mobile load.
  await expect(page.getByRole("heading", { name: "工作记录", exact: true })).toBeVisible();
  const menu = page.getByRole("button", { name: "打开导航", exact: true });
  const mobile = await menu.isVisible();
  if (mobile) await menu.click();
  const opener = page.getByRole("button", { name: /搜索工作台/ });
  await expect(opener).toBeInViewport();
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "全局导航" });
  await expect(page.getByRole("combobox", { name: "搜索工作台" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("combobox", { name: "搜索工作台" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  // A translated drawer can be "visible" to the DOM but entirely off screen.
  const returnTarget = mobile ? menu : opener;
  await expect(returnTarget).toBeFocused();
  await expect(returnTarget).toBeInViewport();
  if (mobile) {
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(opener).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 840 });
    await expect(opener).toBeInViewport();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(opener).toHaveCount(0);
  }
});

test("resilience: sending an AI turn preserves edits and drafts in another conversation", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let release!: () => void;
  const waitForReply = new Promise<void>((resolve) => { release = resolve; });
  let sent = false;
  await page.route("**/api/ai/reports", async (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { items: [] } });
    sent = true;
    await waitForReply;
    return route.fulfill({ status: 202, json: { job: { id: "00000000-0000-4000-8000-000000000881" } } });
  });
  await loginForResilience(page, "/ai");
  const question = page.getByRole("textbox", { name: "向 AI 提问", exact: true });
  await question.fill("第一轮的问题");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => sent).toBe(true);
  await question.fill("第一对话里继续写的新草稿");
  // Native input can already be in flight when the router commits. The
  // transcript may reset but the keyboard's target must survive the switch.
  const editor = await question.evaluateHandle((node) => node);
  await page.getByRole("button", { name: "新建对话", exact: true }).click();
  await question.fill("第二对话尚未发送的草稿");
  release();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await expect(question).toHaveValue("第二对话尚未发送的草稿");
  expect(await question.evaluate((node, original) => node === original, editor)).toBe(true);
  await page.goBack();
  await expect(question).toHaveValue("第一对话里继续写的新草稿");
  await page.goForward();
  await expect(question).toHaveValue("第二对话尚未发送的草稿");
  await editor.dispose();
});

test("resilience: page Copilot keeps text typed while a previous request is submitting", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let sent = false;
  await page.route("**/api/ai/reports", async (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { items: [] } });
    sent = true; await pending;
    return route.fulfill({ status: 202, json: { job: { id: "00000000-0000-4000-8000-000000000882" } } });
  });
  await loginForResilience(page, "/work");
  await page.getByRole("button", { name: "打开 AI 上下文" }).click();
  const input = page.getByRole("textbox", { name: "向页面 AI 提问" });
  await input.fill("先回答的页面问题");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => sent).toBe(true);
  await input.fill("继续编辑的页面问题");
  release();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await expect(input).toHaveValue("继续编辑的页面问题");
});

test("resilience: failed AI history is not shown as an empty history and has a reload action", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let fail = true;
  await page.route("**/api/ai/reports", (route) => fail
    ? route.fulfill({ status: 403, json: { message: "暂时无法读取报告历史" } })
    : route.fulfill({ json: { items: [] } }));
  await loginForResilience(page, "/ai");
  await expect(page.getByRole("alert")).toContainText("暂时无法读取报告历史");
  await expect(page.getByText("还没有报告。生成后会在这里保留历史与来源数量。", { exact: true })).toHaveCount(0);
  fail = false;
  await page.getByRole("button", { name: "重新加载", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "向 AI 提问", exact: true })).toBeVisible();
});

test("resilience: interrupted timer writes remain visible and replay the same event for the same account", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let disconnected = true;
  const received: Array<{ id: string; membership: string | undefined }> = [];
  await page.route("**/api/timer/start", (route) => {
    received.push({ id: route.request().postDataJSON().eventId, membership: route.request().headers()["x-workbench-membership"] });
    return disconnected ? route.abort("connectionfailed") : route.fulfill({ status: 201, json: { timer: { id: "00000000-0000-4000-8000-000000000883", status: "running" } } });
  });
  await loginForResilience(page, "/work");
  await page.getByLabel("准备做什么").fill("验证可恢复计时");
  await page.getByRole("button", { name: "开始计时", exact: true }).click();
  await expect(page.getByText("1 项计时操作待同步", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "开始计时", exact: true })).toBeDisabled();
  disconnected = false;
  await page.getByRole("button", { name: "重试同步", exact: true }).click();
  await expect(page.getByText("1 项计时操作待同步", { exact: true })).toHaveCount(0);
  expect(received).toHaveLength(2);
  expect(received[0]).toEqual(received[1]);
  expect(received[0]?.membership).toBe("00000000-0000-4000-8000-000000000002");
});

test("resilience: a conflicting offline timer can be reviewed and discarded only after confirmation", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let offline = true;
  await page.route("**/api/timer/start", (route) => offline ? route.abort("connectionfailed") : route.fulfill({ status: 409, json: { error: "timer_conflict", message: "计时器已在另一台设备更新" } }));
  await loginForResilience(page, "/work");
  await page.getByLabel("准备做什么").fill("需要核对的本机计时");
  await page.getByRole("button", { name: "开始计时", exact: true }).click();
  await expect(page.getByText("1 项计时操作待同步", { exact: true })).toBeVisible();
  offline = false;
  await page.getByRole("button", { name: "重试同步", exact: true }).click();
  await expect(page.getByText("计时器已在另一台设备更新", { exact: true })).toBeVisible();
  await page.getByText("查看并处理待同步操作", { exact: true }).click();
  await expect(page.locator(".offline-timer-status")).toContainText("需要核对的本机计时");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "放弃这些本机操作", exact: true }).click();
  await expect(page.getByText("1 项计时操作待同步", { exact: true })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "放弃这些本机操作", exact: true }).click();
  await expect(page.getByText("1 项计时操作待同步", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "开始计时", exact: true })).toBeEnabled();
});

test("resilience: unowned and other-account timer events never replay in the current account", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  const received: string[] = [];
  await page.route("**/api/timer/start", (route) => { received.push(route.request().postDataJSON().eventId); return route.fulfill({ status: 201, json: { timer: null } }); });
  await loginForResilience(page, "/work");
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("workbench-offline-v1", 1);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("timer-events", "readwrite");
      const store = tx.objectStore("timer-events");
      for (const membershipId of [undefined, "other-account", "00000000-0000-4000-8000-000000000002"]) {
        const id = membershipId ?? "legacy";
        store.put({ id, membershipId, path: "/api/timer/start", body: { eventId: id }, queuedAt: new Date().toISOString() });
      }
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
  await page.reload();
  await expect.poll(() => received).toEqual(["00000000-0000-4000-8000-000000000002"]);
  await expect(page.getByRole("heading", { name: "工作记录", exact: true })).toBeVisible();
});

for (const scenario of [
  { path: "/work", api: "**/api/work-sessions?**", empty: "还没有工时记录" },
  { path: "/projects", api: "**/api/projects/catalog", empty: "暂无项目" },
  { path: "/approvals", api: "**/api/approvals?**", empty: "没有待处理审批" },
]) {
  test(`resilience: ${scenario.path} distinguishes a failed read from no records`, async ({ page }) => {
    await mockAuthenticatedWorkspace(page);
    let fail = true;
    await page.route(scenario.api, (route) => fail ? route.fulfill({ status: 403, json: { message: "读取失败，请重试核对" } }) : route.fallback());
    await loginForResilience(page, scenario.path);
    await expect(page.getByRole("alert").filter({ hasText: "读取失败，请重试核对" }).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: scenario.empty, exact: true })).toHaveCount(0);
    fail = false;
    try {
      await page.getByRole("button", { name: "重新加载", exact: true }).first().click({ timeout: 5_000 });
    } catch (error) {
      // Reconnect can already recover the read while Playwright scrolls to the
      // retry control. Only accept that race when the original error is gone.
      if (await page.getByRole("alert").filter({ hasText: "读取失败，请重试核对" }).count()) throw error;
    }
    await expect(page.getByRole("alert").filter({ hasText: "读取失败，请重试核对" })).toHaveCount(0);
  });
}

test("resilience: local work prefills are isolated across account switches", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  await loginForResilience(page, "/work");
  await page.getByRole("button", { name: "手工录入", exact: true }).click();
  await wizardStep(page, 1, "work");
  await page.getByLabel(/^工作内容/).fill("只属于第一账号的本机草稿");
  await openBackupTools(page);
  await page.getByRole("button", { name: "本机保存预填写", exact: true }).click();
  const original = await page.evaluate(async () => (await fetch("/api/me")).json());
  await page.route("**/api/me", (route) => route.fulfill({ json: { ...original, user: { ...original.user, membershipId: "00000000-0000-4000-8000-000000000777" } } }));
  await page.reload();
  await page.getByRole("button", { name: "手工录入", exact: true }).click();
  await openBackupTools(page);
  await page.getByRole("button", { name: "恢复预填写", exact: true }).click();
  await expect(page.getByLabel(/^工作内容/)).toHaveValue("");
  expect(await page.evaluate(() => localStorage.getItem("workbench:manual-work-prefill:v2:00000000-0000-4000-8000-000000000002"))).toContain("只属于第一账号的本机草稿");
});

test("resilience: an invalid export can be retried without downloading an error page", async ({ page }) => {
  await mockAuthenticatedWorkspace(page, { canExport: true });
  await page.route("**/api/exports/capabilities", (route) => route.fulfill({ json: { available: false, formats: ["csv", "json"], retentionHours: 24 } }));
  await page.route("**/api/exports", (route) => route.fulfill({ json: { items: [] } }));
  let failed = true;
  await page.route("**/api/exports/work-sessions.csv?**", (route) => route.fulfill(failed
    ? { contentType: "text/html", body: "<html>Gateway returned the wrong page</html>" }
    : { contentType: "text/csv", body: "日期,工时\n2026-09-21,2\n" }));
  const downloads: string[] = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  await loginForResilience(page, "/analytics");
  await page.getByRole("button", { name: "直接导出", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "有效的导出文件" })).toBeVisible();
  expect(downloads).toEqual([]);
  failed = false;
  await page.getByRole("button", { name: "直接导出", exact: true }).click();
  await expect.poll(() => downloads.length).toBe(1);
  expect(downloads[0]).toMatch(/^工作记录-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/);
  await expect(page.getByRole("status").filter({ hasText: "已生成导出文件" })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "有效的导出文件" })).toHaveCount(0);
});

test("resilience: a render failure shows recovery controls and recovers after refreshing", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let malformed = true;
  await page.route("**/api/projects/catalog", (route) => malformed ? route.fulfill({ json: { items: [null] } }) : route.fallback());
  await loginForResilience(page, "/projects");
  await expect(page.getByRole("heading", { name: "当前页面暂时无法显示" })).toBeVisible();
  malformed = false;
  await page.getByRole("button", { name: "刷新工作台", exact: true }).click();
  await expect(page.getByRole("heading", { name: "当前页面暂时无法显示" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "项目", exact: true })).toBeVisible();
});

test("resilience: analytics advances at organization midnight and keeps whole DST calendar days", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-03-09T03:59:00.000Z"));
  await mockAuthenticatedWorkspace(page);
  await loginForResilience(page, "/work");
  const original = await page.evaluate(async () => (await fetch("/api/me")).json());
  await page.route("**/api/me", (route) => route.fulfill({ json: { ...original, user: { ...original.user, timezone: "America/New_York" } } }));
  const ranges: URL[] = [];
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/analytics/summary") ranges.push(new URL(request.url())); });
  await page.goto("/analytics");
  await expect.poll(() => ranges.at(-1)?.searchParams.get("to")).toBe("2026-03-09T04:00:00.000Z");
  const initial = ranges.at(-1)!;
  expect((Date.parse(initial.searchParams.get("to")!) - Date.parse(initial.searchParams.get("from")!)) / 3_600_000).toBe(30 * 24 - 1);
  await page.clock.setFixedTime(new Date("2026-03-09T04:01:00.000Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => ranges.at(-1)?.searchParams.get("to")).toBe("2026-03-10T04:00:00.000Z");
});

for (const logoutStatus of [204, 401]) {
  test(`resilience: failed logout stays recoverable and completes on ${logoutStatus}`, async ({ page }) => {
    await mockAuthenticatedWorkspace(page);
    let attempts = 0;
    await page.route("**/api/auth/logout", async (route) => {
      attempts += 1;
      if (attempts === 1) return route.fulfill({ status: 503, json: { message: "会话服务暂时不可用" } });
      if (logoutStatus === 204) return route.fallback();
      return route.fulfill({ status: 401, json: { error: "unauthorized" } });
    });
    await loginForResilience(page, "/work");
    // page.goto resolves before the asynchronous session has mounted the shell.
    // Wait for the page before deciding whether its mobile drawer is available.
    await expect(page.getByRole("heading", { name: "工作记录", exact: true })).toBeVisible();
    const openNavigation = page.getByRole("button", { name: "打开导航", exact: true });
    if (await openNavigation.isVisible()) await openNavigation.click();
    await page.getByRole("button", { name: "退出登录", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("尚未确认退出成功");
    await expect(page).toHaveURL(/\/work$/);
    expect(attempts).toBe(1);
    await page.getByRole("button", { name: "重试退出", exact: true }).click();
    await expect(page.getByRole("button", { name: "登录", exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
    expect(attempts).toBe(2);
  });
}

test("resilience: notification read and write failures retain recovery controls and accurate state", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let failRead = true;
  let failWrite = true;
  const item = { id: "notification-resilience", title: "待处理事项", body: "请查看这条通知", severity: "info", actionUrl: null, createdAt: "2026-09-21T01:00:00Z", readAt: null as string | null };
  await page.route("**/api/notifications", (route) => failRead
    ? route.fulfill({ status: 403, json: { message: "暂时无法读取通知" } })
    : route.fulfill({ json: { items: [item] } }));
  await page.route(`**/api/notifications/${item.id}/read`, (route) => {
    if (failWrite) return route.fulfill({ status: 503, json: { message: "通知更新失败" } });
    item.readAt = "2026-09-21T02:00:00Z";
    return route.fulfill({ json: { notification: item } });
  });
  await loginForResilience(page, "/work");
  await page.getByRole("button", { name: "通知", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("暂时无法读取通知");
  await expect(page.getByText("暂无通知。", { exact: true })).toHaveCount(0);
  await expect(page.getByText("未读数待确认", { exact: true })).toBeVisible();
  failRead = false;
  await page.getByRole("button", { name: "重新加载通知", exact: true }).click();
  await expect(page.getByText("1 条未读", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "标已读", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("通知状态未能更新");
  await expect(page.getByText("1 条未读", { exact: true })).toBeVisible();
  failWrite = false;
  await page.getByRole("button", { name: "标已读", exact: true }).click();
  await expect(page.getByText("0 条未读", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "标未读", exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("resilience: a late AI report creation does not replace the conversation opened meanwhile", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let sent = false;
  await page.route("**/api/ai/reports", async (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { items: [] } });
    sent = true;
    await pending;
    return route.fulfill({ status: 202, json: { job: { id: "late-report" } } });
  });
  await loginForResilience(page, "/ai/compose");
  await page.getByRole("button", { name: "生成所选洞察", exact: true }).click();
  await expect.poll(() => sent).toBe(true);
  await page.getByRole("navigation", { name: "AI 工作区导航" }).getByRole("link", { name: "对话", exact: true }).click();
  await page.getByRole("button", { name: "新建对话", exact: true }).click();
  const conversationUrl = page.url();
  await page.getByRole("textbox", { name: "向 AI 提问", exact: true }).fill("新对话中的草稿");
  release();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await expect(page).toHaveURL(conversationUrl);
  await expect(page.getByRole("textbox", { name: "向 AI 提问", exact: true })).toHaveValue("新对话中的草稿");
});

test("resilience: work dates remain editable when cleared and new segments use organization wall time", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/evidence/capabilities", (route) => route.fulfill({ json: { fileUploads: { available: false, maxBytes: 1024 }, references: { text: true, url: true } } }));
  await page.route("**/api/work-sessions/project-node-recommendations?**", (route) => route.fulfill({ json: { items: [] } }));
  await loginForResilience(page, "/work");
  const original = await page.evaluate(async () => (await fetch("/api/me")).json());
  await page.route("**/api/me", (route) => route.fulfill({ json: { ...original, user: { ...original.user, timezone: "Pacific/Honolulu" } } }));
  await page.reload();
  await page.getByRole("button", { name: "手工录入", exact: true }).click();
  await wizardStep(page, 1);
  const content = page.getByLabel("工作内容", { exact: true });
  await content.fill("日期修改时保留的工作说明");
  await wizardStep(page, 0, "work");
  await page.getByLabel("结束时间", { exact: true }).fill("");
  await expect(content).toHaveValue("日期修改时保留的工作说明");
  await expect(page.getByText("请填写有效的结束时间；不完整或在组织时区中不存在的时间不会被当作计划或真实工时。", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "添加一段", exact: true, includeHidden: true })).toBeDisabled();
  await wizardStep(page, 0, "work");
  await page.getByLabel("开始时间", { exact: true }).fill("2026-09-21T10:00");
  await wizardStep(page, 0, "work");
  await page.getByLabel("结束时间", { exact: true }).fill("2026-09-21T11:00");
  await wizardStep(page, 2);
  await page.getByRole("button", { name: "添加一段", exact: true }).click();
  await expect(page.getByLabel("开始", { exact: true })).toHaveValue("2026-09-21T11:00");
  await expect(page.getByLabel("结束", { exact: true })).toHaveValue("2026-09-21T12:00");
  await page.getByLabel("结束", { exact: true }).fill("");
  await expect(page.getByText("时间待完善", { exact: true })).toBeVisible();
  await expect(content).toHaveValue("日期修改时保留的工作说明");
  await expect(page.getByRole("heading", { name: "当前页面暂时无法显示" })).toHaveCount(0);
});

test("resilience: pending work saves lock the submitted editor and failures preserve the draft", async ({ page }) => {
  await mockAuthenticatedWorkspace(page);
  await page.route("**/api/evidence/capabilities", (route) => route.fulfill({ json: { fileUploads: { available: false, maxBytes: 1024 }, references: { text: true, url: true } } }));
  await page.route("**/api/work-sessions/project-node-recommendations?**", (route) => route.fulfill({ json: { items: [] } }));
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let sent = false;
  await page.route("**/api/work-plans", async (route) => {
    sent = true;
    await pending;
    return route.fulfill({ status: 503, json: { message: "计划保存暂时不可用" } });
  });
  await loginForResilience(page, "/work");
  await page.getByRole("button", { name: "手工录入", exact: true }).click();
  await wizardStep(page, 1);
  const content = page.getByLabel("工作内容", { exact: true });
  await content.fill("保存失败也必须保留的计划草稿");
  await wizardStep(page, 0, "work");
  await page.getByLabel("开始时间", { exact: true }).fill("2026-10-01T09:00");
  await wizardStep(page, 0, "work");
  await page.getByLabel("结束时间", { exact: true }).fill("2026-10-01T10:00");
  await wizardStep(page, 4);
  await page.getByRole("button", { name: "保存云端计划", exact: true }).click();
  await expect.poll(() => sent).toBe(true);
  await expect(content).toBeDisabled();
  await expect(page.getByRole("button", { name: "关闭补录一段真实工作", exact: true })).toBeDisabled();
  release();
  await expect(page.getByRole("dialog", { name: "补录一段真实工作" }).getByRole("alert")).toContainText("计划保存暂时不可用");
  await expect(content).toBeEnabled();
  await expect(content).toHaveValue("保存失败也必须保留的计划草稿");
});

test("password recovery sends a six-digit email code and confirms a new password", async ({ page }) => {
  const email = "member@example.test", password = "Local!Reset-Verified35";
  await page.route("**/api/auth/csrf", (route) => route.fulfill({ json: { csrfToken: "test-csrf-token" } }));
  await page.route("**/api/me", (route) => route.fulfill({ status: 401, json: { error: "unauthorized" } }));
  await page.route("**/api/auth/password-reset/email-code", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ email });
    await route.fulfill({ status: 202, json: { accepted: true } });
  });
  await page.route("**/api/auth/password-reset/confirm-code", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ email, password, code: "012345" });
    await route.fulfill({ json: { reset: true } });
  });
  await page.goto("/login");
  await page.getByRole("link", { name: "忘记密码？" }).click();
  await expect(page.getByRole("heading", { name: "重置密码", exact: true })).toBeVisible();
  await page.getByLabel("邮箱或手机号", { exact: true }).and(page.locator('input[name="identifier"]')).fill(email);
  await page.getByRole("button", { name: "发送验证码", exact: true }).click();
  await expect(page.getByRole("button", { name: /秒后可重发/ })).toBeDisabled();
  await page.getByPlaceholder("6 位数字").fill("012345");
  await page.locator('input[name="new-password"]').fill(password);
  await page.locator('input[name="confirm"]').fill(password + "1");
  await page.getByRole("button", { name: "确认重置密码" }).click();
  await expect(page.getByText("两次输入的密码不一致。")).toBeVisible();
  await page.locator('input[name="confirm"]').fill(password);
  await page.getByRole("button", { name: "确认重置密码" }).click();
  await expect(page.getByRole("heading", { name: "密码已重置" })).toBeVisible();
  await expect(page.getByRole("link", { name: "返回登录" })).toHaveAttribute("href", "/login");
  expect(page.url()).not.toContain("012345");
});

test("payroll glass tabs keep the dock, hit targets and labels stationary through touch and drag", async ({ page }, info) => {
  test.skip(!info.project.name.startsWith("mobile"));
  await mockAuthenticatedWorkspace(page, { isOwner: false, canConfigurePayroll: false });
  await page.route("**/api/payroll/me", (route) => route.fulfill({ json: { items: [], currentPlan: null, livePreview: null } }));
  await page.setViewportSize({ width: 422, height: 889 });
  await page.goto("/login");
  await page.getByLabel("邮箱或手机号").fill("employee@example.test");
  await page.getByLabel("密码").fill("ChangeMe-OnlyForLocalDev-123!");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  const dock = page.getByRole("navigation", { name: "移动端主导航" });
  const salary = dock.getByRole("link", { name: "薪资", exact: true });
  await salary.tap();
  const tabs = page.getByRole("navigation", { name: "个人薪资导航" });
  await expect(tabs).toBeVisible();
  const first = tabs.getByRole("link", { name: "本月薪资" });
  const hours = tabs.getByRole("link", { name: "工时明细" });
  await first.tap();
  const geometry = () => page.evaluate(() =>
    [...document.querySelectorAll(".app-mobile-nav,.workspace-section-nav")].flatMap(rail =>
      [rail, ...rail.querySelectorAll("a, svg, .workspace-selection-label")].flatMap(el => {
        const r = el.getBoundingClientRect();
        return [r.x, r.y, r.width, r.height];
      })));
  const baseline = await geometry();
  const delta = async () => Math.max(...(await geometry()).map((v,i) => Math.abs(v - baseline[i]!)));
  const snapshot = () => page.evaluate(() =>
    [...document.querySelectorAll(".app-mobile-nav a, .workspace-section-nav a")].filter(el =>
      el.matches(":focus, [aria-current=page]")).map(el => {
        const css = getComputedStyle(el);
        return { label: el.textContent, outline: css.outlineWidth, style: css.outlineStyle, border: css.borderWidth, shadow: css.boxShadow };
      }));
  await expect.poll(() => tabs.evaluate(n => Number(n.style.getPropertyValue("--lift")))).toBe(0);
  const afterTap = await snapshot();
  await page.screenshot({ path: info.outputPath("payroll-tap.png"), scale: "css" });
  const a = (await first.boundingBox())!, b = (await hours.boundingBox())!;
  await page.mouse.move(a.x+a.width/2, a.y+a.height/2);
  await page.mouse.down();
  await page.mouse.move(b.x+b.width/2, b.y+b.height/2, { steps: 10 });
  await expect(hours).toHaveAttribute("data-preview","true");
  const duringDrag = await delta();
  await page.mouse.up();
  await expect(hours).toHaveAttribute("aria-current","page");
  await page.screenshot({ path: info.outputPath("payroll-drag.png"), scale: "css" });
  expect.soft(afterTap.filter(s => s.outline !== "0px" || s.border !== "0px" || s.shadow !== "none")).toEqual([]);
  await info.attach("max-drift", {body: JSON.stringify({ duringDrag, after: await delta(), afterTap }), contentType: "application/json"});
  expect.soft(duringDrag).toBeLessThanOrEqual(.5);
  await expect.poll(delta).toBeLessThanOrEqual(.5);
  await first.tap();
  await hours.tap();
  await first.tap();
  await expect(first).toHaveAttribute("aria-current","page");
  await expect(salary).toHaveAttribute("aria-current","page");
  await expect.poll(delta).toBeLessThanOrEqual(.5);
  await first.press("ArrowRight");
  const keyboardTab = tabs.getByRole("link", {name:"计算依据"});
  await expect(keyboardTab).toBeFocused();
  await expect(keyboardTab).toHaveCSS("outline-width", "0px");
  await expect(keyboardTab).toHaveCSS("background-image", /linear-gradient/);
  await expect(page).toHaveURL(/\/payroll$/);
  for (const width of [360, 390, 424]) {
    await page.setViewportSize({width, height: 889});
    await hours.tap();
    await expect(hours).toHaveAttribute("aria-current", "page");
    await expect.poll(async () => (await snapshot()).every(item => item.outline === "0px" && item.shadow === "none")).toBe(true);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expect.poll(() => tabs.evaluate(n => Number(n.style.getPropertyValue("--lift")))).toBe(0);
    await page.screenshot({path:info.outputPath("salary-"+width+".png"), scale:"css"});
  }
});
