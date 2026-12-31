import { receiptReview } from "./receipts.js";
import { correctionHistory } from "./submission-integrity.js";
import { commitClock, type CommitClock } from "./commit-clock.js";
import { deliveryReading, matchDelivery } from "./delivery-evidence.js";
import { focusEvidence, groupLogLines } from "./focused-evidence.js";
import { pendingProcess, processPrompt, tracedTask, type ProcessTrace } from "./process-check.js";
import { checkpointKey, readCheckpoints, saveCheckpoint } from "./checkpoints.js";
import { coveredTasks, hasOtherEvidence, requiresMoreThanCode, taskList, verifiedCorrection } from "./workload.js";
import { confirmedImages, needsHumanTimeCheck } from "./adjudication.js";
import { focusArtifact, textProof } from "./artifact-review.js";
import { durationLabel, describeFinding, plainReview, readingIssue, reviewSummary, timeReasons, type ReadLog } from "./explanation.js";
import { investigate } from "./investigation.js";
import { requestToolTurn } from "./tool-loop.js";
import { imageContext } from "./image-context.js";
import { maskEvidence as safeText } from "./github-files.js";
import { recoveryPlan, ReviewCapacity, ReviewWriteInterrupted } from "./recovery.js";
import { reconcilePending } from "./queue.js";
import { materialPlan } from "./material-plan.js";
import { branchSnapshot, comparableWork, contentGaps, linkedClaim, pinnedCommit } from "./corroboration.js";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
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
  organizationOwners,
  notifications,
  payPeriods,
} from "@workbench/db/schema";
import {
  exactAmount,
  reviewPolicySchema,
  normalizeReviewText,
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
  checkResultField, validateReading, verifyNarrative, verifyScope, type Result,
} from "./assessment.js";

import { coverageRepair, decodeWorkResponse, needsPlacementCheck, placementPrompt, repairInstruction, taskPointerRepair, workChecklist, workPrompt } from "./work-protocol.js";

function outputBudget(provider: EffectiveAiProvider, policy: ReviewPolicy, model: string, items: number, tasks: number) {
  const jsonOnly = provider.generationOptions.protocol === "openai_compatible" && /deepseek/i.test(model);
  // The response contains references and an explanation, never a second copy
  // of the evidence. Reserve extra space for each source and for reasoning models.
  const maxOutputTokens = Math.min(provider.maxOutputTokens, Math.floor(policy.contextTokens / 3),
    jsonOnly ? 4096 + items * 256 + Math.max(0, tasks - 4) * 192 : Infinity);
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
    if (Number(usage!.daily) + remaining.length > p.dailyCalls)
      throw new ReviewCapacity("滚动 24 小时的模型调用预算不足以完成本轮核验，系统将在次数恢复后重试");
    if (Number(usage!.tokens) + remaining.reduce((sum, n) => sum + n, 0) > p.monthlyTokens)
      throw new ReviewCapacity("滚动 31 天的 Token 余量不足以完成本轮核验，等待预算恢复");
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

export { matchesReceipt } from "./receipts.js";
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
  const tooSmall = () => new ReviewCapacity("上下文不足以核对原文及定位，请管理员调高审核预算");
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

const defaultPolicy = reviewPolicySchema.parse({});
function policyMinutes(field: "leaseMinutes" | "delayMinutes") {
  return sql`coalesce((select (policy ->> ${field}::text)::int from review_policies
    where organization_id = ${cases.organizationId} order by generation desc limit 1), ${defaultPolicy[field]}::int)`;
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
      const [guard] = await tx.select({ acquired: sql<boolean>`pg_try_advisory_xact_lock(497331, 7102)` })
        .from(sql`(values (1)) as singleton(n)`);
      if (!guard?.acquired) return null;
      const stale = await tx.select().from(cases).where(and(eq(cases.state, "running"),
        sql`${cases.updatedAt} <= ${now.toISOString()}::timestamptz - make_interval(mins => ${policyMinutes("leaseMinutes")})`))
        .for("update", { skipLocked: true });
      for (const lost of stale) {
        const { policy } = await policyFor(tx, lost.organizationId);
        const { retryAt } = recoveryPlan(new Error(), lost.attempts, now, policy);
        await tx.update(cases).set({
          state: "queued", lease: null, reason: "核验中断，系统将从上次已核实的位置重试，员工无需补交。",
          decision: null, findings: [], updatedAt: now,
          facts: sql`(${cases.facts} - 'analysis') || ${JSON.stringify({ reviewFinishedAt: null,
            retryAt: retryAt?.toISOString(), serviceIncident: true })}::jsonb`,
        }).where(eq(cases.id, lost.id));
      }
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
            sql`coalesce(${cases.eligibleAt}, ${cases.createdAt} + make_interval(mins => ${policyMinutes("delayMinutes")})) <= ${now.toISOString()}::timestamptz`,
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
      const { policy } = await policyFor(this.db, c.organizationId);
      const { reason, retryAt } = err instanceof ReviewConflict
        ? { reason: err.message, retryAt: null } : recoveryPlan(err, c.attempts, this.clock(), policy);
      const delayed = await this.finish(c, {
        state: retryAt ? "queued" : "manual", lease: null, decision: null, findings: [], reason,
      }, retryAt);
      if (delayed && retryAt && c.attempts >= policy.alertAfter) {
        const owners = await this.db.select({ id: organizationOwners.membershipId }).from(organizationOwners)
          .where(eq(organizationOwners.organizationId, c.organizationId));
        for (const owner of owners) await this.db.insert(notifications).values({
          organizationId: c.organizationId, recipientMembershipId: owner.id, severity: "warning",
          category: "review_service", title: "自动核验连续重试",
          body: "审核服务连续多次未完成。系统仍会按计划重试，请在服务异常中检查连接、额度和响应格式。",
          actionUrl: "/approvals/recheck", dedupeKey: "review-service:" + c.generation + ":" + this.clock().toISOString().slice(0,10),
        }).onConflictDoNothing();
      }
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
    facts: { resultProvided: boolean | undefined; investigation?: { scope: string } | undefined; commitClock?: CommitClock;
      timeline?: { resultPlacement?: { start:string; otherStart:string } } | undefined;
      processCheck?: ProcessTrace[]; tasks: { ref: string }[]; seconds?: number | undefined },
    items: Reading[],
    progress: { packets: number; reused: number; repairs: number },
    fields: { field:string; text:string }[] | undefined,
    second = false,
    processReview = false,
  ) {
    const model = second && p.secondModel ? p.secondModel : provider.model;
    const { jsonOnly, maxOutputTokens } = outputBudget(provider, p, model, items.length, facts.tasks.length);
    const refs = facts.tasks.map(t => t.ref);
    const claims = claimReferences(fields ?? claim);
    if (!claims.length) claims.push({ field: "申报", ref: "C1", text: "本次仅提交了材料，需从原件识别交付与实际工作" });
    const requiredEmpty = c.kind === "work_session" && p.requireResult && facts.resultProvided === false;
    const hasPair = c.kind === "work_session" && !!facts.timeline?.resultPlacement;
    const placementFields = hasPair ? {
      taskRef: claims.filter(v => v.field === "申报").map(v => v.ref),
      resultRef: claims.filter(v => v.field === "工作结果").map(v => v.ref),
    } : undefined;
    const header = { claims, facts, placementFields, requireResult: p.requireResult,
      resultField: requiredEmpty ? "required_empty" : facts.resultProvided ? "filled" : "optional" };
    const isWork = c.kind === "work_session";
    const instruction = (isWork ? workPrompt : reviewPrompt)(requiredEmpty, second, facts.investigation?.scope) +
      (hasPair ? placementPrompt : "") + (processReview ? processPrompt : "");
    const base = Buffer.byteLength(instruction) + maxOutputTokens + 512;
    const room = p.contextTokens - base - packetCost(header);
    if (room <= 0) throw new ReviewCapacity("审核上下文不足以容纳本单的时段和历史摘要，请管理员调高审核预算");
    // Budget the serialized, indexed payload including Chinese text, location
    // labels and escaped quotes. Re-split only when the actual index needs it.
    const prepare = (group: Reading[]) => {
      const packet = referencePacket(group);
      const content = JSON.stringify({ ...header, materials: packet.materials,
        ...(isWork ? { checklist:workChecklist(packet.materials,refs) } : {}) });
      return { group, packet, content, cost: base + Buffer.byteLength(content) };
    };
    let limit = Math.min(isWork ? 524288 : 262144, room);
    let prepared = packets(items, limit).map(prepare);
    while (prepared.some(v => v.cost > p.contextTokens)) {
      limit = Math.floor(limit / 2);
      if (limit < 128) throw new ReviewCapacity("当前窗口装不下单段材料及引用位置，请管理员调高审核上下文");
      prepared = packets(items, limit).map(prepare);
    }
    const results: Result[] = [];
    // Cached and live model responses must obey the same source and field
    // constraints. A terse result is still a filled field.
    const validate = (raw: string, { group, packet }: typeof prepared[number]) => {
      const reading = validateReading(raw, group, claims, packet, isWork, refs);
      if (isWork) checkResultField(reading, requiredEmpty);
      const result = verifyNarrative(verifyScope(reading, facts.investigation?.scope), isWork, facts.seconds, claim, facts.commitClock);
      if (hasPair && (!result.placement || needsPlacementCheck(result.explanation, facts.timeline?.resultPlacement)))
        throw new InvalidAssessment("缺少结果归属核对，请补全 placement 并说明两栏分别对应什么、是否存在延续");
      return result;
    };
    const keys = prepared.map((v,i) => checkpointKey(c, provider.configurationVersion, model, instruction, v.content, i));
    const cached = await readCheckpoints(this.db, c.organizationId, keys);
    const reuse = prepared.map((request, index) => {
      const raw = cached.get(keys[index]!);
      if (!raw) return;
      try {
        return validate(raw, request);
      } catch { return; }
    });
    progress.packets += prepared.length;
    const costs = prepared.map((v,i) => reuse[i] ? 0 : v.cost);
    for (const [index, request] of prepared.entries()) {
      const { packet, content } = request;
      if (reuse[index]) {
        progress.reused++;
        results.push(reuse[index]!);
        continue;
      }
      // Retry only the rejected packet. Never replay successful lookups or
      // trust unvalidated model text as instructions for the next call.
      let correction = "", question = content;
      let repair: ReturnType<typeof coverageRepair>;
      let pointer: ReturnType<typeof taskPointerRepair>;
      for (let turn = 0; turn < 2; turn++) {
        const purpose = turn ? "repair" : processReview ? "process_check" : second ? "countercheck" : "review";
        const requestCost = base + Buffer.byteLength(question) + Buffer.byteLength(correction);
        if (requestCost > p.contextTokens) throw new ReviewCapacity("本包引用校验超出当前上下文，请管理员调高审核预算");
        const id = await reserve(this.db, c, p, model, purpose, requestCost, [requestCost, ...costs.slice(index + 1).filter(Boolean)], this.clock());
        const t = Date.now();
        let raw = "";
        try {
          const payload = await requestAiChatCompletion(
            {
              ...provider, model, maxOutputTokens,
              generationOptions: {
                ...provider.generationOptions,
                ...(jsonOnly ? { responseFormat: "json_object" as const,
                  extraBody: { ...provider.generationOptions.extraBody, thinking: { type: "disabled" } } } : {}),
                requestTimeoutMs: provider.generationOptions.requestTimeoutMs,
              },
            },
            [{ role: "system", content: instruction + correction }, { role: "user", content:question }],
            this.fetcher,
          );
          await this.db.update(reviewUsage).set({
            status: "received", elapsed: Date.now() - t,
            input: payload.usage?.prompt_tokens ?? null, output: payload.usage?.completion_tokens ?? null,
            providerId: payload.id ?? null,
          }).where(eq(reviewUsage.id, id));
          raw = payload.content;
          const canonical = pointer ? pointer.apply(raw) : isWork ? decodeWorkResponse(raw, packet, refs, repair?.retained) : raw;
          const assessed = validate(canonical, request);
          results.push(assessed);
          await saveCheckpoint(this.db, c.organizationId, keys[index]!, canonical, p.checkpointHours);
          break;
        } catch (e) {
          if (e instanceof InvalidAssessment) {
            e.phase = processReview ? "投入核对" : second ? "独立复核" : "初核";
            if (turn) throw e;
            progress.repairs++;
            const pick = isWork ? taskPointerRepair(raw,packet,refs,e.hint) : undefined;
            if (pick) {
              const narrow = JSON.stringify({claims, tasks:facts.tasks, ...pick.question});
              if (Buffer.byteLength(narrow) + Buffer.byteLength(pick.instruction) < Buffer.byteLength(content)) {
                pointer = pick;
                question = narrow;
                correction = pick.instruction;
                continue;
              }
            }
            const plan = isWork ? coverageRepair(raw, packet, refs, e.hint) : undefined;
            if (plan) {
              const narrow = JSON.stringify({ ...header, checked:plan.checked, materials:plan.missing,
                checklist:workChecklist(plan.missing,refs) });
              if (base + Buffer.byteLength(narrow) + Buffer.byteLength(plan.instruction) <= p.contextTokens) {
                repair = plan;
                question = narrow;
                correction = plan.instruction;
                continue;
              }
            }
            correction = repairInstruction(packet, refs, e.hint, isWork);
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
    const timeline = checked ? { ...(timeFacts as Omit<typeof checked,"memory">), batchMinutes: p.batchMinutes } : null;
    const evidence = await evidenceFor(this.db, org, c.kind, c.entityId);
    if (evidenceFingerprint(evidence) !== c.evidenceKey)
      throw new MaterialUnavailable("材料版本有变化，需重新核验");
    const reusedFile = await duplicate(
      this.db,
      c,
      evidence.flatMap((r) => (r.sha256 ? [r.sha256] : [])),
    );
    const progress = { packets: 0, reused: 0, repairs: 0 };
    const tasks = work ? taskList(work.content) : [];
    const writingHints = work ? contentGaps(work.content, work.result, work.netSeconds, p.workReviewMinutes) : [];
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
    for (const item of sources) {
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
        const excerpts = reading.parts.flatMap(v => v.at === "text" && v.score === undefined
          ? v.text.split(/\r?\n/).filter(s => s.trim()).map(text => ({ ...v, text })) : [v]);
        const r = { ...reading, parts: excerpts.map((v, index) => ({
          ...v, text: safeText(v.text),
          at: v.score === undefined ? (v.at === "text" ? "文本第 " + (index + 1) + " 段" : v.at) : (v.at === "image" ? "截图" : v.at) + " · 第 " + (index + 1) + " 行",
        })) };
        if (!r.parts.some(part => part.text.replaceAll("[已隐去]", "").trim())) throw new MaterialUnavailable("该项没有可辨认的正文");
        readings.push(work ? { ...r, parts:groupLogLines(r.parts) } : r);
        const image = imageContext(r);
        evidenceLog.push({
          source: r.source,
          status: image?.announcement ? "识别到沟通文字" : image?.fragmented ? "图片文字较零散" : r.parts.some(v => v.score !== undefined) ? "已识别图片" : r.weak ? "已读 · 辅助" : "已读取",
          locations: r.parts.some(v => v.score !== undefined) ? ["识别到 " + r.parts.filter(v => v.score !== undefined).length + " 行文字"] : r.parts.map((part) => part.at).slice(0, 5),
        });
      } catch (err) {
        const detail = err instanceof MaterialUnavailable ? err.message : "读取服务暂时中断，员工无需补交";
        evidenceLog.push({ source, status: "未读", reason: detail });
        if (!(err instanceof MaterialUnavailable) && !(err instanceof z.ZodError) && !(err instanceof SyntaxError))
          transient = true;
      }
    }
    const unread = readingIssue(evidenceLog, sources.length);
    if (transient && !readings.length) throw Object.assign(new Error("读取暂时失败"), { retryable: true });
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
      branchHistory: branchGuards.flatMap(g => g.history ? [g.history] : []),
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
    const receipt = reusedFile && work ? await matchDelivery(this.db, c, evidence, undefined, readings) : undefined;
    const repeated = reusedFile && !receipt;
    if (receipt) readings.push(deliveryReading(c, receipt));
    const discovery = investigation?.reading;
    if (investigation?.activity) readings.push(investigation.activity);
    if (investigation?.release) readings.push(investigation.release);
    if (discovery) readings.push(discovery);
    const unpinned = referenceCount && !evidence.length && !pinned && (!discovery || discovery.weak) && !investigation?.activity;
    const verifiedCode = discovery && !discovery.weak;
    // Only waive the duplicated-field hint, never a missing, trivial or repetitive
    // description. The second review and quote checks still apply.
    const concreteRepeat = verifiedCode && work && writingHints.length === 1 &&
      normalizeReviewText(work.content) === normalizeReviewText(work.result) &&
      normalizeReviewText(work.content).length >= 6;
    const writingReview = !concreteRepeat && !!writingHints.length;
    const read = readings.length;
    if (!read && claim.trim()) {
      readings.push({
        id: c.entityId,
        version: c.version,
        source: "申报正文",
        weak: true,
        parts: [{ at: "原文", text: claim.replaceAll("[已隐去]", "").replace(/工作结果=|阻塞=|下一步=/g, "").trim() || "仅提交链接，尚未核实相关原件" }],
        fingerprint: digest(claim),
      });
      evidenceLog.push({ source: "申报正文", status: "仅本人陈述" });
      gaps.push(work ? "缺少独立材料，可补充工作链接、截图或文档，再申请核对" : "本单只读到报销说明，未取得可核对的票据原文");
    }
    if (!readings.length) gaps.push("凭证未能读取，请核对原件格式、权限和清晰度");
    const facts = {
      submittedAt: (work?.submittedAt ?? bill?.submittedAt ?? c.createdAt).toISOString(),
      tasks, progress, activityProof: investigation?.activity?.fingerprint,
      investigation: investigation?.log,
      commitClock: work ? commitClock(work, owner.timezone, investigation?.log.github?.named) : undefined,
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
      repeated, receipt: receipt ?? null,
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
      citationProtocol: work ? 5 : 3,
      reviewLimit: outputBudget(provider, p, provider.model, readings.length, tasks.length).maxOutputTokens,
    };
    // Keep coverage and time checks even if a provider or a quota fails.
    const snapshot = await this.db
      .update(cases)
      .set({ facts: { ...(c.facts as object), ...facts } })
      .where(and(eq(cases.id, c.id), eq(cases.state, "running"), eq(cases.lease, c.lease!)))
      .returning({ id: cases.id });
    if (!snapshot.length) return;
    const gh = investigation?.log.github;
    const previousIssue = work ? await correctionHistory(this.db, c) : undefined;
    const context = {
      ...facts,
      amendment: c.round > 1 && previousIssue !== "withdrawn" ? {
        previousGap: previousIssue,
        question: previousIssue === "result" && work?.result.trim()
          ? "上轮结果栏为空，这次已经填写。只核对本次填写是否对应本单工作和原件，不重复索要填写。"
          : plainReview(safeText(String((c.facts as { previousReason?: string }).previousReason ?? "")), 260),
        rule: "先核对原单补交是否解决了上次指出的问题。上次意见是待验证的疑问，不是证据。已经提供的材料不重复索要。",
      } : undefined,
      ...(memory?.packet ? { memory: memory.packet } : {}),
      // Do not prime the model with writing hints from the submission form.
      gaps: undefined, progress: undefined, activityProof: undefined, modelVersion: undefined, model: undefined, prompt: undefined, reviewLimit: undefined,
      timeline: timeline ? { ...timeline, versionKey: undefined, discrepancies: undefined } : undefined,
      // Do not repeat a long commit list or internal proof digests in each packet.
      investigation: investigation ? { ...investigation.log, tools: undefined, planner: undefined, github: gh ? { ...gh, commits: undefined } : undefined } : undefined,
      scopeKey: undefined, discoveryProof: undefined, inlineProof: undefined, materials: undefined, receipt: undefined,
    };
    const fields = work ? [
      { field:"申报", text:safeText(work.content) }, { field:"工作结果", text:safeText(work.result) },
      { field:"阻塞", text:safeText(work.blockers) }, { field:"下一步", text:safeText(work.nextStep) },
    ] : undefined;
    let first = await this.inspect(c, p, provider, claim, context, readings, progress, fields);
    const flags = Array.isArray(work?.anomalyFlags) ? work.anomalyFlags : [];
    const hard = !!(repeated || (timeline && needsHumanTimeCheck(timeline)) ||
      flags.some(f => f !== "gross_duration_over_16_hours"));
    const unusual = !!(timeline && (timeline.flags.length || timeline.adjacent || timeline.bulk >= p.batchCount));
    const missing = !!work && p.requireResult && !work.result.trim();
    const supports = (r: Result) => r.decision === "supported" && (!r.gap || r.gap === "none") &&
      (!work || r.workload === "consistent") && !r.checks.some(v => v.status === "contradicts");
    const noChecks = gh?.commits.some(v => !v.checks) ?? false;
    const textFile = readings.some(r => r.parts.some(v => /^(?:文本|压缩包)第 /.test(v.at)));
    const hasOcr = readings.some(r => r.parts.some(part => part.score !== undefined));
    const thin = requiresMoreThanCode(gh?.pace, work?.netSeconds ?? 0, p.workReviewMinutes);
    const web = readings.some(r => r.weak && (r.source === "腾讯文档" || (r.source.includes(".") && r.source !== "github.com")));
    const needsIndependentPass = !!(bill || hard || unusual || missing || timeline?.resultPlacement || flags.length || !read ||
      tasks.length > 1 || writingReview || web || textFile || hasOcr || thin || unread.length || investigation?.warnings.length ||
      (verifiedCode && (noChecks || gh?.pace?.patchGaps)) || work && work.netSeconds >= p.workReviewMinutes * 60 ||
      readings.every(r => r.weak) || !first.every(supports) || first.some(r => r.checks.some(v => v.status === "unknown")));
    let second = first.length && needsIndependentPass
      ? await this.inspect(c, p, provider, claim, context, readings, progress, fields, true)
      : [];
    const eligible = gh?.commits.filter(c => c.strong || c.corroborated)
      .map(c => "GitHub 提交 " + c.sha.slice(0,12)) ?? [];
    const eligibleCheck = (check: Result["checks"][number]) => check.id !== discovery?.id ||
      check.status !== "supports" || (eligible.some(where => check.at === where || check.at.startsWith(where + " · ")) &&
        (!check.at.includes(" · 用例回执 ") || !!gh?.testLocations?.includes(check.at)));
    // The exact named and verified dependency delta can support its own task
    // only alongside another independently verified, substantive commit.
    const supportsPackage = (ref:string, check:Result["checks"][number]) => {
      if (!verifiedCode || !gh?.packageLocations?.includes(check.at) || check.id !== discovery?.id) return false;
      const name = check.at.split(" · 依赖版本 ")[1];
      return !!name && tasks.some(t => t.ref === ref && t.text.toLowerCase().includes(name));
    };
    // A genuine contradiction, an unread source, a large unaccounted span,
    // or a disputed amendment must not turn into a vote for approval. Only
    // ask an independent reader about a concrete unexamined sequence.
    const findUnexaminedProcess = () => work && verifiedCode && discovery && gh?.processes?.length &&
        !hard && !thin && !unusual && !missing && !transient && !timeline?.resultPlacement &&
        !unread.length && !gaps.length && !investigation?.warnings.length && !writingReview &&
        work.netSeconds < p.workReviewMinutes * 60 && first.length === 1 && second.length === 1 &&
        (!previousIssue || previousIssue === "withdrawn" || previousIssue === "result")
      ? pendingProcess([first[0]!, second[0]!], discovery.id, gh.processes, tasks.map(t => t.ref),
          (ref, c) => eligibleCheck(c) || supportsPackage(ref, c)) : undefined;
    let process = findUnexaminedProcess();
    const focusedCheck = work && !process && !hard && !missing && !transient && !timeline?.resultPlacement && first.length === 1 && second.length === 1
      ? (textFile && !repeated && !unread.length && !investigation?.warnings.length
        ? focusArtifact(readings, [first[0]!,second[0]!], work.content, work.result, thin) : undefined)
        ?? focusEvidence(readings, [first, second], claim, verifiedCode && eligible.length
          ? check => eligibleCheck(check) && readings.some(r => r.id === check.id && !r.weak) : undefined) : undefined;
    const summarizeReadings = () => [...first, ...second].map(r => ({
      decision:r.decision, gap:r.gap, workload:r.workload, reason:plainReview(r.explanation,240),
      checks:r.checks.map(v => ({ at:plainReview(v.at,80), status:v.status, quoteHash:digest(v.quote) })),
    }));
    const priorReadings = focusedCheck ? summarizeReadings() : undefined;
    if (focusedCheck) {
      // Keep the routing decision out of the request. Each reopened reader
      // sees the full original packet and locators but no prior conclusions.
      const { reviewSlots, ...locators } = focusedCheck;
      const focused = { ...context, focusedCheck: locators };
      if (reviewSlots.includes(0)) first = await this.inspect(c, p, provider, claim, focused, readings, progress, fields);
      if (reviewSlots.includes(1)) second = await this.inspect(c, p, provider, claim, focused, readings, progress, fields, true);
      process = findUnexaminedProcess();
    }
    let processCheck;
    if (process && discovery) {
      const fresh = await this.inspect(c, p, provider, claim, { ...context, processCheck: process.traces },
        readings, progress, fields, process.slot === 1, true);
      const answer = fresh.length === 1 ? fresh[0] : undefined;
      const { target } = process;
      const related = answer && process.traces.map(trace => tracedTask(answer, discovery.id, trace, target)).find(Boolean);
      const complete = !!answer && !!related && supports(answer) &&
        tasks.every(t => answer.tasks?.some(v => v.ref === t.ref && v.status === "supports" &&
          v.checks.some(check => check.id === discovery.id && check.status === "supports" &&
            (eligibleCheck(check) || supportsPackage(v.ref, check)))));
      processCheck = { priorReadings: summarizeReadings(), resolved: complete, task: related, slot: process.slot,
        readings: fresh.map(r => ({ decision: r.decision, workload: r.workload, gap: r.gap,
          reason: plainReview(r.explanation, 240),
          checks: r.checks.map(v => ({ at: plainReview(v.at, 80), status: v.status, quoteHash: digest(v.quote) })) })) };
      if (complete) {
        if (process.slot === 0) first = fresh;
        else second = fresh;
      }
    }
    let verdict = "manual",
      reason = "核验未完成，请查看各项核对结果。";
    const all = [...first, ...second];
    const observed = second.length ? [first, second] : [first];
    let passes = observed;
    const independent = new Set(readings.filter(r => !r.weak).map(r => r.id));
    if (work && hasOcr) {
      for (const id of confirmedImages(readings, first, second, work.content, work.result))
        if (id !== receipt?.fileId) independent.add(id);
    }
    // A readable online original can corroborate a task after double citation
    // and a matching re-read. A login screen or a URL string can never do so.
    const verifiedPages: Reading[] = [];
    if (web && work && second.length) for (const r of readings) {
      if (!r.weak || r.source === "github.com" || !(r.source === "腾讯文档" || r.source.includes("."))) continue;
      const cited = passes.map(pass => pass.flatMap(result => result.checks.filter(v =>
        v.id === r.id && v.status === "supports" && v.quote.length >= 4)));
      if (!cited.every(items => items.length && linkedClaim(work.content, work.result, items.map(v => v.quote))) ||
          !cited[0]!.some(a => cited[1]!.some(b => b.at === a.at && b.quote === a.quote))) continue;
      if (!r.parts.some(v => v.at.startsWith("版本 ") || /(?:20\d\d[年./-]\d{1,2}[月./-]\d{1,2}|\d{1,2}:\d{2}|版本号|修订记录)/u.test(v.text))) continue;
      independent.add(r.id);
      verifiedPages.push(r);
    }
    if (work && textFile && second.length) {
      const proof = textProof(readings, first, second, work.content, work.result);
      for (const id of proof.ids) independent.add(id);
      if (proof.ids.length) passes = passes.map(pass => pass.map(r => ({
        ...r, checks: r.checks.filter(c => proof.allows(c)),
        tasks: r.tasks?.map(t => ({ ...t, checks:t.checks.filter(c => proof.allows(c,t.ref)) })),
      })));
    }
    // A verified change elsewhere in the project must not lend its authority
    // to a merge, a generated file or another SHA cited by the model.
    if (discovery && gh && independent.has(discovery.id)) {
      // Restrict each task separately. Retain the full original for the audit log.
      passes = passes.map(pass => pass.map(r => ({
        ...r, checks: r.checks.filter(eligibleCheck),
        tasks: r.tasks?.map(t => ({ ...t, checks: t.checks.filter(check => eligibleCheck(check) || supportsPackage(t.ref,check)) })),
      })));
      const covered = passes.every(pass => pass.some(result => result.checks.some(v =>
        v.id === discovery.id && v.status === "supports")));
      if (!covered) independent.delete(discovery.id);
    }
    const other = hasOtherEvidence(readings, independent, passes);
    const alternatives = !!work && !!second.length && passes.every(pass =>
      pass.some(r => r.checks.some(v => independent.has(v.id) && v.status === "supports")) &&
      coveredTasks(tasks, pass, independent));
    const strong = !!first.length && read > 0 && independent.size > 0 &&
      (!needsIndependentPass || second.length > 0);
    const anchored = !work || passes.every(pass => {
      const cited = pass.flatMap(r => r.checks.filter(v => independent.has(v.id) &&
        v.status === "supports" && v.quote.trim().length >= 4).map(v => v.quote));
      const textual = linkedClaim(work.content.replace(/https?:\/\/\S+/gi, ""), work.result || work.content, cited);
      const taskBound = tasks.length && pass.some(r => r.tasks?.length) && coveredTasks(tasks, pass, independent);
      const materialOnly = !tasks.length && !!verifiedCode && !!gh?.pace?.substantiveCommits &&
        !!second.length && pass.every(r => r.workload === "consistent" && r.decision === "supported") &&
        pass.some(r => r.checks.some(v => v.id === discovery?.id && v.status === "supports"));
      return !!cited.length && !!(materialOnly || textual || (taskBound && alternatives && pass.every(r => r.workload === "consistent")));
    });
    if (unpinned && !verifiedPages.length && !alternatives) gaps.push("尚未核实链接中的交付版本");
    const otherSourceSufficient = alternatives && anchored && all.every(supports) && (!thin || other);
    if (transient && !otherSourceSufficient)
      throw Object.assign(new Error("读取暂时失败"), { retryable: true });
    if (!otherSourceSufficient) gaps.push(...unread, ...(investigation?.warnings ?? []));
    if (!missing && work && !independent.size && !unread.length) {
      if (hasOcr) gaps.push("两轮尚未在截图中读到一致的操作与结果，已保留可辨认的内容");
      else if (textFile) gaps.push("已读附件。系统还不能把同一份原件里的具体操作和实际反馈相互印证，审核员可对照原件直接确认");
      else if (gh?.count) gaps.push("已查到 " + gh.count + " 次提交，尚不能独立对应本次交付");
      else if (web) gaps.push("已读取网页，尚未获得与本次交付相符的可核对版本");
      else gaps.push("缺少独立材料，本次只读到申报说明");
    }
    if (!missing && work && !anchored && independent.size)
      gaps.push("已定位的内容没有同时说明本次操作和实际结果，请核对本轮验证到哪一步");
    if (work && !passes.every(pass => coveredTasks(tasks, pass, independent))) {
      const item = tasks.find(t => passes.some(pass => !coveredTasks([t],pass,independent)));
      const subject = item && plainReview(safeText(item.text),42);
      const conflict = all.some(r => r.tasks?.some(t => t.status === "contradicts"));
      gaps.push(conflict ? "两轮核对发现相反证据，请先核对原件版本和时间" :
        (subject ? "「" + subject + "」这项" : "这项") +
        "任务未在两轮中都找到能独立印证的原件。请先核对已有材料中与该项直接对应的操作和结果，无需整单重交");
    }
    if (work && thin && !other)
      gaps.push("本次申报 " + durationLabel(work.netSeconds) + "，已核对的改动时间点不足以单独说明整段投入");
    if (work && !missing && !anchored && !tasks.length && !work.result.replace(/https?:\/\/\S+/gi, "").trim())
      gaps.push("本单只有链接，尚不能从申报中定位本人负责的事项");
    if (work && writingReview && !alternatives && !gaps.length) gaps.push("请核对本轮实际完成的步骤，区分已经完成的工作和后续计划");
    const ambiguousBranch = unread.some(s => /简称有多项匹配/.test(s));
    const opticalFailure = hasOcr && readings.some(r => {
      const image = imageContext(r);
      return image?.fragmented && !image.announcement && image.readable < 2;
    });
    const blocker = (opticalFailure && !otherSourceSufficient) || unread.some(s => !/简称有多项匹配/.test(s)) || !!investigation?.warnings.length;
    if (ambiguousBranch && !other) gaps.push("本单的分支简称对应多个候选版本");
    if (repeated) gaps.push("相同附件已用于其他申请，请核对两次使用的范围");
    if (timeline?.same) gaps.push("发现相同填写，请核对本轮新增的工作");
    if (timeline?.flags.length && hard) gaps.push(...timeReasons(timeline, p));
    if (missing) gaps.unshift("工作结果栏为空，请在原单写明实际进展、排查结果或未完成原因");
    if (timeline?.resultPlacement)
      gaps.unshift("结果栏与同日 " + timeline.resultPlacement.otherStart + " 开始的工时互相对应，请核对两次进展是否写反");
    if (flags.length && hard) gaps.push("本单另有 " + flags.length + " 项提交规则提示，请核对原始时段");
    const uncertain = all.find(r => !supports(r));
    if (uncertain && !missing) gaps.push(describeFinding(uncertain).explanation);
    if (gaps.length) reason = [...new Set(gaps)].join("。").slice(0, 700);
    const correction = work && timeline && verifiedCorrection({
      primary: passes[0] ?? [], counter: passes[1] ?? [], text: [work.content, work.result, work.blockers].join("\n"),
      zone: owner.timezone, seconds: work.netSeconds, round: c.round,
      maxRounds: p.maxReturnRounds,
      previous: previousIssue, placement: timeline.resultPlacement, independent,
      parallel: work.parallelWork, overlaps: timeline.overlaps, missing, systemBlocked: blocker,
      dispute: repeated || timeline.flags.includes("时长与休息算式不符") ||
        all.some(r => r.gap === "dispute" || r.gap === "system" || r.tasks?.some(t => t.status === "contradicts")),
      thin: gh?.pace, ambiguousBranch,
    });
    const finance = bill ? await receiptReview(readings, bill, p.currency, first, second, this.clock(), fetch, p.maxQuoteAgeDays) : null;
    const reconciliation = finance?.comparison ?? null;
    if (correction) {
      verdict = "returned";
      reason = correction.reason;
    } else if (!missing && strong && anchored && !gaps.length && all.every(supports)) {
      if (work && !hard) {
        verdict = "approved";
        reason = "时间复算一致，材料已逐项定位，未发现待核对差异。";
      }
      const check = first[0]?.bill;
      if (bill && check && finance?.auto && reconciliation) {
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
        findings: all, unread: otherSourceSufficient ? [] : unread, gaps, github: gh, independent: independent.size, approved: verdict === "approved" }) || reason;
    }
    if (work && receipt && !reason.includes("合并邮件") && !reason.includes("合并通知"))
      reason = "已核对同一封邮件包含 " + receipt.count + " 条通知，共用截图无需重传。" + reason;
    if (work && verdict === "manual" && timeline?.resultPlacement) {
      const { start, otherStart } = timeline.resultPlacement;
      reason = start + " 与 " + otherStart + " 两条工时的结果栏分别对应另一条的工作。请先确认是否填反，或是否存在跨时段延续。" + reason;
    }
    if (work && facts.commitClock && (facts.commitClock.before || facts.commitClock.after) &&
        (verdict === "manual" || correction?.code === "duration" || correction?.code === "evidence")) {
      const timing = facts.commitClock.description;
      reason = verdict === "returned" ? reason.replace(/^(需补正 · [^。]+。)/u, "$1" + timing) : timing + reason;
    }
    if (bill && verdict === "manual") {
      const detail = all[0] && describeFinding(all[0]);
      const scope = !p.expense ? "本单保留财务审批权限" :
        !first[0]?.bill ? "尚未从同一原件核齐票号、日期、币种、总额、退款与分摊" :
        !reconciliation ? "两次核对未得到一致的票据数据或尚缺可核实原件" : reason;
      reason = [...new Set([finance?.issue, detail?.explanation, ...unread, scope, detail?.nextStep].filter(Boolean))].join("。").slice(0, 740);
    }
    const allowed =
      p.mode === "active" &&
      Number.parseInt(digest(c.entityId).slice(0, 6), 16) % 100 < p.rollout &&
      (verdict === "approved"
        ? bill
          ? p.expense
          : p.approve
        : verdict === "returned" && (bill ? p.expense && p.returnOverclaim : p.returnMissing));
    if (!allowed && p.mode === "active" && verdict !== "manual") {
      const disabled = verdict === "approved" ? (bill ? !p.expense : !p.approve) : (bill ? !p.returnOverclaim : !p.returnMissing);
      const scope = disabled ? "本组织未授权此类自动处理" : "本单在自动处理比例之外";
      reason = scope + "，请审批人确认。AI 建议" + (verdict === "approved" ? "通过" : "补正") + "。" + reason;
    }
    const findings = all.map((r, i) => ({
      pass: i < first.length ? "primary" : "countercheck",
      decision: r.decision,
      workload: r.workload ?? null,
      gap: r.gap,
      placement: r.placement ?? undefined,
      gapTaskRef: r.gapTaskRef ?? undefined,
      tasks: r.tasks?.map(t => ({ ref: t.ref, status: t.status, missing: t.missing,
        reason: plainReview(t.reason, 220), locations: t.checks.map(c => plainReview(c.at, 85)) })),
      ...describeFinding(r),
      checks: r.checks.map(({ id, at, status, quote }) => ({ id, at, status, quoteHash: digest(quote) })),
    }));
    const saved = await this.finish(c, {
      facts: {
        ...(c.facts as object),
        ...facts,
        reconciliation, finance, processCheck: processCheck ?? null,
        focusedCheck: focusedCheck ? { ...focusedCheck, priorReadings } : null,
        correction: correction?.code, priorIssueChecked: previousIssue, independentPassRequired: needsIndependentPass,
        pageProof: verifiedPages.map(r => ({ id: r.id, fingerprint: r.fingerprint })),
        taskCoverage: findings.map(({ pass, tasks }) => ({ pass, tasks })),
        analysis: findings.map(({ pass, claim, explanation, nextStep, checks, workload }) => ({
          pass, claim, explanation, nextStep: verdict === "approved" ? undefined : nextStep, workload,
          citations: checks.map(({ id, at, status }) => ({ at: plainReview(at, 90), status,
            source: readings.find(item => item.id === id)?.source, material: readings.findIndex(item => item.id === id) + 1 })),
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
    if (branchGuards.length || investigation?.confirm || verifiedPages.length) {
      const latest = await policyFor(this.db, org);
      if (latest.generation !== generation || !latest.policy.external || latest.policy.mode !== "active")
        throw new MaterialUnavailable("外链核验权限已改变，请重新核对");
      // The branch may have moved during model processing.
      await investigation?.confirm?.();
      for (const guard of branchGuards) await guard.confirm();
      for (const page of verifiedPages) {
        const source = sources.find(s => s.id === page.id)!;
        const live = await readMaterial(this.db, this.config, source, projects, c.membershipId, latest.policy.external,
          work, latest.policy.approvedHosts, latest.policy.githubBindings);
        if (live.fingerprint !== page.fingerprint) throw new Error("在线原件更新，重新核对变化部分");
      }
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
    try {
      if (work) {
        await new ApprovalService(this.db).decide(
          actor, c.requestId!, verdict === "returned" ? "returned" : "approved",
          reason, { automatic, expectedVersion: c.version },
        );
      } else {
        await new ReimbursementService(this.db).act(actor, c.entityId, {
          action: verdict === "returned" ? "return" : "approve",
          payPeriodId: p.periodId!, expectedVersion: c.version, note: reason,
        }, automatic);
      }
    } catch (err) {
      // A changed version or authorization must keep its original disposition.
      // Only a technical failure of the write belongs in the retry queue.
      if (err instanceof ReviewConflict || err instanceof MaterialUnavailable ||
          err instanceof Error && /Conflict|NotFound/.test(err.name)) throw err;
      throw new ReviewWriteInterrupted("approval write", { cause: err });
    }
  }
}
