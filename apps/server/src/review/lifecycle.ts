import { activityReading, projectEvents } from "./investigation.js";
import { checkResultPlacement, correctionHistory, differentIssue } from "./submission-integrity.js";
import { matchDelivery, type SharedNotice } from "./delivery-evidence.js";
import { needsHumanTimeCheck } from "./adjudication.js";
import { actorScope, authorizedBinding } from "./github-activity.js";
import { reviewMemory } from "../memory/review.js";
import { pinnedCommit, branchSnapshot } from "./corroboration.js";
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNull, like, ne, gt, lt, or, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  attachments,
  attachmentLinks,
  auditLogs,
  notifications,
  reviewCases as cases,
  reviewPolicies,
  reviewTemplateVersions as templates,
  workSessions,
  workBreaks,
  organizations,
  orgMemberships,
  organizationAiSettings,
  workSessionProjectLinks,
} from "@workbench/db/schema";
import {
  reviewPolicySchema,
  reviewTemplates,
  noticeCategory,
  reviewTime,
  historyWindowDays,
  type ReviewPolicy,
  type ReviewNotice,
} from "@workbench/shared";

export type Store = Pick<Database, "select" | "insert" | "update" | "execute">;
export type ReviewCase = typeof cases.$inferSelect;
type Target = { id: string; organizationId: string; membershipId: string; version: number; submittedAt?: Date | null };
export const active = ["queued", "running", "manual", "shadow", "returned", "appealed"];
export class ReviewConflict extends Error {
  readonly statusCode = 409;
}
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function policyFor(db: Pick<Database, "select">, org: string) {
  const [row] = await db
    .select()
    .from(reviewPolicies)
    .where(eq(reviewPolicies.organizationId, org))
    .orderBy(desc(reviewPolicies.generation))
    .limit(1);
  return { generation: row?.generation ?? 0, policy: reviewPolicySchema.parse(row?.policy ?? { external: process.env.REVIEW_PUBLIC_WEB_ORG === org }) };
}
export async function evidenceFor(db: Pick<Database, "select">, org: string, kind: string, id: string) {
  const rows = await db
    .select({ a: attachments })
    .from(attachmentLinks)
    .innerJoin(attachments, eq(attachments.id, attachmentLinks.attachmentId))
    .where(
      and(
        eq(attachmentLinks.entityType, kind),
        eq(attachmentLinks.entityId, id),
        eq(attachments.organizationId, org),
        ne(attachments.visibility, "private"),
        isNull(attachments.deletedAt),
      ),
    )
    .orderBy(attachments.id);
  return rows.map((r) => r.a);
}
export const evidenceFingerprint = (rows: Awaited<ReturnType<typeof evidenceFor>>) =>
  digest(
    rows.map((r) => [r.id, r.version, r.status, r.visibility, r.sha256, r.externalUrl, r.textContent, r.note]),
  );
export const matching = (org: string, kind: string, id: string) =>
  and(eq(cases.organizationId, org), eq(cases.kind, kind as ReviewCase["kind"]), eq(cases.entityId, id));
export async function retire(db: Store, org: string, kind: string, id: string) {
  await db
    .update(cases)
    .set({ state: "superseded", updatedAt: new Date(), lease: null })
    .where(and(matching(org, kind, id), inArray(cases.state, active)));
  await db
    .update(notifications)
    .set({ readAt: new Date(), handledAt: new Date(), digestAt: null })
    .where(
      and(
        eq(notifications.organizationId, org),
        or(
          like(notifications.dedupeKey, "review:" + id + ":%"),
          kind === "work_session"
            ? like(notifications.dedupeKey, "work-submission-overdue:" + id + ":%")
            : undefined,
        ),
        isNull(notifications.handledAt),
      ),
    );
}

export async function enqueue(
  db: Store,
  kind: ReviewCase["kind"],
  item: Target,
  requestId?: string,
  manual = false,
) {
  const { organizationId: org, id } = item;
  const [prev] = await db
    .select()
    .from(cases)
    .where(matching(org, kind, id))
    .orderBy(desc(cases.version))
    .limit(1);
  const { generation, policy } = await policyFor(db, org);
  const materials = await evidenceFor(db, org, kind, id);
  const inProject =
    !policy.projectId ||
    (kind === "work_session" &&
      (
        await db
          .select()
          .from(workSessionProjectLinks)
          .where(
            and(
              eq(workSessionProjectLinks.workSessionId, id),
              eq(workSessionProjectLinks.projectId, policy.projectId),
            ),
          )
      ).length > 0);
  const work = item as Target & {
    content?: string;
    result?: string;
    startAt?: Date;
    endAt?: Date;
    netSeconds?: number;
  };
  const expense = item as Target & {
    title?: string;
    amount?: string;
    currency?: string;
    description?: string;
    expenseDate?: string;
  };
  const submission: Record<string, string | undefined> =
    kind === "work_session"
      ? {
          工作内容: work.content,
          工作结果: work.result,
          开始: work.startAt?.toISOString(),
          结束: work.endAt?.toISOString(),
          净秒数: String(work.netSeconds),
        }
      : {
          事项: expense.title,
          说明: expense.description,
          金额: expense.amount,
          币种: expense.currency,
          发生日期: expense.expenseDate,
        };
  const previous = (prev?.facts as { submission?: Record<string, string> } | undefined)?.submission;
  const changes = previous
    ? Object.keys(submission)
        .filter((k) => submission[k] !== previous[k])
        .map((k) => ({ field: k, before: previous[k], after: submission[k] }))
    : [];
  if (prev && prev.evidenceKey !== evidenceFingerprint(materials))
    changes.push({ field: "证据集合", before: "上轮材料", after: "材料或可见性有变动" });
  await retire(db, org, kind, id);
  const [row] = await db
    .insert(cases)
    .values({
      organizationId: org,
      kind,
      entityId: id,
      requestId,
      membershipId: item.membershipId,
      facts: {
        submittedAt: item.submittedAt?.toISOString(),
        submission,
        changes,
        previousReason: prev?.reason,
        previousCorrection: (prev?.facts as { correction?: string } | undefined)?.correction,
        origin: !prev ? "initial" : manual && ["returned", "appealed", "restored"].includes(prev.state)
          ? "restored" : prev.decision === "returned" || prev.decision === "rejected" || ["returned", "appealed"].includes(prev.state)
            ? "amendment" : prev.state === "superseded" ? "resubmission" : "revision",
      },
      version: item.version,
      generation,
      round: (prev?.round ?? 0) + 1,
      originalAt: prev?.originalAt ?? item.submittedAt ?? new Date(),
      eligibleAt:
        manual || !inProject || policy.mode === "off" ? null : new Date((item.submittedAt?.getTime() ?? Date.now()) + policy.delayMinutes * 60000),
      evidenceKey: evidenceFingerprint(materials),
      state: manual || !inProject || policy.mode === "off" ? "manual" : "queued",
    })
    .returning();
  return row!;
}

export async function hasGrace(db: Store, org: string, id: string, start: Date, end: Date) {
  const [row] = await db
    .select()
    .from(cases)
    .where(and(matching(org, "work_session", id), inArray(cases.state, ["returned", "appealed"])))
    .limit(1);
  const original = row?.facts as { startAt?: string; endAt?: string; pausedMs?: number } | undefined;
  return (
    ((!!row?.deadline && row.deadline > new Date()) ||
      (row?.state === "appealed" && Number(original?.pausedMs) > 0)) &&
    !!original?.startAt &&
    !!original.endAt &&
    +start >= Date.parse(original.startAt) &&
    +end <= Date.parse(original.endAt)
  );
}
export async function currentCase(db: Store, org: string, kind: string, id: string) {
  const [row] = await db
    .select()
    .from(cases)
    .where(and(matching(org, kind, id), inArray(cases.state, active)))
    .for("update");
  return row;
}

export async function notice(
  db: Store,
  item: Target,
  type: ReviewNotice,
  kind: ReviewCase["kind"],
  reason?: string,
  deadline?: Date,
  event?: string,
) {
  const { policy } = await policyFor(db, item.organizationId);
  const scenario = noticeCategory(type, reason ?? "");
  const [custom] = await db
    .select()
    .from(templates)
    .where(and(eq(templates.organizationId, item.organizationId), eq(templates.scenario, scenario)))
    .orderBy(desc(templates.revision))
    .limit(1);
  const title = custom?.title ?? reviewTemplates[scenario][0];
  const next = custom?.body ?? reviewTemplates[scenario][1];
  const path =
    type === "meeting" || type === "summary"
      ? "/calendar"
      : kind === "work_session"
        ? "/work?record=" + item.id + "&version=" + item.version + (deadline ? "&amend=1" : "")
        : "/reimbursements#reimbursement-" + item.id;
  await db
    .insert(notifications)
    .values({
      organizationId: item.organizationId,
      recipientMembershipId: item.membershipId,
      category:
        type === "meeting" || type === "summary"
          ? "project_due_soon"
          : kind === "work_session"
            ? "approval_returned"
            : "reimbursement_result",
      severity: deadline ? "warning" : "info",
      title,
      body: [reason, next].filter(Boolean).join(" "),
      actionUrl: path,
      dedupeKey: ["review", item.id, item.version, event, scenario].filter(Boolean).join(":"),
      validUntil: deadline ?? null,
      digestAt: new Date(Date.now() + (type === "due" && deadline ? Math.min(Math.max(0, (+deadline - Date.now()) / 2), policy.digestMinutes * 60000) : policy.digestMinutes * 60000)),
    })
    .onConflictDoNothing();
}

const kindIsExpenseRestore = (row: ReviewCase, decision: string) =>
  row.kind === "reimbursement" && decision === "restored";
export async function resolveCase(
  db: Store,
  item: Target & { startAt?: Date; endAt?: Date },
  row: ReviewCase,
  decision: "returned" | "approved" | "restored" | "rejected",
  reason: string,
  automation = false,
) {
  await retire(db, item.organizationId, row.kind, item.id);
  const deadline = decision === "returned" ? new Date(Date.now() + (await policyFor(db, item.organizationId)).policy.amendmentHours * 3600000) : undefined;
  const overturn = ["returned", "appealed"].includes(row.state);
  const facts = {
    ...(row.facts as object),
    ...(overturn
      ? {
          priorReturn: {
            reason: row.reason,
            deadline: row.deadline,
            at: row.updatedAt,
            automatic: (row.facts as { automation?: boolean }).automation,
          },
        }
      : {}),
    ...(row.decision ? { recommendation: row.decision } : {}),
    ...(item.startAt ? { startAt: item.startAt, endAt: item.endAt } : {}),
    retryAt: null,
    serviceIncident: false,
    resolvedVersion: item.version,
    automation,
  };
  await db
    .update(cases)
    .set({
      state: decision,
      evidenceKey: row.evidenceKey,
      decision,
      reason,
      deadline: deadline ?? null,
      updatedAt: new Date(),
      lease: null,
      facts,
    })
    .where(eq(cases.id, row.id));
  const type =
    decision === "restored"
      ? "restored"
      : decision === "approved"
        ? overturn
          ? "corrected"
          : row.round === 1
            ? null
            : row.kind === "work_session"
              ? "work_pass"
              : "expense_pass"
        : row.kind === "reimbursement"
          ? "expense_return"
          : row.round > 1
            ? "again"
            : automation && (row.facts as { correction?: string }).correction === "result"
              ? "missing_result"
              : "work_return";
  if (type && !kindIsExpenseRestore(row, decision))
    await notice(
      db,
      item,
      type,
      row.kind,
      decision === "returned" || decision === "rejected" ? reason : undefined,
      deadline,
    );
}

async function verifiedDiscovery(db: Store, row: ReviewCase, item: Target, policy: ReviewPolicy) {
  const org = item.organizationId;
  const facts = row.facts as {
    scopeKey?: string;
    investigation?: { repositories?: string[] };
    activityProof?: string;
    pageProof?: { id: string; fingerprint: string }[];
    discoveryProof?: string;
    materials?: { fingerprint: string; weak: boolean; source: string }[];
  };
  let verifiedLookup = false;
  if (row.kind === "work_session" && policy.external && facts.scopeKey) {
    const work = item as typeof workSessions.$inferSelect;
    const projects = await db.select({ id: workSessionProjectLinks.projectId }).from(workSessionProjectLinks)
      .where(eq(workSessionProjectLinks.workSessionId, work.id));
    const repos = facts.investigation?.repositories;
    const bindings = await Promise.all((repos?.length ? repos : [undefined])
      .map(repo => authorizedBinding(db, work, projects.map(p => p.id), policy, repo)));
    const scope = bindings.map(b => b ? actorScope(b, item.membershipId) : null);
    if (bindings.some(b => !b) || digest(repos?.length ? scope : scope[0]) !== facts.scopeKey)
      throw new ReviewConflict("本次查证的项目或账号授权已变更");
    const current = facts.materials?.at(-1);
    verifiedLookup = !!current && !current.weak && current.source === "github.com" &&
      facts.discoveryProof === digest([org, work.membershipId, work.id, work.version, work.startAt, work.endAt, facts.scopeKey, current.fingerprint]);
    if (facts.discoveryProof && !verifiedLookup) throw new ReviewConflict("本次查证的材料指纹已变更");
  }
  if (row.kind === "work_session" && facts.activityProof) {
    const work = item as typeof workSessions.$inferSelect;
    const links = await db.select({ id: workSessionProjectLinks.projectId }).from(workSessionProjectLinks)
      .where(eq(workSessionProjectLinks.workSessionId, work.id));
    const rows = await projectEvents(db, work, links.map(p => p.id).filter(id => !policy.projectId || id === policy.projectId));
    const current = activityReading(work, rows);
    if (!current || current.fingerprint !== facts.activityProof)
      throw new ReviewConflict("项目活动或成员访问范围已经变化，请重新核对");
    verifiedLookup ||= !current.weak;
  }
  return verifiedLookup;
}

// Only a live, generation-bound pipeline lease may stand in for a human. Never accepted from HTTP.
export type Automatic = { caseId: string; lease: string; proof: string; modelVersion: number };
export async function validateResolution(
  db: Store,
  row: ReviewCase,
  item: Target,
  restore: boolean,
  auto?: Automatic,
) {
  const materials = await evidenceFor(db, item.organizationId, row.kind, item.id);
  const key = evidenceFingerprint(materials);
  // The snapshot is shared with the approval journal. Never include private
  // files or re-read the attachments after validating a specific version.
  const evidence = {
    evidenceKey: key,
    visibleEvidenceCount: materials.filter(m => m.status === "available" &&
      (m.visibility === "management_only" || m.visibility === "project_visible")).length,
  };
  if (
    restore &&
    ((row.state !== "returned" && row.state !== "appealed") ||
      Number((row.facts as { resolvedVersion?: number }).resolvedVersion) !== item.version ||
      key !== row.evidenceKey)
  )
    throw new ReviewConflict("原单或材料已有更改，请等待成员重提，不能覆盖新版本。");
  // A reviewer can verify a fact off-platform. Only the automatic path
  // depends on model settings and successful independent discovery.
  if (!auto) return { ...evidence, verifiedReference: false };
  const { generation, policy } = await policyFor(db, item.organizationId);
  if (
    policy.mode !== "active" ||
    generation !== row.generation ||
    row.lease !== auto.lease ||
    row.state !== "running" ||
    row.id !== auto.caseId ||
    row.version !== item.version ||
    key !== row.evidenceKey ||
    digest(row.findings) !== auto.proof
  )
    throw new ReviewConflict("审核任务已过期或材料已变化，已停止写入。");
  const org = item.organizationId;
  const [member] = await db
    .select({ timezone: organizations.timezone })
    .from(orgMemberships)
    .innerJoin(organizations, eq(organizations.id, orgMemberships.organizationId))
    .where(
      and(
        eq(orgMemberships.organizationId, org),
        eq(orgMemberships.id, item.membershipId),
        eq(orgMemberships.status, "active"),
      ),
    )
    .for("share");
  const [settings] = await db
    .select({ version: organizationAiSettings.version, enabled: organizationAiSettings.enabled })
    .from(organizationAiSettings)
    .where(eq(organizationAiSettings.organizationId, org))
    .for("share");
  const facts = row.facts as {
    invoiceKey?: string;
    receipt?: SharedNotice;
    correction?: string;
    previousCorrection?: string;
    independentPassRequired?: boolean;
    secondary?: string;
    pageProof?: { id: string; fingerprint: string }[];
    timeline?: { versionKey: string };
    modelVersion: number;
    inlineHead?: string;
    inlineProof?: string;
    scopeKey?: string;
    discoveryProof?: string;
    materials?: { fingerprint: string; weak: boolean; source: string }[];
  };
  const pinned =
    row.kind === "work_session" && policy.external && facts.inlineProof
      ? (pinnedCommit(item as typeof workSessions.$inferSelect) ??
        branchSnapshot(item as typeof workSessions.$inferSelect, facts.inlineHead))
      : null;
  const read = facts.materials?.[0];
  const verifiedInline =
    pinned &&
    read &&
    (facts.materials?.length === 1 || (facts.materials?.length === 2 && !!facts.discoveryProof)) &&
    !read.weak &&
    read.source === "github.com" &&
    facts.inlineProof === digest([pinned, item.version, read.fingerprint]);
  const verifiedLookup = await verifiedDiscovery(db, row, item, policy);
  const verifiedPages = policy.external && !!facts.secondary && !!facts.pageProof?.length &&
    facts.pageProof.every(v => facts.materials?.some(m => m.fingerprint === v.fingerprint && m.source !== "github.com"));
  const receipt = facts.receipt;
  const shared = receipt && facts.materials?.some(m => m.fingerprint === receipt.image && m.source === "附件正文或识别结果") &&
    facts.materials.some(m => m.fingerprint === receipt.fingerprint && m.source === "平台合并通知回执") &&
    await matchDelivery(db, row, materials, receipt);
  if (receipt && !shared) throw new ReviewConflict("共用截图对应的通知批次或工时已经变化，请重新核对。");
  if (
    !member ||
    settings?.enabled === false ||
    (settings?.version ?? 0) !== auto.modelVersion ||
    facts.modelVersion !== auto.modelVersion ||
    row.membershipId !== item.membershipId ||
    (materials.length === 0 && !verifiedInline && !verifiedLookup && !verifiedPages &&
      !(row.kind === "work_session" && row.decision === "returned")) ||
    materials.some((r) => r.status !== "available") ||
    (!shared && await duplicate(
      db,
      row,
      materials.flatMap((m) => (m.sha256 ? [m.sha256] : [])),
    ))
  )
    throw new ReviewConflict("授权、模型或材料已变化，转人工复核。");
  if (row.kind === "work_session") {
    const context = await workContext(db, item as typeof workSessions.$inferSelect, member.timezone, policy);
    const previous = row.decision === "returned" ? await correctionHistory(db, row) : undefined;
    if (
      context.versionKey !== facts.timeline?.versionKey ||
      (facts.independentPassRequired && !facts.secondary) ||
      !(row.decision === "approved"
        ? policy.approve && !context.resultPlacement && !needsHumanTimeCheck(context) && (!policy.requireResult || !!(item as typeof workSessions.$inferSelect).result.trim()) &&
          (!(context.adjacent || context.bulk >= policy.batchCount || context.flags.length) || !!(row.facts as { secondary?: string }).secondary)
        : row.decision === "returned" && policy.returnMissing && !!facts.secondary &&
          (row.round === 1 || (row.round <= policy.maxReturnRounds && differentIssue(previous, facts.correction))) &&
          (facts.correction === "result" ? policy.requireResult && !(item as typeof workSessions.$inferSelect).result.trim()
            : facts.correction === "placement" ? !!context.resultPlacement
            : facts.correction === "overlap" ? !!context.overlaps.length && !(item as typeof workSessions.$inferSelect).parallelWork
            : ["task", "duration", "evidence", "branch"].includes(facts.correction ?? "")))
    )
      throw new ReviewConflict("工时背景或权限已改变。");
  } else {
    const overclaim = row.decision === "returned" && policy.returnOverclaim && row.round === 1;
    if (!policy.expense || !facts.invoiceKey || (row.decision !== "approved" && !overclaim))
      throw new ReviewConflict("费用授权不足。");
    const [dup] = await db
      .select({ id: cases.id })
      .from(cases)
      .where(
        and(
          eq(cases.organizationId, org),
          ne(cases.entityId, item.id),
          eq(cases.kind, "reimbursement"),
          sql`${cases.facts}->>'invoiceKey' = ${facts.invoiceKey}`,
        ),
      )
      .limit(1);
    if (dup) throw new ReviewConflict("票据需再次核对。");
  }
  await db.insert(auditLogs).values({
    organizationId: item.organizationId,
    action: "review.applied",
    entityType: row.kind,
    entityId: item.id,
    after: { caseId: row.id, generation, proof: auto.proof, modelVersion: auto.modelVersion },
  });
  return { ...evidence, verifiedReference: verifiedLookup || !!verifiedInline || verifiedPages };
}

export async function workContext(
  db: Store,
  item: typeof workSessions.$inferSelect,
  timezone: string,
  p: ReviewPolicy,
) {
  const rows = await db
    .select()
    .from(workSessions)
    .where(
      and(
        eq(workSessions.organizationId, item.organizationId),
        eq(workSessions.membershipId, item.membershipId),
        eq(workSessions.recordKind, "fact"),
        isNull(workSessions.deletedAt),
        or(eq(workSessions.submissionStatus, "submitted"), eq(workSessions.id, item.id)),
        gt(workSessions.endAt, new Date(+item.startAt - (historyWindowDays + 2) * 86400000)),
        lt(workSessions.startAt, new Date(+item.endAt + 7 * 86400000)),
      ),
    )
    .orderBy(workSessions.id);
  const breaks = rows.length
    ? await db
        .select()
        .from(workBreaks)
        .where(
          inArray(
            workBreaks.workSessionId,
            rows.map((r) => r.id),
          ),
        )
    : [];
  const bySession = new Map<string, typeof breaks>();
  for (const pause of breaks) {
    const list = bySession.get(pause.workSessionId) ?? [];
    list.push(pause);
    bySession.set(pause.workSessionId, list);
  }
  const timeline = reviewTime(
    rows.map((r) => ({ ...r, breaks: bySession.get(r.id) ?? [] })),
    timezone,
    item.id,
    p,
  );
  const memory = await reviewMemory(db, item, timezone, p);
  const placement = await checkResultPlacement(db, item, timezone);
  const normalize = (s: string) =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  const same = rows.filter(
    (r) =>
      r.id !== item.id &&
      normalize(r.content) === normalize(item.content) &&
      normalize(r.result) === normalize(item.result),
  ).length;
  const bulk = rows.filter(
    (r) => r.submittedAt && item.submittedAt && Math.abs(+r.submittedAt - +item.submittedAt) < p.batchMinutes * 60000,
  ).length;
  const adjacent = rows.filter(
    (r) =>
      r.id !== item.id &&
      Math.min(Math.abs(+r.startAt - +item.endAt), Math.abs(+r.endAt - +item.startAt)) <= p.adjacentMinutes * 60000,
  ).length;
  return {
    ...timeline,
    same,
    bulk,
    adjacent,
    memory,
    ...(placement ? { resultPlacement: { start:placement.start, otherStart:placement.otherStart } } : {}),
    versionKey: digest([timezone, memory.packet, timeline.history, rows.map((r) => [r.id, r.version, r.approvalStatus, r.submissionStatus]),
      ...(placement ? [placement] : [])]),
  };
}
export async function duplicate(db: Store, c: ReviewCase, keys: string[]) {
  if (!keys.length) return false;
  const [hit] = await db
    .select({ id: attachments.id })
    .from(attachments)
    .innerJoin(attachmentLinks, eq(attachments.id, attachmentLinks.attachmentId))
    .where(
      and(
        eq(attachments.organizationId, c.organizationId),
        inArray(attachments.sha256, keys),
        isNull(attachments.deletedAt),
        ne(attachments.visibility, "private"),
        eq(attachmentLinks.entityType, c.kind),
        ne(attachmentLinks.entityId, c.entityId),
      ),
    )
    .limit(1);
  return !!hit;
}
