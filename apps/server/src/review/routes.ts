import { memberUsage } from "./member-usage.js";
import { reviewFocus } from "./review-focus.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ServerConfig } from "../config.js";
import { deploymentHosts, MaterialUnavailable, parseFile, readMaterial } from "./evidence.js";
import { tencentConfigured } from "./tencent-docs.js";
import { githubStatus, resolveBindings, privateRepositories, verifyCompanyRepository } from "./company-github.js";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import { and, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  aiConversations as chats,
  aiJobs,
  approvalRequests,
  auditLogs,
  notifications,
  organizationOwners,
  projects,
  projectMembers,
  orgMemberships,
  reimbursementRequests,
  reviewCases as cases,
  reviewPolicies,
  reviewTemplateVersions as versions,
  reviewPresence,
  reviewUsage,
  users,
  workSessions,
} from "@workbench/db/schema";
import { convertCurrency, exchangeQuote, ExchangeUnavailable } from "./exchange.js";
import { referenceCurrencies, validCurrencyAmount, reviewPolicySchema, reviewTemplates, type ReviewNotice } from "@workbench/shared";
import { workReviewScope } from "../work/review-scope.js";
import { lockPayrollInputs } from "../payroll/input-lock.js";
import { canReviewReimbursements } from "../payroll/reimbursements.js";
import { notice, policyFor, ReviewConflict, validateResolution } from "./lifecycle.js";
import { registerPlanning, remindUpcomingActions } from "./planning.js";
import type { AuthContext } from "../auth/service.js";

const forbidden = () => Object.assign(new Error("没有该范围的访问权限。"), { statusCode: 403 });
function team(a: AuthContext) {
  return a.grants.some((g) => g.permission === "ai.team_analysis" && g.scopeKind === "organization");
}
export function registerReviewRoutes(
  app: FastifyInstance,
  db: Database,
  authenticate: preHandlerHookHandler,
  config: ServerConfig,
) {
  const write = { preHandler: [app.csrfProtection, authenticate] },
    read = { preHandler: authenticate };
  registerPlanning(app, db, authenticate);
  app.post("/api/review/presence", write, async (req) => {
    const a = req.auth!,
      { device, visible } = z.object({ device: z.uuid(), visible: z.boolean() }).parse(req.body);
    const now = new Date(),
      expires = new Date(+now + (visible ? 90000 : 0));
    await db
      .insert(reviewPresence)
      .values({ device, membershipId: a.membershipId, organizationId: a.organizationId, expires })
      .onConflictDoUpdate({ target: [reviewPresence.membershipId, reviewPresence.device], set: { expires } });
    return { ok: true };
  });
  app.get("/api/review/intake", read, async (req) => {
    const { policy } = await policyFor(db, req.auth!.organizationId);
    const { projectId } = z.object({ projectId: z.uuid().optional() }).parse(req.query);
    const scoped =
      !policy.projectId ||
      (policy.projectId === projectId &&
        !!(
          await db
            .select({ id: projectMembers.id })
            .from(projectMembers)
            .innerJoin(projects, eq(projects.id, projectMembers.projectId))
            .where(
              and(
                eq(projectMembers.projectId, policy.projectId),
                eq(projectMembers.membershipId, req.auth!.membershipId),
                isNull(projectMembers.leftAt),
                eq(projects.organizationId, req.auth!.organizationId),
                isNull(projects.archivedAt),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1)
        )[0]);
    const active = policy.mode !== "off" && scoped;
    return {
      contentReview: active,
      delayMinutes: active ? policy.delayMinutes : null,
      continuousHours: policy.continuousHours,
      workReviewMinutes: policy.workReviewMinutes,
      requireResult: active && policy.requireResult,
      external: active && policy.external,
    };
  });
  const scenarioParams = z.object({
    scenario: z.enum(Object.keys(reviewTemplates) as [ReviewNotice, ...ReviewNotice[]]),
  });
  const copyText = (limit: number) =>
    z
      .string()
      .trim()
      .min(1)
      .max(limit)
      .refine(
        (t) => !/(?:https?:|www\.|[<>@]|\bsk-[\w-]{12,}|[\u202a-\u202e\u2066-\u2069])/i.test(t),
        "请使用纯文字，原单链接由系统添加。",
      );
  const copySchema = z
    .object({
      revision: z.int32().nonnegative(),
      title: copyText(64).refine((t) => !/[\r\n]/.test(t), "标题只能写一行。"),
      body: copyText(600),
    })
    .strict();
  app.get("/api/review/templates/:scenario", read, async (req) => {
    const a = req.auth!;
    if (!a.isOwner) throw forbidden();
    const { scenario } = scenarioParams.parse(req.params);
    const items = await db
      .select({
        title: versions.title,
        body: versions.body,
        revision: versions.revision,
        createdAt: versions.createdAt,
      })
      .from(versions)
      .where(and(eq(versions.organizationId, a.organizationId), eq(versions.scenario, scenario)))
      .orderBy(desc(versions.revision))
      .limit(21);
    return { scenario, items };
  });
  app.put("/api/review/templates/:scenario", write, async (req) => {
    const a = req.auth!;
    if (!a.isOwner) throw forbidden();
    const { scenario } = scenarioParams.parse(req.params);
    const checked = copySchema.safeParse(req.body);
    if (!checked.success)
      throw Object.assign(new Error("请填写有效的标题和建议。只允许纯文字，无需填写链接或邮箱地址。"), {
        statusCode: 400,
      });
    const { revision, title, body } = checked.data;
    return db.transaction(async (tx) => {
      const [owner] = await tx
        .select()
        .from(organizationOwners)
        .where(
          and(
            eq(organizationOwners.organizationId, a.organizationId),
            eq(organizationOwners.membershipId, a.membershipId),
          ),
        )
        .for("update");
      if (!owner) throw forbidden();
      const [prior] = await tx
        .select()
        .from(versions)
        .where(and(eq(versions.organizationId, a.organizationId), eq(versions.scenario, scenario)))
        .orderBy(desc(versions.revision))
        .limit(1);
      if (revision !== (prior?.revision ?? 0)) throw new ReviewConflict("模板已更新，请加载最新版再核对。");
      if (prior && prior.title === title && prior.body === body) return { revision };
      const [saved] = await tx
        .insert(versions)
        .values({
          organizationId: a.organizationId,
          membershipId: a.membershipId,
          scenario,
          revision: revision + 1,
          title,
          body,
        })
        .returning();
      await tx.insert(auditLogs).values({
        organizationId: a.organizationId,
        actorMembershipId: a.membershipId,
        action: "review.template",
        entityType: "organization",
        entityId: a.organizationId,
        before: { scenario, revision },
        after: { scenario, revision: revision + 1, id: saved!.id },
      });
      return { revision: revision + 1 };
    });
  });
  app.get("/api/review/policy", read, async (req) => {
    const a = req.auth!;
    if (!a.isOwner) throw forbidden();
    const current = await policyFor(db, a.organizationId);
    const [cost] = await db
      .select({
        tokens: sql<number>`coalesce(sum(coalesce(input+output,reserved)),0)::bigint`,
        calls: sql<number>`count(*)::int`,
        unknown: sql<number>`count(*) filter(where input is null or output is null)::int`,
      })
      .from(reviewUsage)
      .where(
        and(
          eq(reviewUsage.organizationId, a.organizationId),
          isNull(reviewUsage.jobId),
          sql`created_at >= now() - interval '31 days'`,
        ),
      );
    const results = await db
      .select({ state: cases.state, decision: cases.decision, count: sql<number>`count(*)::int` })
      .from(cases)
      .where(and(eq(cases.organizationId, a.organizationId), eq(cases.generation, current.generation)))
      .groupBy(cases.state, cases.decision);
    const revisions = await db
      .select({
        generation: reviewPolicies.generation,
        createdAt: reviewPolicies.createdAt,
        policy: reviewPolicies.policy,
      })
      .from(reviewPolicies)
      .where(eq(reviewPolicies.organizationId, a.organizationId))
      .orderBy(desc(reviewPolicies.generation))
      .limit(21);
    const github = githubStatus(a.organizationId, current.policy.githubBindings);
    // Only the owner can read this endpoint. Match by membership, never by display name.
    const mapping = github.configured && github.serverRepository && github.accounts
      ? resolveBindings(a.organizationId, current.policy.githubBindings).find(
          (b) => b.project === a.organizationId && b.repo === github.serverRepository,
        )
      : undefined;
    const linked = mapping && Object.keys(mapping.accounts).length
      ? await db.select({ member: orgMemberships.id, name: users.displayName })
          .from(orgMemberships)
          .innerJoin(users, eq(users.id, orgMemberships.userId))
          .where(and(eq(orgMemberships.organizationId, a.organizationId),
            eq(orgMemberships.status, "active"), inArray(orgMemberships.id, Object.keys(mapping.accounts))))
          .orderBy(users.displayName)
      : [];
    return {
      ...current,
      github: { ...github, linked: linked.map(({ member, name }) => ({
        name, login: mapping!.accounts[member], identityVerified: !!mapping!.accountIds?.[member],
      })) },
      cost,
      results,
      revisions: revisions.slice(1).map(v => ({ ...v, policy: reviewPolicySchema.parse(v.policy) })),
      readers: {
        tencent: await tencentConfigured(a.organizationId),
        file: Boolean(process.env.REVIEW_PYTHON && existsSync(process.env.REVIEW_PYTHON)),
        hosts: deploymentHosts(a.organizationId),
      },
    };
  });
  const githubRoster = async (org: string) => {
    const roster = await db
      .select({ id: projects.id, name: projects.name, member: orgMemberships.id, label: users.displayName })
      .from(projects)
      .innerJoin(projectMembers, and(eq(projectMembers.projectId, projects.id), isNull(projectMembers.leftAt)))
      .innerJoin(
        orgMemberships,
        and(
          eq(orgMemberships.id, projectMembers.membershipId),
          eq(orgMemberships.organizationId, org),
          eq(orgMemberships.status, "active"),
        ),
      )
      .innerJoin(users, and(eq(users.id, orgMemberships.userId), eq(users.status, "active")))
      .where(and(eq(projects.organizationId, org), isNull(projects.archivedAt), isNull(projects.deletedAt)))
      .orderBy(projects.name, users.displayName);
    return roster;
  };
  app.get("/api/review/github/roster", read, async (req) => {
    if (!req.auth!.isOwner) throw forbidden();
    return { items: await githubRoster(req.auth!.organizationId) };
  });
  app.post(
    "/api/review/github/repositories",
    {
      ...write,
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      if (!req.auth!.isOwner) throw forbidden();
      const { installation, page } = z
        .object({
          installation: z.string().regex(/^[1-9]\d{0,15}$/),
          page: z.int().min(1).max(10000).default(1),
        })
        .strict()
        .parse(req.body);
      try {
        return await privateRepositories(req.auth!.organizationId, installation, page);
      } catch (error) {
        return reply
          .code(422)
          .send({
            message:
              error instanceof MaterialUnavailable
                ? error.message
                : "无法读取公司授权列表，请核对安装状态和只读权限。",
          });
      }
    },
  );
  // Owner diagnostics exercise the production readers. No new approval,
  // provider request, evidence cache entry or raw page text is produced.
  app.post(
    "/api/review/check-reader",
    {
      ...write,
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const actor = req.auth!;
      if (!actor.isOwner) throw forbidden();
      const input = z
        .discriminatedUnion("kind", [
          z.object({ kind: z.literal("file") }).strict(),
          z.object({ kind: z.literal("link"), url: z.url().max(2048), projectId: z.uuid().optional() }).strict(),
        ])
        .parse(req.body);
      try {
        if (input.kind === "file") {
          const probe = "文档读取校验 " + randomUUID();
          const parts = await parseFile(Buffer.from(probe));
          if (parts[0]?.text !== probe) throw new MaterialUnavailable("本地读取器返回结果不一致");
          return { message: "文档读取进程已通过文本自检。图片和文档按各自原件逐项核对。" };
        }
        const { policy } = await policyFor(db, actor.organizationId);
        if (!policy.external) throw new MaterialUnavailable("请先在规则中开启核验授权外链并保存。");
        if (policy.projectId && input.projectId && input.projectId !== policy.projectId)
          throw new MaterialUnavailable("该项目不在当前审核范围内");
        const project = input.projectId ?? policy.projectId;
        const result = await readMaterial(
          db,
          config,
          {
            id: randomUUID(),
            organizationId: actor.organizationId,
            kind: "url",
            externalUrl: input.url,
            visibility: "management_only",
            version: 1,
            status: "available",
            sha256: null,
            objectKey: null,
            sizeBytes: null,
            textContent: null,
          },
          project ? [project] : [],
          actor.membershipId,
          true,
          undefined,
          policy.approvedHosts,
          policy.githubBindings,
        );
        if (result.source === "github.com") {
          const facts = JSON.parse(result.parts.at(-1)!.text);
          return {
            message:
              "GitHub 已读取 " +
              String(facts.ref).slice(0, 12) +
              " · " +
              facts.changes.length +
              " 个文件变更摘要 · " +
              facts.checks.length +
              " 项检查" +
              (facts.checks.some((c: string) => c !== "success") ? "，存在未通过或未完成项" : "") +
              (result.weak ? "。仅确认可读，仍需核对身份和证据。" : "。"),
          };
        }
        return {
          message:
            "已读取 " +
            result.source +
            " · " +
            result.parts.length +
            " 处定位 · " +
            result.parts.reduce((n, part) => n + [...part.text].length, 0) +
            " 个字符。此检查仅确认可读性。",
        };
      } catch (err) {
        return reply
          .code(422)
          .send({
            message:
              err instanceof MaterialUnavailable ? err.message : "读取失败，请检查网络、安装授权或文档读取环境。",
          });
      }
    },
  );
  app.put("/api/review/policy", write, async (req) => {
    const a = req.auth!;
    const { generation, policy } = z
      .object({ generation: z.number().int().nonnegative(), policy: reviewPolicySchema.strict() })
      .parse(req.body);
    if (!a.isOwner || (policy.expense && !canReviewReimbursements(a))) throw forbidden();
    if (
      policy.mode === "active" &&
      policy.expense &&
      (!policy.periodId || !policy.expenseCategory || Number(policy.expenseLimit) <= 0)
    )
      throw new ReviewConflict("自动报销需指定类别、正数上限和计入周期。");
    const prior = await policyFor(db, a.organizationId);
    if (generation !== prior.generation) throw new ReviewConflict("策略版本已改变，请刷新确认。");
    if (policy.githubBindings?.length) {
      const roster = await githubRoster(a.organizationId);
      const unique = new Set<string>();
      for (const [i, binding] of policy.githubBindings.entries()) {
        const key = binding.project + "/" + binding.repo.toLowerCase();
        if (unique.has(key)) throw new ReviewConflict("同一项目下的私库不能重复绑定。");
        unique.add(key);
        const prev = prior.policy.githubBindings?.find(
          (b) => b.project === binding.project && b.repo === binding.repo,
        );
        // A stop or revoke must remain available even while GitHub is down.
        if (
          prev &&
          JSON.stringify(prev) === JSON.stringify(binding) &&
          (!policy.external || prior.policy.external)
        )
          continue;
        const allowed = new Set(roster.filter((r) => r.id === binding.project).map((r) => r.member));
        if (!allowed.size || Object.keys(binding.accounts).some((id) => !allowed.has(id))) {
          throw new ReviewConflict("请核对项目和在职成员的范围。");
        }
        try {
          policy.githubBindings[i] = await verifyCompanyRepository(a.organizationId, binding);
        } catch (error) {
          throw new ReviewConflict(
            error instanceof MaterialUnavailable ? error.message : "私库核验未完成，原规则仍然有效。",
          );
        }
      }
    }
    return db.transaction(async (tx) => {
      await lockPayrollInputs(tx, a.organizationId);
      const [owner] = await tx
        .select()
        .from(organizationOwners)
        .where(
          and(
            eq(organizationOwners.organizationId, a.organizationId),
            eq(organizationOwners.membershipId, a.membershipId),
          ),
        )
        .for("update");
      if (!owner) throw forbidden();
      const before = await policyFor(tx, a.organizationId);
      if (generation !== before.generation) throw new ReviewConflict("策略版本已改变，请刷新确认。");
      const [after] = await tx
        .insert(reviewPolicies)
        .values({
          organizationId: a.organizationId,
          membershipId: a.membershipId,
          generation: generation + 1,
          policy,
        })
        .returning();
      const paused = await tx
        .update(cases)
        .set({ state: "manual", lease: null, updatedAt: new Date(), reason: "策略已变更，转人工核验",
          facts: sql`${cases.facts} - 'retryAt' - 'serviceIncident'` })
        .where(
          and(eq(cases.organizationId, a.organizationId), inArray(cases.state, ["queued", "running", "shadow"])),
        )
        .returning({ id: cases.id });
      await tx.insert(auditLogs).values({
        organizationId: a.organizationId,
        actorMembershipId: a.membershipId,
        action: "review.policy",
        entityType: "organization",
        entityId: a.organizationId,
        before,
        after: { ...after, paused: paused.map((r) => r.id) },
      });
      return { generation: generation + 1, paused: paused.length };
    });
  });
  app.get("/api/review/cases", read, async (req) => {
    const a = req.auth!,
      q = z
        .object({
          mine: z.enum(["1", "0"]).default("0"),
          entity: z.uuid().optional(),
          filter: z.enum(["active", "returned", "manual", "queue", "service", "history", "automatic"]).default("active"),
          offset: z.coerce.number().int().min(0).default(0),
        })
        .parse(req.query);
    const mine = q.mine === "1";
    const manager = or(
      and(
        eq(cases.kind, "work_session"),
        isNull(workSessions.deletedAt),
        workReviewScope(a.grants),
        or(isNull(approvalRequests.assignedReviewerId), eq(approvalRequests.assignedReviewerId, a.membershipId)),
      ),
      canReviewReimbursements(a)
        ? and(eq(cases.kind, "reimbursement"), ne(reimbursementRequests.status, "draft"))
        : undefined,
    );
    // Use the exact same authorization, current-version filter and read
    // snapshot for the counters and their rows. Never include the reviewer's
    // own work or an unassigned project in management totals.
    const scope = and(
      eq(cases.organizationId, a.organizationId),
      mine ? eq(cases.membershipId, a.membershipId) : and(ne(cases.membershipId, a.membershipId), manager),
      q.entity ? eq(cases.entityId, q.entity) : undefined,
      // Never surface an old round as a second actionable application.
      ["active", "manual", "queue", "service", "returned"].includes(q.filter)
        ? and(
            sql`not exists (select 1 from review_cases newer where newer.organization_id=${cases.organizationId}
              and newer.kind=${cases.kind} and newer.entity_id=${cases.entityId} and newer.version>${cases.version})`,
            or(
              and(eq(cases.kind, "work_session"), isNull(workSessions.deletedAt),
                inArray(workSessions.approvalStatus, ["pending_review", "returned"])),
              and(eq(cases.kind, "reimbursement"), inArray(reimbursementRequests.status, ["pending", "returned"])),
            ),
          )
        : undefined,
    );
    const incident = sql`coalesce(${cases.facts}->>'serviceIncident','false') = 'true'`;
    const lanes = {
      manual: and(inArray(cases.state, ["manual","appealed","shadow"]), sql`not (${incident})`),
      queue: and(inArray(cases.state, ["queued","running"]), sql`not (${incident})`),
      service: and(inArray(cases.state, ["manual","queued","running"]), incident),
    };
    const lane = q.filter === "manual" || q.filter === "queue" || q.filter === "service" ? q.filter : null;
    const list = (store: Pick<Database, "select">) => store
      .select({
        c: cases,
        name: users.displayName,
        workVersion: workSessions.version,
        expenseVersion: reimbursementRequests.version,
        start: workSessions.startAt,
        end: workSessions.endAt,
        seconds: workSessions.netSeconds,
        title: reimbursementRequests.title,
        amount: reimbursementRequests.amount,
        currency: reimbursementRequests.currency,
        note: sql<
          string | null
        >`(select reason from audit_logs where entity_type='review_case' and entity_id=${cases.id} and action='review.appeal' order by created_at desc limit 1)`,
      })
      .from(cases)
      .innerJoin(orgMemberships, eq(orgMemberships.id, cases.membershipId))
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(workSessions, and(eq(workSessions.id, cases.entityId), eq(cases.kind, "work_session")))
      .leftJoin(approvalRequests, eq(approvalRequests.id, cases.requestId))
      .leftJoin(
        reimbursementRequests,
        and(eq(reimbursementRequests.id, cases.entityId), eq(cases.kind, "reimbursement")),
      )
      .where(and(scope,
        lane ? lanes[lane] :
        q.filter === "active" ? inArray(cases.state, ["running", "queued", "manual", "shadow", "appealed", "returned"]) :
        q.filter === "returned" ? inArray(cases.state, ["returned", "appealed"]) :
        q.filter === "automatic"
          ? sql`(${cases.facts}->>'automation'='true' or ${cases.facts}->'priorReturn'->>'automatic'='true')` : undefined,
      ))
      .orderBy(desc(cases.updatedAt), desc(cases.id))
      .limit(51)
      .offset(q.offset);
    const { rows, counts } = !mine && !q.entity && lane ? await db.transaction(async tx => {
      const [counts] = await tx.select({
        manual: sql<number>`count(*) filter (where ${lanes.manual})::int`,
        queue: sql<number>`count(*) filter (where ${lanes.queue})::int`,
        service: sql<number>`count(*) filter (where ${lanes.service})::int`,
      })
      .from(cases)
      .innerJoin(orgMemberships, eq(orgMemberships.id, cases.membershipId))
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(workSessions, and(eq(workSessions.id, cases.entityId), eq(cases.kind, "work_session")))
      .leftJoin(approvalRequests, eq(approvalRequests.id, cases.requestId))
      .leftJoin(
        reimbursementRequests,
        and(eq(reimbursementRequests.id, cases.entityId), eq(cases.kind, "reimbursement")),
      )
      .where(and(scope,inArray(cases.state, ["manual","appealed","shadow","queued","running"])));
      return { rows: await list(tx), counts };
    }, { isolationLevel:"repeatable read", accessMode:"read only" }) : { rows: await list(db), counts:undefined };
    return {
      ...(counts ? { counts } : {}),
      more: rows.length > 50,
      items: rows.slice(0, 50).map(({ c, ...data }) => {
        const {
          id,
          entityId,
          requestId,
          kind,
          state,
          round,
          reason,
          originalAt,
          deadline,
          generation,
          findings,
          version,
          decision,
        } = c;
        const facts = c.facts as Record<string, unknown>,
          current = data.workVersion ?? data.expenseVersion;
        return {
          id,
          entityId,
          requestId,
          kind,
          state,
          round,
          reason,
          originalAt,
          deadline,
          generation,
          version,
          decision,
          ...data,
          current,
          eligibleAt: c.eligibleAt,
          submittedForReviewAt: facts.submittedAt ?? c.createdAt,
          handledAt: c.updatedAt,
          reviewStartedAt: facts.reviewStartedAt,
          reviewFinishedAt: facts.reviewFinishedAt,
          attempts: c.attempts,
          changed: !!facts.legacy || current !== (facts.resolvedVersion ?? version),
          findings: mine ? undefined : findings,
          focus: kind === "work_session" && state === "manual" && decision === "manual" &&
            current === version && !facts.legacy ? reviewFocus(facts, findings) : undefined,
          facts: {
            origin: facts.origin,
            submission: facts.submission,
            changes: facts.changes,
            previousReason: facts.previousReason,
            priorReturn: facts.priorReturn,
            recommendation: facts.recommendation,
            timeline: facts.timeline,
            historyCoverage: facts.historyCoverage,
            ...(!mine && facts.comparable ? { comparable: facts.comparable } : {}),
            analysis: facts.analysis,
            finance: facts.finance,
            tasks: facts.tasks,
            taskCoverage: facts.taskCoverage,
            progress: facts.progress,
            correction: facts.correction,
            pausedMs: facts.pausedMs,
            upheldAt: facts.upheldAt,
            prompt: facts.prompt,
            citationProtocol: facts.citationProtocol,
            serviceIncident: facts.serviceIncident,
            retryAt: facts.retryAt,
            evidenceLog: facts.evidenceLog,
            investigation: facts.investigation,
            upgraded: !!facts.previousAssessment,
            gaps: facts.gaps,
            expected: facts.expected,
            read: facts.read,
            repeated: facts.repeated,
            reconciliation: facts.reconciliation,
            automation: facts.automation,
            model: facts.model,
            secondary: facts.secondary,
            materials: facts.materials,
          },
        };
      }),
    };
  });
  app.post("/api/review/exchange-preview", write, async (req, reply) => {
    const { from, to, amount, date } = z.object({
      from: z.enum(referenceCurrencies), to: z.enum(referenceCurrencies),
      amount: z.string(), date: z.iso.date(),
    }).refine(v => validCurrencyAmount(v.amount, v.from) && Number(v.amount) > 0 && v.from !== v.to,
      "请核对原币、申报币种和金额精度").parse(req.body);
    const { policy } = await policyFor(db, req.auth!.organizationId);
    try {
      const quote = await exchangeQuote(date, from, to, new Date(), fetch, policy.maxQuoteAgeDays);
      return { result: quote ? convertCurrency(amount, quote) : null };
    } catch (error) {
      if (error instanceof ExchangeUnavailable)
        return reply.code(503).send({ error: "rate_unavailable", message: error.message + "，请稍后重试。" });
      throw error;
    }
  });
  app.post("/api/review/uphold", write, async (req) => {
    const a = req.auth!;
    const input = z.object({ id: z.uuid(), version: z.int().positive(), current: z.int().positive(),
      note: z.string().trim().min(2).max(1000) }).parse(req.body);
    return db.transaction(async tx => {
      await lockPayrollInputs(tx, a.organizationId);
      const [row] = await tx.select().from(cases).where(and(
        eq(cases.id, input.id), eq(cases.version, input.version),
        eq(cases.organizationId, a.organizationId), ne(cases.membershipId, a.membershipId),
        inArray(cases.state, ["returned", "appealed"]), sql`${cases.facts}->>'upheldAt' is null`,
      )).for("update");
      if (!row) throw new ReviewConflict("该次复核已处理或原单已改变。");
      const [record] = row.kind === "work_session"
        ? await tx.select({ item: workSessions }).from(workSessions)
          .innerJoin(orgMemberships, eq(orgMemberships.id, workSessions.membershipId))
          .innerJoin(approvalRequests, and(eq(approvalRequests.entityId, workSessions.id),
            eq(approvalRequests.organizationId, a.organizationId), eq(approvalRequests.entityType, "work_session")))
          .where(and(eq(workSessions.id, row.entityId), eq(workSessions.organizationId, a.organizationId),
            eq(workSessions.membershipId, row.membershipId), eq(workSessions.approvalStatus, "returned"),
            eq(approvalRequests.id, row.requestId!), eq(approvalRequests.status, "returned"),
            or(isNull(approvalRequests.assignedReviewerId), eq(approvalRequests.assignedReviewerId, a.membershipId)),
            isNull(workSessions.deletedAt), isNull(workSessions.lockedAt), workReviewScope(a.grants)))
          .for("update", { of: workSessions })
        : canReviewReimbursements(a) ? await tx.select({ item: reimbursementRequests }).from(reimbursementRequests)
          .where(and(eq(reimbursementRequests.id, row.entityId), eq(reimbursementRequests.organizationId, a.organizationId),
            eq(reimbursementRequests.membershipId, row.membershipId), eq(reimbursementRequests.status, "returned")))
          .for("update") : [];
      if (!record) throw forbidden();
      if (record.item.version !== input.current) throw new ReviewConflict("原单已有变化，请刷新查看。");
      await validateResolution(tx, row, record.item, true);
      const old = row.facts as Record<string, unknown>;
      const now = new Date();
      const deadline = old.pausedMs != null ? new Date(+now + Number(old.pausedMs)) : row.deadline;
      await tx.update(cases).set({ state: "returned", reason: input.note, deadline, updatedAt: now,
        facts: { ...old, priorReturn: { reason: row.reason, automatic: old.automation, at: old.appealedAt ?? row.updatedAt,
          deadline: old.originalDeadline ?? row.deadline }, pausedMs: null, upheldAt: now.toISOString(), automation: false },
      }).where(eq(cases.id, row.id));
      await tx.insert(auditLogs).values({ organizationId: a.organizationId, actorMembershipId: a.membershipId,
        entityType: "review_case", entityId: row.id, action: "review.uphold", reason: input.note });
      await notice(tx, record.item, row.kind === "work_session" ? "again" : "expense_return",
        row.kind, input.note, deadline ?? undefined, "upheld");
      return { ok: true, deadline };
    });
  });
  app.post("/api/review/appeal", write, async (req) => {
    const a = req.auth!,
      { id, note, version } = z
        .object({ id: z.uuid(), note: z.string().trim().min(2).max(1000), version: z.number().int() })
        .parse(req.body);
    return db.transaction(async (tx) => {
      await lockPayrollInputs(tx, a.organizationId);
      const { policy } = await policyFor(tx, a.organizationId);
      const now = new Date();
      const [c] = await tx
        .update(cases)
        .set({ state: "appealed", updatedAt: now,
          ...(policy.pauseOnAppeal ? { deadline: null } : {}),
          facts: sql`${cases.facts} || jsonb_build_object('appealedAt', ${now.toISOString()}::text,
            'originalDeadline', ${cases.deadline},
            'pausedMs', case when ${policy.pauseOnAppeal}::boolean and ${cases.deadline} is not null then
              greatest(0, floor(extract(epoch from (${cases.deadline} - ${now.toISOString()}::timestamptz))*1000)) else null end)`,
        })
        .where(
          and(
            eq(cases.id, id),
            eq(cases.version, version),
            eq(cases.organizationId, a.organizationId),
            eq(cases.membershipId, a.membershipId),
            eq(cases.state, "returned"),
            sql`${cases.facts}->>'upheldAt' is null`,
          ),
        )
        .returning();
      if (!c) throw new ReviewConflict("原单已更新或已申请复核。");
      await tx
        .update(notifications)
        .set({ handledAt: new Date(), readAt: new Date(), digestAt: null })
        .where(
          and(
            eq(notifications.recipientMembershipId, a.membershipId),
            sql`${notifications.dedupeKey} like ${"review:" + c.entityId + ":%"}`,
          ),
        );
      await tx.insert(auditLogs).values({
        organizationId: a.organizationId,
        actorMembershipId: a.membershipId,
        action: "review.appeal",
        entityType: "review_case",
        entityId: id,
        reason: note,
      });
      return { ok: true };
    });
  });
  app.get("/api/assistant/usage", read, async (req) => {
    const a = req.auth!,
      { year } = z.object({ year: z.coerce.number().int().min(2020).max(2100).optional() }).parse(req.query);
    const zone = a.timezone,
      now = new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(new Date());
    const y = String(year ?? Number(now.slice(0, 4)));
    const jobs = await db
      .select({
        id: aiJobs.id,
        scope: aiJobs.scope,
        task: aiJobs.taskType,
        input: aiJobs.inputTokens,
        output: aiJobs.outputTokens,
        local: sql<string>`to_char(${aiJobs.queuedAt} at time zone ${zone},'YYYY-MM-DD HH24')`,
      })
      .from(aiJobs)
      .where(
        and(
          eq(aiJobs.organizationId, a.organizationId),
          eq(aiJobs.requestedBy, a.membershipId),
          eq(aiJobs.status, "completed"),
          sql`${aiJobs.provider} <> 'local'`,
          sql`to_char(${aiJobs.queuedAt} at time zone ${zone},'YYYY')=${y}`,
        ),
      );
    return memberUsage(jobs, now, y);
  });
  app.get("/api/ai/conversations", read, async (req) => {
    const a = req.auth!,
      q = z
        .object({
          scope: z.enum(["self", "team"]),
          offset: z.coerce.number().int().min(0).default(0),
          q: z.string().max(100).default(""),
        })
        .parse(req.query);
    if (q.scope === "team" && !team(a)) throw forbidden();
    const rows = await db
      .select()
      .from(chats)
      .where(
        and(
          eq(chats.organizationId, a.organizationId),
          eq(chats.membershipId, a.membershipId),
          eq(chats.scope, q.scope),
          sql`position(lower(${q.q}) in lower(${chats.title}))>0`,
        ),
      )
      .orderBy(sql`${chats.pinnedAt} desc nulls last`, desc(chats.updatedAt), desc(chats.id))
      .limit(51)
      .offset(q.offset);
    return { items: rows.slice(0, 50), more: rows.length > 50 };
  });
  app.put("/api/ai/conversations", write, async (req) => {
    const a = req.auth!,
      v = z
        .object({
          id: z.uuid(),
          title: z.string().trim().min(1).max(80).optional(),
          pinned: z.boolean().optional(),
          archive: z.boolean().optional(),
        })
        .parse(req.body);
    if (!v.title && v.archive === undefined && v.pinned === undefined)
      throw new ReviewConflict("请指定需要调整的内容。");
    const [row] = await db
      .update(chats)
      .set({
        ...(v.title ? { title: v.title } : {}),
        ...(v.pinned !== undefined ? { pinnedAt: v.pinned ? new Date() : null } : {}),
        ...(v.archive !== undefined ? { archivedAt: v.archive ? new Date() : null } : {}),
      })
      .where(
        and(
          eq(chats.id, v.id),
          eq(chats.organizationId, a.organizationId),
          eq(chats.membershipId, a.membershipId),
          team(a) ? undefined : eq(chats.scope, "self"),
        ),
      )
      .returning();
    if (!row) throw forbidden();
    return row;
  });
  let cleaning = false;
  const cleanup = setInterval(async () => {
    if (cleaning) return;
    cleaning = true;
    try {
      await db.delete(reviewPresence).where(lt(reviewPresence.expires, new Date(Date.now() - 1000000)));
      const { evidenceReadings } = await import("@workbench/db/schema");
      await db.delete(evidenceReadings).where(lt(evidenceReadings.expires, new Date()));
      const due = await db
        .select()
        .from(cases)
        .where(
          and(
            eq(cases.state, "returned"),
            gt(cases.deadline, new Date()),
            sql`${cases.deadline} < now() + make_interval(mins => coalesce(
              (select (policy->>'remindBeforeMinutes')::int from review_policies
                where organization_id = ${cases.organizationId} order by generation desc limit 1),
              ${reviewPolicySchema.parse({}).remindBeforeMinutes}::int))`,
          ),
        );

      for (const r of due)
        await db.transaction(async (tx) => {
          const [valid] = await tx
            .select()
            .from(cases)
            .where(and(eq(cases.id, r.id), eq(cases.state, "returned")))
            .for("update");
          if (valid)
            await notice(
              tx,
              {
                id: r.entityId,
                organizationId: r.organizationId,
                membershipId: r.membershipId,
                version: r.version,
              },
              "due",
              r.kind,
              undefined,
              r.deadline!,
            );
        });
      await remindUpcomingActions(db);
    } catch {
      app.log.warn("Review housekeeping delayed");
    } finally {
      cleaning = false;
    }
  }, 60000);
  cleanup.unref();
  app.addHook("onClose", async () => {
    clearInterval(cleanup);
  });
}
