import { confirmedImages, missingRequiredResult, needsHumanTimeCheck } from "./adjudication.js";
import { describeFinding, plainReview, readingIssue, reviewSummary, timeReasons, type ReadLog } from "./explanation.js";
import { investigate } from "./investigation.js";
import { requestToolTurn } from "./tool-loop.js";
import { maskEvidence as safeText } from "./github-files.js";
import { recoveryPlan, ReviewCapacity } from "./recovery.js";
import { reconcilePending } from "./queue.js";
import { materialPlan } from "./material-plan.js";
import { branchSnapshot, comparableWork, contentGaps, linkedClaim, pinnedCommit } from "./corroboration.js";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { resolveOrganizationAiProvider, type Database, type EffectiveAiProvider } from "@workbench/db";
import {
  reviewCases as cases,
  reviewUsage,
  organizations,
  workSessions,
  workSessionProjectLinks,
  reimbursementRequests,
  outboxEvents,
  orgMemberships,
  payPeriods,
} from "@workbench/db/schema";
import {
  exactAmount,
  normalizeReviewText,
  expenseCheck,
  requestAiChatCompletion,
  type ReviewPolicy,
} from "@workbench/shared";
import { ApprovalService } from "../approvals/service.js";
import { ReimbursementService } from "../payroll/reimbursements.js";
import type { AuthContext } from "../auth/service.js";
import type { ServerConfig } from "../config.js";
import {
  digest,
  evidenceFingerprint,
  evidenceFor,
  policyFor,
  type ReviewCase,
  workContext,
  ReviewConflict,
  duplicate,
} from "./lifecycle.js";
import { readMaterial, MaterialUnavailable, type Reading, type BranchGuard } from "./evidence.js";

import {
  claimReferences, InvalidAssessment, promptVersion, referencePacket, reviewPrompt,
  validateReading, verifyScope, type Result,
} from "./assessment.js";

function outputBudget(provider: EffectiveAiProvider, policy: ReviewPolicy, model: string, items: number) {
  const jsonOnly = provider.generationOptions.protocol === "openai_compatible" && /deepseek/i.test(model);
  // The response contains references and an explanation, never a second copy
  // of the evidence. Reserve extra space for each source and for reasoning models.
  const maxOutputTokens = Math.min(provider.maxOutputTokens, Math.floor(policy.contextTokens / 3),
    jsonOnly ? 4096 + items * 256 : Infinity);
  return { jsonOnly, maxOutputTokens };
}

async function reserve(
  db: Database,
  c: ReviewCase,
  p: ReviewPolicy,
  model: string,
  purpose: string,
  amount: number,
  remaining: number[],
  now: Date,
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${c.organizationId}))`);
    const curr = await policyFor(tx, c.organizationId);
    if (curr.generation !== c.generation || curr.policy.mode === "off")
      throw new MaterialUnavailable("策略已停用");
    const [job] = await tx
      .select()
      .from(cases)
      .where(and(eq(cases.id, c.id), eq(cases.state, "running"), eq(cases.lease, c.lease!)));
    if (!job) throw new MaterialUnavailable("审核已结束");
    const [usage] = await tx
      .select({
        tokens: sql<number>`coalesce(sum(coalesce(input+output,reserved)),0)`,
        daily: sql<number>`count(*) filter (where created_at >= now() - interval '24 hours')`,
      })
      .from(reviewUsage)
      .where(
        and(
          eq(reviewUsage.organizationId, c.organizationId),
          sql`created_at >= now() - interval '31 days'`,
          isNull(reviewUsage.jobId),
        ),
      );
    // Preflight the entire remaining pass. Recheck under the organization lock
    // at each request because another case may have used some of the budget.
    if (
      Number(usage!.tokens) + remaining.reduce((sum, n) => sum + n, 0) > p.monthlyTokens ||
      Number(usage!.daily) + remaining.length > p.dailyCalls
    )
      throw new ReviewCapacity("本期审核预算已用完，等待滚动额度恢复");
    const renewed = await tx
      .update(cases)
      .set({ updatedAt: now })
      .where(and(eq(cases.id, c.id), eq(cases.state, "running"), eq(cases.lease, c.lease!)))
      .returning({ id: cases.id });
    if (!renewed.length) throw new MaterialUnavailable("审核已结束");
    const [slot] = await tx
      .insert(reviewUsage)
      .values({
        organizationId: c.organizationId,
        caseId: c.id,
        purpose,
        model,
        reserved: amount,
        status: "reserved",
      })
      .returning();
    return slot!.id;
  });
}

// One bounded original must contain all labelled amounts. Never count digits
// found inside an invoice number, a date or another amount as corroboration.
export function matchesReceipt(text: string, bill: NonNullable<Result["bill"]>) {
  const fields = new Map<string, string[]>();
  const labels: Record<string, keyof typeof bill> = {
    价税合计: "total",
    总额: "total",
    合计金额: "total",
    退款: "refund",
    退款金额: "refund",
    已分摊: "allocated",
    分摊金额: "allocated",
    票号: "invoice",
    发票号码: "invoice",
    发票号: "invoice",
    币种: "currency",
    开票日期: "date",
    日期: "date",
  };
  for (const part of text.split(/[;；\n]/)) {
    const m = /^\s*([^:：\s]+)\s*[:：]\s*([^\s]+)\s*$/.exec(part);
    const key = m && labels[m[1]!];
    if (m && key) fields.set(key, [...(fields.get(key) ?? []), m[2]!]);
  }
  return Object.entries(bill).every(
    ([key, value]) => fields.get(key)?.length === 1 && fields.get(key)![0] === value,
  );
}
const packetCost = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// A budget covers all metadata and original text, including escaped JSON. Split
// only between Unicode code points. Each packet gets at most one entry per ID,
// so checking every location cannot be satisfied by quoting a different part.
export function packets(items: Reading[], limit: number) {
  const groups: Reading[][] = [];
  let current: Reading[] = [];
  const flush = () => {
    if (current.length) groups.push(current);
    current = [];
  };
  const tooSmall = () => new MaterialUnavailable("上下文不足以核对原文及定位，请调高预算或由人工复核");
  for (const item of items) {
    if (packetCost([item]) <= limit) {
      if (current.some((r) => r.id === item.id) || packetCost([...current, item]) > limit) flush();
      current.push(item);
      continue;
    }
    flush();
    const base = packetCost([{ ...item, parts: [] }]);
    if (base >= limit || !item.parts.length) throw tooSmall();
    let parts: Reading["parts"] = [];
    let used = base;
    const commit = () => {
      if (parts.length) groups.push([{ ...item, parts }]);
      parts = [];
      used = base;
    };
    for (const part of item.parts) {
      const cost = packetCost(part);
      if (used + cost + Number(!!parts.length) > limit) commit();
      if (base + cost <= limit) {
        used += cost + Number(!!parts.length);
        parts.push(part);
        continue;
      }
      const chars = Array.from(part.text);
      let start = 0;
      if (!chars.length) throw tooSmall();
      while (start < chars.length) {
        const at = part.at + " · 第 " + (start + 1) + " 字起";
        const available = limit - base - packetCost({ ...part, at, text: "" });
        let bytes = 0;
        let end = start;
        while (end < chars.length) {
          // Subtract the serialized string's surrounding quotation marks.
          const n = packetCost(chars[end]) - 2;
          if (bytes + n > available) break;
          bytes += n;
          end++;
        }
        if (end === start) throw tooSmall();
        parts.push({ ...part, at, text: chars.slice(start, end).join("") });
        commit();
        start = end;
      }
    }
    commit();
  }
  flush();
  return groups;
}

export class ReviewEngine {
  constructor(
    private db: Database,
    private config: ServerConfig,
    private fetcher: typeof fetch = fetch,
    private readonly clock: () => Date = () => new Date(),
  ) {}
  private reconcileAfter = 0;
  async tick() {
    const now = this.clock();
    const c = await this.db.transaction(async (tx) => {
      // Serialize claims across API replicas, without holding a transaction
      // or a database connection during any external call.
      await tx.execute(sql`select pg_advisory_xact_lock(497331, 7102)`);
      await tx.update(cases)
        .set({ state: "queued", lease: null, reason: "上次核验意外中断，系统将在 30 秒后自动重试",
          decision: null, findings: [], updatedAt: now,
          facts: sql`(${cases.facts} - 'analysis') || ${JSON.stringify({ reviewFinishedAt: null,
            retryAt: new Date(+now + 30000).toISOString(), serviceIncident: true })}::jsonb` })
        .where(and(eq(cases.state, "running"), lt(cases.updatedAt, new Date(+now - 300000))));
      const running = await tx.select({ id: cases.id }).from(cases).where(eq(cases.state, "running")).limit(1);
      if (running.length) return null;
      if (+now >= this.reconcileAfter) {
        await reconcilePending(tx, now);
        this.reconcileAfter = +now + 10000;
      }
      const [next] = await tx
        .select()
        .from(cases)
        .where(
          and(
            eq(cases.state, "queued"),
            sql`coalesce(${cases.eligibleAt}, ${cases.createdAt} + interval '60 minutes') <= ${now.toISOString()}::timestamptz`,
            sql`coalesce((${cases.facts}->>'retryAt')::timestamptz, ${cases.updatedAt}) <= ${now.toISOString()}::timestamptz`,
          ),
        )
        .orderBy(asc(cases.eligibleAt), asc(cases.updatedAt), asc(cases.id))
        .limit(1)
        .for("update", { skipLocked: true });
      if (!next) return null;
      const [job] = await tx
        .update(cases)
        .set({
          state: "running",
          updatedAt: now,
          lease: randomUUID(),
          attempts: next.attempts + 1,
          reason: null,
          facts: { ...(next.facts as object), reviewStartedAt: now.toISOString(), reviewFinishedAt: null, retryAt: null, serviceIncident: false },
        })
        .where(eq(cases.id, next.id))
        .returning();
      return job!;
    });
    if (!c) return;
    const heartbeat = setInterval(() => {
      void this.db.update(cases).set({ updatedAt: this.clock() })
        .where(and(eq(cases.id, c.id), eq(cases.state, "running"), eq(cases.lease, c.lease!)))
        .catch(() => { /* Expired leases cannot commit a decision. */ });
    }, 45000);
    heartbeat.unref();
    try {
      await this.review(c);
    } catch (err) {
      const { reason, retryAt } = err instanceof ReviewConflict
        ? { reason: err.message, retryAt: null } : recoveryPlan(err, c.attempts, this.clock());
      await this.finish(c, {
        state: retryAt ? "queued" : "manual", lease: null, decision: null, findings: [], reason,
      }, retryAt);
    } finally {
      clearInterval(heartbeat);
    }
  }
  private async finish(c: ReviewCase, values: Partial<ReviewCase>, retryAt: Date | null = null) {
    const ended = this.clock();
    const completion = {
      reviewFinishedAt: retryAt ? null : ended.toISOString(),
      retryAt: retryAt?.toISOString() ?? null,
      serviceIncident: !!retryAt,
    };
    const [saved] = await this.db
      .update(cases)
      .set({
        ...values,
        updatedAt: values.updatedAt ?? ended,
        // Preserve the latest evidence snapshot even after a quota or format
        // failure. Human corrections have a separate updatedAt.
        facts: values.facts
          ? { ...(values.facts as object), ...completion }
          : sql`(${cases.facts} - 'analysis') || ${JSON.stringify(completion)}::jsonb`,
      })
      .where(and(eq(cases.id, c.id), eq(cases.lease, c.lease!), eq(cases.state, "running")))
      .returning();
    if (saved)
      await this.db.insert(outboxEvents).values({
        organizationId: c.organizationId,
        eventType: "organization.data.changed",
        entityType: "review_case",
        entityId: c.id,
        entityVersion: c.version,
        payload: {},
      });
    return saved;
  }
  private async inspect(
    c: ReviewCase,
    p: ReviewPolicy,
    provider: EffectiveAiProvider,
    claim: string,
    facts: { resultProvided: boolean | undefined; investigation?: { scope: string } | undefined },
    items: Reading[],
    second = false,
  ) {
    const model = second && p.secondModel ? p.secondModel : provider.model;
    const { jsonOnly, maxOutputTokens } = outputBudget(provider, p, model, items.length);
    const claims = claimReferences(claim);
    if (!claims.length) throw new MaterialUnavailable("申报正文只有链接或隐去的内容，暂时无法定位工作主张");
    const requiredEmpty = c.kind === "work_session" && p.requireResult && facts.resultProvided === false;
    const header = { claims, facts, requireResult: p.requireResult,
      resultField: requiredEmpty ? "required_empty" : facts.resultProvided ? "filled" : "optional" };
    const instruction = reviewPrompt(requiredEmpty, second);
    const base = Buffer.byteLength(instruction) + maxOutputTokens + 512;
    const room = p.contextTokens - base - packetCost(header);
    if (room <= 0) throw new MaterialUnavailable("审核上下文不足以容纳本单的时段和历史摘要，请管理员调高审核预算");
    // Budget the serialized, indexed payload including Chinese text, location
    // labels and escaped quotes. Re-split only when the actual index needs it.
    const prepare = (group: Reading[]) => {
      const packet = referencePacket(group);
      const content = JSON.stringify({ ...header, materials: packet.materials });
      return { group, packet, content, cost: base + Buffer.byteLength(content) };
    };
    let limit = Math.min(262144, room);
    let prepared = packets(items, limit).map(prepare);
    while (prepared.some(v => v.cost > p.contextTokens)) {
      limit = Math.floor(limit / 2);
      if (limit < 128) throw new MaterialUnavailable("当前窗口装不下单段材料及引用位置，请管理员调高审核上下文");
      prepared = packets(items, limit).map(prepare);
    }
    const results: Result[] = [];
    const costs = prepared.map(v => v.cost);
    for (const [index, { group, packet, content, cost }] of prepared.entries()) {
      // Retry only the rejected packet. Never replay successful lookups or
      // trust unvalidated model text as instructions for the next call.
      let correction = "";
      for (let turn = 0; turn < 2; turn++) {
        const purpose = turn ? "repair" : second ? "countercheck" : "review";
        const id = await reserve(this.db, c, p, model, purpose, cost, costs.slice(index), this.clock());
        const t = Date.now();
        try {
          const payload = await requestAiChatCompletion(
            {
              ...provider, model, maxOutputTokens,
              generationOptions: {
                ...provider.generationOptions,
                ...(jsonOnly ? { responseFormat: "json_object" as const,
                  extraBody: { ...provider.generationOptions.extraBody, thinking: { type: "disabled" } } } : {}),
                requestTimeoutMs: Math.min(240_000, provider.generationOptions.requestTimeoutMs),
              },
            },
            [{ role: "system", content: instruction + correction }, { role: "user", content }],
            this.fetcher,
          );
          await this.db.update(reviewUsage).set({
            status: "received", elapsed: Date.now() - t,
            input: payload.usage?.prompt_tokens ?? null, output: payload.usage?.completion_tokens ?? null,
            providerId: payload.id ?? null,
          }).where(eq(reviewUsage.id, id));
          results.push(verifyScope(validateReading(payload.content, group, claims, packet, c.kind === "work_session"), facts.investigation?.scope));
          break;
        } catch (e) {
          if (e instanceof InvalidAssessment) {
            if (turn) throw e;
            correction = "\n上次输出未通过校验，原因是" + e.hint.slice(0, 96) +
              "。请按原始材料重新核对。每份材料至少选一个存在的片段编号，同一编号不可重复，字段不得嵌套。";
            continue;
          }
          await this.db.update(reviewUsage).set({ status: "failed", elapsed: Date.now() - t })
            .where(and(eq(reviewUsage.id, id), eq(reviewUsage.status, "reserved")));
          throw e;
        }
      }
    }
    return results;
  }
  private async review(c: ReviewCase) {
    const org = c.organizationId;
    const { policy: p, generation } = await policyFor(this.db, org);
    if (generation !== c.generation || p.mode === "off") throw new MaterialUnavailable("审核策略已变更");
    const [owner] = await this.db.select().from(organizations).where(eq(organizations.id, org));
    const [member] = await this.db
      .select()
      .from(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, org),
          eq(orgMemberships.id, c.membershipId),
          eq(orgMemberships.status, "active"),
        ),
      );
    if (!owner || !member) throw new MaterialUnavailable("组织成员权限已变化");
    const provider = await resolveOrganizationAiProvider(this.db, org, this.config);
    if (!provider) throw new ReviewCapacity("组织模型暂未启用，请管理员检查模型设置");
    const [work] =
      c.kind === "work_session"
        ? await this.db
            .select()
            .from(workSessions)
            .where(
              and(
                eq(workSessions.id, c.entityId),
                eq(workSessions.organizationId, org),
                eq(workSessions.version, c.version),
                eq(workSessions.approvalStatus, "pending_review"),
                isNull(workSessions.deletedAt),
              ),
            )
        : [];
    const [bill] =
      c.kind === "reimbursement"
        ? await this.db
            .select()
            .from(reimbursementRequests)
            .where(
              and(
                eq(reimbursementRequests.id, c.entityId),
                eq(reimbursementRequests.organizationId, org),
                eq(reimbursementRequests.version, c.version),
                eq(reimbursementRequests.status, "pending"),
              ),
            )
        : [];
    if ((!work && !bill) || (work ?? bill)?.membershipId !== c.membershipId)
      throw new MaterialUnavailable("原单或申报人已变更");
    const submittedAt = work?.submittedAt ?? bill?.submittedAt;
    const cutoff = +(submittedAt ?? c.createdAt) + p.delayMinutes * 60_000;
    if (+this.clock() < cutoff) {
      await this.db.update(cases).set({
        state: "queued", eligibleAt: new Date(cutoff), lease: null, attempts: Math.max(0, c.attempts - 1),
        facts: { ...(c.facts as object), reviewStartedAt: null }, updatedAt: this.clock(),
      }).where(and(eq(cases.id, c.id), eq(cases.lease, c.lease!), eq(cases.state, "running")));
      return;
    }
    const projects = work
      ? (
          await this.db
            .select()
            .from(workSessionProjectLinks)
            .where(eq(workSessionProjectLinks.workSessionId, work.id))
        ).map((r) => r.projectId)
      : [];
    if (p.projectId && !projects.includes(p.projectId)) throw new MaterialUnavailable("超出当前项目授权");
    const checked = work ? await workContext(this.db, work, owner.timezone, p) : null;
    const { memory, ...timeFacts } = checked ?? { memory: null };
    const timeline = checked ? timeFacts as Omit<typeof checked,"memory"> : null;
    const evidence = await evidenceFor(this.db, org, c.kind, c.entityId);
    if (evidenceFingerprint(evidence) !== c.evidenceKey)
      throw new MaterialUnavailable("材料版本有变化，需重新核验");
    const repeated = await duplicate(
      this.db,
      c,
      evidence.flatMap((r) => (r.sha256 ? [r.sha256] : [])),
    );
    const writingHints = work ? contentGaps(work.content, work.result, work.netSeconds) : [];
    // A repeated outcome can describe a concrete delivery. Keep writing hints
    // out of the model input and require corroboration before overruling them.
    const gaps: string[] = [];
    const readings: Reading[] = [];
    const evidenceLog: ReadLog[] = [];
    const { sources, referenceCount } = materialPlan({
      organizationId: org,
      version: c.version,
      evidence,
      ...(work ? { work } : { expense: bill!.description }),
    });
    // No installation credentials in jobs or in the prompt.
    const branchGuards: BranchGuard[] = [];
    let transient = false;
    for (const item of sources.slice(0, 64)) {
      let source = item.kind === "file" ? "附件" : "文字证据";
      if (item.externalUrl) {
        const domain = URL.parse(item.externalUrl)?.hostname;
        source = domain === "docs.qq.com" ? "腾讯文档" : domain === "github.com" ? "GitHub" : domain || "链接";
      }
      try {
        const reading = await readMaterial(
          this.db,
          this.config,
          item,
          projects,
          c.membershipId,
          p.external,
          work,
          p.approvedHosts,
          p.githubBindings,
          (guard) => branchGuards.push(guard),
        );
        const r = { ...reading, parts: reading.parts.map((v, index) => ({
          ...v, text: safeText(v.text),
          at: v.score === undefined ? v.at : (v.at === "image" ? "截图" : v.at) + " · 第 " + (index + 1) + " 行",
        })) };
        readings.push(r);
        evidenceLog.push({
          source: r.source,
          status: r.parts.some(v => v.score !== undefined) ? "已识别图片" : r.weak ? "已读 · 辅助" : "已读取",
          locations: r.parts.some(v => v.score !== undefined) ? ["识别到 " + r.parts.filter(v => v.score !== undefined).length + " 行文字"] : r.parts.map((part) => part.at).slice(0, 5),
        });
      } catch (err) {
        const detail = err instanceof MaterialUnavailable ? err.message : "读取失败，请核对此材料是否可访问";
        evidenceLog.push({ source, status: "未读", reason: detail });
        if (!(err instanceof MaterialUnavailable) && !(err instanceof z.ZodError) && !(err instanceof SyntaxError))
          transient = true;
      }
    }
    if (transient) throw Object.assign(new Error("读取暂时失败"), { retryable: true });
    const unread = readingIssue(evidenceLog, sources.length);
    gaps.push(...unread);
    const submittedRead = readings.length;
    const inlineHead =
      !evidence.length && submittedRead === 1 && branchGuards.length === 1 ? branchGuards[0]!.head : undefined;
    const pinned =
      work && !evidence.length && p.external ? (pinnedCommit(work) ?? branchSnapshot(work, inlineHead)) : null;
    const claim = safeText(
      work
        ? [work.content, "工作结果=" + work.result, "阻塞=" + work.blockers, "下一步=" + work.nextStep].join("\n")
        : [bill!.title, bill!.description].join("\n"),
    );
    const investigation = work ? await investigate({
      db: this.db, work, projectIds: projects, policy: p, provider, submitted: readings, claim,
      supplied: sources.some(s => s.kind === "file" || !!s.externalUrl),
      task: [work.content, work.result, ...sources.map(v => v.externalUrl ?? v.textContent ?? "")].join("\n"),
      request: async (body, cost) => {
        const id = await reserve(this.db, c, p, provider.model, "investigate", cost, [cost, 0], this.clock());
        const start = Date.now();
        try {
          const payload = await requestToolTurn(provider, body, this.fetcher);
          await this.db.update(reviewUsage).set({
            status: "received", elapsed: Date.now() - start, input: payload.usage?.prompt_tokens ?? null,
            output: payload.usage?.completion_tokens ?? null, providerId: payload.id ?? null,
          }).where(eq(reviewUsage.id, id));
          return payload;
        } catch {
          await this.db.update(reviewUsage).set({ status: "failed", elapsed: Date.now() - start })
            .where(and(eq(reviewUsage.id, id), eq(reviewUsage.status, "reserved")));
          throw new Error("本轮未能完成模型工具选择");
        }
      },
    }) : null;
    const discovery = investigation?.reading;
    if (discovery) readings.push(discovery);
    if (referenceCount && !evidence.length && !pinned && (!discovery || discovery.weak))
      gaps.push("链接未固定到可核实的版本");
    const verifiedCode = discovery && !discovery.weak;
    // Only waive the duplicated-field hint, never a missing, trivial or repetitive
    // description. The second review and quote checks still apply.
    const concreteRepeat = verifiedCode && work && writingHints.length === 1 &&
      normalizeReviewText(work.content) === normalizeReviewText(work.result) &&
      normalizeReviewText(work.content).length >= 6;
    if (!concreteRepeat) gaps.push(...writingHints);
    if (investigation) gaps.push(...investigation.warnings);
    const read = readings.length;
    if (!read && claim.trim()) {
      readings.push({
        id: c.entityId,
        version: c.version,
        source: "申报正文",
        weak: true,
        parts: [{ at: "原文", text: claim }],
        fingerprint: digest(claim),
      });
      evidenceLog.push({ source: "申报正文", status: "仅本人陈述" });
      gaps.push(work ? "缺少独立材料，可补充工作链接、截图或文档，再申请核对" : "本单只读到报销说明，未取得可核对的票据原文");
    }
    if (!readings.length) gaps.push("凭证未能读取，请核对原件格式、权限和清晰度");
    const facts = {
      submittedAt: (work?.submittedAt ?? bill?.submittedAt ?? c.createdAt).toISOString(),
      investigation: investigation?.log,
      scopeKey: investigation?.scopeKey,
      discoveryProof: work && discovery && !discovery.weak && investigation?.scopeKey
        ? digest([org, work.membershipId, work.id, work.version, work.startAt, work.endAt, investigation.scopeKey, discovery.fingerprint])
        : null,
      evidenceLog,
      gaps,
      context: work
        ? {
            timezone: owner.timezone,
            start: work.startAt.toISOString(),
            end: work.endAt.toISOString(),
            status: work.approvalStatus,
            submitted: work.submittedAt,
            parallel: work.parallelWork,
            blockers: !!work.blockers.trim(),
            nextStep: !!work.nextStep.trim(),
            round: c.round,
          }
        : undefined,
      resultProvided: work ? !!work.result.trim() : undefined,
      timeline,
      ...(memory?.summary ? { historyCoverage: memory.summary } : {}),
      comparable: work ? await comparableWork(this.db, work) : null,
      inlineHead,
      inlineProof:
        pinned && submittedRead === 1 && readings[0]?.source === "github.com" && !readings[0].weak
          ? digest([pinned, c.version, readings[0].fingerprint])
          : null,
      repeated,
      expected: sources.length,
      read: submittedRead,
      materials: readings.map(({ id, version, source, fingerprint, weak }) => ({
        id,
        version,
        source,
        fingerprint,
        weak,
      })),
      amount: bill?.amount,
      currency: bill?.currency,
      seconds: work?.netSeconds,
      model: provider.model,
      modelVersion: provider.configurationVersion,
      prompt: promptVersion,
      reviewLimit: outputBudget(provider, p, provider.model, readings.length).maxOutputTokens,
    };
    // Keep coverage and time checks even if a provider or a quota fails.
    const snapshot = await this.db
      .update(cases)
      .set({ facts: { ...(c.facts as object), ...facts } })
      .where(and(eq(cases.id, c.id), eq(cases.state, "running"), eq(cases.lease, c.lease!)))
      .returning({ id: cases.id });
    if (!snapshot.length) return;
    const gh = investigation?.log.github;
    const context = {
      ...facts,
      ...(memory?.packet ? { memory: memory.packet } : {}),
      // Do not prime the model with writing hints from the submission form.
      gaps: undefined, modelVersion: undefined, model: undefined, prompt: undefined, reviewLimit: undefined,
      timeline: timeline ? { ...timeline, versionKey: undefined, discrepancies: undefined } : undefined,
      // Do not repeat a long commit list or internal proof digests in each packet.
      investigation: investigation ? { ...investigation.log, github: gh ? { ...gh, commits: undefined } : undefined } : undefined,
      scopeKey: undefined, discoveryProof: undefined, inlineProof: undefined, materials: undefined,
    };
    const first = await this.inspect(c, p, provider, claim, context, readings);
    const high = !!(bill || repeated || (timeline && needsHumanTimeCheck(timeline)) ||
      (Array.isArray(work?.anomalyFlags) && work.anomalyFlags.length));
    const unusual = !!(timeline && (timeline.flags.length || timeline.adjacent || timeline.bulk > 3));
    const missing = !!work && p.requireResult && !work.result.trim();
    const supports = (r: Result) => r.decision === "supported" &&
      (!work || r.workload === "consistent") && r.checks.every((v) => v.status === "supports");
    const noChecks = gh?.commits.some(v => !v.checks) ?? false;
    const hasOcr = readings.some(r => r.parts.some(part => part.score !== undefined));
    const needsIndependentPass = unusual || (!!verifiedCode && (noChecks || writingHints.length > 0)) || hasOcr;
    const second =
      first.length && (missing || (read && !unread.length && (high || needsIndependentPass || !first.every(supports))))
        ? await this.inspect(c, p, provider, claim, context, readings, true)
        : [];
    let verdict = "manual",
      reason = "证据或工作背景仍有待核实项，请人工复核。";
    const all = [...first, ...second];
    const independent = new Set(readings.filter((r) => !r.weak).map((r) => r.id));
    if (work && hasOcr && !high) {
      for (const id of confirmedImages(readings, first, second, work.content, work.result)) independent.add(id);
    }
    const strong =
      !!first.length &&
      read > 0 &&
      independent.size > 0 && (!needsIndependentPass || second.length > 0) &&
      !gaps.length &&
      (!hasOcr || (!!work && second.length > 0));
    const anchored =
      !work ||
      [first, second].every(
        (pass) =>
          !pass.length ||
          linkedClaim(
            work.content,
            work.result,
            pass.flatMap((r) =>
              r.checks.filter((v) => independent.has(v.id) && v.quote.trim().length >= 4).map((v) => v.quote),
            ),
          ),
      );
    if (!missing && work && !independent.size && !unread.length) {
      if (hasOcr) gaps.push("两轮核对尚未从清晰的截图行同时定位到本次任务和实际结果，请核对图中对应界面或反馈");
      else if (gh?.count) gaps.push("已查到 " + gh.count + " 次提交，但代码改动、提交时间或检查状态尚不能独立印证本次交付");
      else if (readings.some(r => r.source.includes(".") || r.source === "腾讯文档"))
        gaps.push("已读取的网页未固定到可复验的版本，请核对发布记录或带版本的原件");
      else gaps.push("缺少独立材料，现有说明尚不能单独证明交付");
    }
    if (!missing && work && !anchored && independent.size)
      gaps.push("已定位的引文未能同时对应本轮任务与产出");
    const unresolvedRepository = readings.some(r => r.source === "github.com" && r.weak && !(
      verifiedCode && r.parts.every(part => gh?.commits.some(commit =>
        part.at.includes(commit.sha.slice(0, 12)) && commit.reviewed && !commit.merge))));
    if (!missing && work && unresolvedRepository)
      gaps.push(gh?.reason || (gh?.count === 0 ? "该时段未查到本人提交" : "仍有仓库引用未关联到本人可核对的版本"));
    if (repeated) gaps.push("相同附件已用于其他申请，请说明对应范围");
    if (timeline?.same) gaps.push("发现相同填写，请注明本轮新增的工作");
    if (timeline?.flags.length && high) gaps.push(...timeReasons(timeline, p));
    if (timeline?.adjacent && high) gaps.push("相邻时段 " + timeline.adjacent + " 段，请核对起止边界");
    if (timeline && timeline.bulk > 3 && high) gaps.push("同期集中补填 " + timeline.bulk + " 条，请核对各段实际时间");
    if (missing) gaps.unshift("工作结果栏为空，请在原单写明实际进展、排查结果或未完成原因");
    if (work && Array.isArray(work.anomalyFlags) && work.anomalyFlags.length)
      gaps.push("本单另有 " + work.anomalyFlags.length + " 项提交规则提示，请核对原始时段");
    const uncertain = all.find(r => !supports(r));
    if (uncertain && !missing) gaps.push(describeFinding(uncertain).explanation);
    if (gaps.length) reason = [...new Set(gaps)].join("。").slice(0, 700);
    let reconciliation: ReturnType<typeof expenseCheck> | null = null;
    if (
      missing &&
      !investigation?.warnings.length &&
      unread.length === 0 &&
      missingRequiredResult(first, second) &&
      !high &&
      c.round === 1
    ) {
      verdict = "returned";
      const basis = describeFinding(first[0]!).explanation;
      reason = "「" + plainReview(work.content, 48) + "」的工作结果栏为空。" + basis.replace(/[。]+$/, "") +
        "。请在原单补上本轮进展、排查结果或尚未完成的原因，原有材料会保留。";
    } else if (!missing && strong && anchored && !gaps.length && all.every(supports)) {
      if (work && !high) {
        verdict = "approved";
        reason = "时间复算一致，材料已逐项定位，未发现待核对差异。";
      }
      const check = first[0]?.bill;
      if (bill && check && all.every((r) => JSON.stringify(r.bill) === JSON.stringify(check))) {
        const original = readings.filter((r) => !r.weak).map((r) => r.parts.map((v) => v.text).join("\n"));
        const [dup] = await this.db
          .select({ id: cases.id })
          .from(cases)
          .where(
            and(
              eq(cases.organizationId, org),
              ne(cases.entityId, c.entityId),
              eq(cases.kind, "reimbursement"),
              sql`${cases.facts}->>'invoiceKey' = ${digest(check.invoice)}`,
            ),
          )
          .limit(1);
        const [period] = p.periodId
          ? await this.db
              .select()
              .from(payPeriods)
              .where(
                and(
                  eq(payPeriods.id, p.periodId),
                  eq(payPeriods.organizationId, org),
                  eq(payPeriods.status, "open"),
                ),
              )
          : [];
        reconciliation = expenseCheck(check.total, check.refund, check.allocated, bill.amount);
        if (
          !dup &&
          !repeated &&
          period &&
          p.expense &&
          p.expenseCategory &&
          bill.title.startsWith("【" + p.expenseCategory + "】") &&
          p.currency === bill.currency &&
          check.currency === bill.currency &&
          bill.expenseDate === check.date &&
          original.some((text) => matchesReceipt(text, check)) &&
          original.length === 1 &&
          second.length > 0 &&
          exactAmount(bill.amount) <= exactAmount(p.expenseLimit)
        ) {
          if (reconciliation.matches) {
            verdict = "approved";
            reason = "凭证、币种、日期、退款和分摊余额一致，在财务授权范围内。";
          } else if (
            p.returnOverclaim &&
            c.round === 1 &&
            !reconciliation.balance.startsWith("-") &&
            exactAmount(bill.amount) > exactAmount(reconciliation.balance)
          ) {
            verdict = "returned";
            reason =
              "原件合计 " +
              check.total +
              "，减退款 " +
              check.refund +
              " 和已分摊 " +
              check.allocated +
              "，剩余 " +
              reconciliation.balance +
              " " +
              check.currency +
              "。本次申请超出 " +
              reconciliation.difference +
              "，请按原件核对金额或提供补充凭证，可申请人工复核。";
          } else {
            reason = "凭证余额与申请金额不同，请核对是否有部分报销或其他分摊。";
          }
        }
      }
    }
    if (work && verdict !== "returned") {
      reason = reviewSummary({ subject: work.content, outcome: work.result, seconds: work.netSeconds,
        findings: all, unread, gaps, github: gh, independent: independent.size, approved: verdict === "approved" }) || reason;
    }
    if (bill && verdict === "manual") {
      const detail = all[0] && describeFinding(all[0]);
      const scope = !p.expense ? "当前规则没有授权自动报销" :
        !first[0]?.bill ? "尚未从同一原件核齐票号、日期、币种、总额、退款与分摊" :
        !reconciliation ? "两次核对未得到一致的票据数据或尚缺可核实原件" : reason;
      reason = [...new Set([detail?.explanation, ...unread, scope, detail?.nextStep].filter(Boolean))].join("。").slice(0, 740);
    }
    const allowed =
      p.mode === "active" &&
      Number.parseInt(digest(c.entityId).slice(0, 6), 16) % 100 < p.rollout &&
      (verdict === "approved"
        ? bill
          ? p.expense
          : p.approve
        : verdict === "returned" && (bill ? p.expense && p.returnOverclaim : p.returnMissing));
    const findings = all.map((r, i) => ({
      pass: i < first.length ? "primary" : "countercheck",
      decision: r.decision,
      workload: r.workload ?? null,
      ...describeFinding(r),
      checks: r.checks.map(({ id, at, status, quote }) => ({ id, at, status, quoteHash: digest(quote) })),
    }));
    const saved = await this.finish(c, {
      facts: {
        ...(c.facts as object),
        ...facts,
        reconciliation,
        analysis: findings.map(({ pass, claim, explanation, nextStep, checks, workload }) => ({
          pass, claim, explanation, nextStep: verdict === "approved" ? undefined : nextStep, workload,
          citations: checks.map(({ at, status }) => ({ at: plainReview(at, 90), status })),
        })),
        invoiceKey: first[0]?.bill ? digest(first[0].bill.invoice) : null,
        secondary: second.length ? p.secondModel || provider.model : null,
      },
      findings,
      decision: verdict,
      reason,
      state: allowed ? "running" : p.mode === "shadow" ? "shadow" : "manual",
      ...(allowed ? {} : { lease: null }),
    });
    if (!allowed || !saved) return;
    const current = await resolveOrganizationAiProvider(this.db, org, this.config);
    if (
      !current ||
      provider.configurationVersion !== current.configurationVersion ||
      provider.model !== current.model
    )
      throw new MaterialUnavailable("模型配置已变化");
    if (branchGuards.length || investigation?.confirm) {
      const latest = await policyFor(this.db, org);
      if (latest.generation !== generation || !latest.policy.external || latest.policy.mode !== "active")
        throw new MaterialUnavailable("外链核验权限已改变，请重新核对");
      // The branch may have moved during model processing.
      await investigation?.confirm?.();
      for (const guard of branchGuards) await guard.confirm();
    }
    const automatic = {
      caseId: c.id,
      lease: c.lease!,
      proof: digest(saved.findings),
      modelVersion: provider.configurationVersion,
    };
    // Scoped to a leased case. Never persist this internal identity as an employee.
    const actor: AuthContext = {
      organizationId: org,
      membershipId: c.id,
      userId: c.id,
      displayName: "自动审核",
      timezone: owner.timezone,
      isOwner: false,
      grants: [{ permission: work ? "work.review" : "payroll.settle", scopeKind: "organization", scopeId: null }],
    };
    if (work)
      await new ApprovalService(this.db).decide(
        actor,
        c.requestId!,
        verdict === "returned" ? "returned" : "approved",
        reason,
        { automatic, expectedVersion: c.version },
      );
    else
      await new ReimbursementService(this.db).act(
        actor,
        c.entityId,
        {
          action: verdict === "returned" ? "return" : "approve",
          payPeriodId: p.periodId!,
          expectedVersion: c.version,
          note: reason,
        },
        automatic,
      );
  }
}
