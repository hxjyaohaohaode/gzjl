import { enqueue, retire, hasGrace, policyFor } from "../review/lifecycle.js";
import { assertWorkSubmissionWindow, WorkSubmissionPolicyError } from "./policy.js";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  attachmentLinks,
  attachments,
  auditLogs,
  approvalActions,
  approvalRequests,
  projectActivityLog,
  projectMembers,
  projectNodeAssignees,
  projectNodeVersions,
  projectNodes,
  projects,
  orgMemberships,
  orgUnits,
  users,
  outboxEvents,
  payPeriods,
  workBreaks,
  workSessionProjectLinks,
  workSessions,
  workSessionVersions,
} from "@workbench/db/schema";
import {
  calculateWorkDuration,
  adminWorkBackfillSchema,
  canAdminBackfill,
  createWorkSessionSchema,
  type AdminWorkBackfillInput,
  type PermissionGrant,
  type CreateWorkSessionInput,
  workDurationAnomalyFlags,
} from "@workbench/shared";
import { lockPayrollInputs } from "../payroll/input-lock.js";

export class WorkSessionConflictError extends Error {
  constructor(
    message = "该时段与已有工时重叠；如确为并行工作，请明确标记并行工时。",
  ) {
    super(message);
    this.name = "WorkSessionConflictError";
  }
}

export class WorkSessionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkSessionValidationError";
  }
}

export class WorkSessionVersionConflictError extends Error {
  constructor() {
    super("记录已被其他操作更新或当前状态不允许提交，请刷新后重试。");
    this.name = "WorkSessionVersionConflictError";
  }
}

export class WorkSessionEvidenceRequiredError extends Error {
  constructor(
    message = "提交审核前必须至少提供一项审核人可见且已完成核验的证据。可上传任意格式文件，或添加链接/文字证据。",
  ) {
    super(message);
    this.name = "WorkSessionEvidenceRequiredError";
  }
}

export class WorkBackfillPermissionError extends Error {
  readonly statusCode = 403;
  constructor() { super("只能由有组织或部门工时审核权限的管理员为授权范围内的其他在职员工补录。"); }
}

export interface WorkActor {
  organizationId: string;
  membershipId: string;
}

type WorkBackfillActor = WorkActor & { grants: readonly PermissionGrant[] };

function backfillMemberScope(actor: WorkBackfillActor) {
  if (!canAdminBackfill(actor.grants)) throw new WorkBackfillPermissionError();
  const reviewGrants = actor.grants.filter((grant) => grant.permission === "work.review");
  const units = reviewGrants.filter((grant) => grant.scopeKind === "org_unit" && grant.scopeId).map((grant) => grant.scopeId!);
  return and(
    eq(orgMemberships.organizationId, actor.organizationId),
    eq(orgMemberships.status, "active"),
    ne(orgMemberships.id, actor.membershipId),
    reviewGrants.some((grant) => grant.scopeKind === "organization") ? undefined : units.length ? inArray(orgMemberships.orgUnitId, units) : sql`false`,
  );
}

export interface ImportedWorkSessionInput {
  input: CreateWorkSessionInput;
  /** Omit only for an intentional self-import by the importing operator. */
  membershipId?: string | undefined;
}

type WorkRecordKind = "fact" | "plan";

export interface WorkSessionListOptions {
  before?: Date | undefined;
  beforeId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  recordKind?: WorkRecordKind | undefined;
  approvalStatus?: typeof workSessions.$inferSelect["approvalStatus"] | undefined;
  archived?: boolean | undefined;
}

const maximumPlanHorizonMs = 366 * 86_400_000;
const factualFutureGraceMs = 5 * 60_000;

function progressUpdatesFor(input: CreateWorkSessionInput, recordKind: WorkRecordKind) {
  // Validate at the service boundary too: imports and batch creation call it directly.
  const parsed = createWorkSessionSchema.safeParse(input);
  if (!parsed.success) throw new WorkSessionValidationError(parsed.error.issues[0]?.message ?? "工作记录格式不正确。");
  const updates = new Map<string, number>();
  if (recordKind !== "fact") return updates;
  if (input.primaryProjectNodeId && input.reportedProgress != null) {
    updates.set(input.primaryProjectNodeId, input.reportedProgress);
  }
  for (const update of input.projectProgressUpdates ?? []) updates.set(update.projectNodeId, update.progress);
  return new Map([...updates].sort(([left], [right]) => left.localeCompare(right)));
}

function normalizedRecommendationText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("zh-CN")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function recommendationTokens(value: string): string[] {
  const words = normalizedRecommendationText(value)
    .split(/\s+/u)
    .filter((word) => word.length > 1);
  const grams = words.flatMap((word) => {
    if (!/[\p{Script=Han}]/u.test(word) || word.length < 4) return [];
    return Array.from({ length: word.length - 1 }, (_, index) =>
      word.slice(index, index + 2),
    );
  });
  return [...new Set([...words, ...grams])].slice(0, 48);
}

function isPlanRecord(value: string): value is "plan" {
  return value === "plan";
}

/**
 * A future entry may be useful as a synchronized plan, but it must never be
 * silently represented as completed work. Plans are kept private and become
 * facts only through the explicit realization path below.
 */
function assertPlanWindow(startAt: Date, endAt: Date): void {
  const now = Date.now();
  if (endAt.getTime() <= now + factualFutureGraceMs) {
    throw new WorkSessionValidationError(
      "云端计划草稿必须包含尚未结束的时间；已经完成的工作请保存为真实工时草稿。",
    );
  }
  if (
    startAt.getTime() > now + maximumPlanHorizonMs ||
    endAt.getTime() > now + maximumPlanHorizonMs
  ) {
    throw new WorkSessionValidationError(
      "计划草稿最多可提前 366 天，避免长期日历误占与失真的计划数据。",
    );
  }
}

/** The subset shared by the root Drizzle client and a transaction client. */
export type WorkExecutor = Pick<Database, "select" | "insert" | "update" | "execute">;

async function lockWorkMember(db: WorkExecutor, actor: WorkActor): Promise<void> {
  await lockPayrollInputs(db, actor.organizationId);
  // Different drafts do not share a work_sessions row lock. Lock their owner
  // before checking intervals so concurrent inserts/edits cannot both pass.
  const [member] = await db.select({ id: orgMemberships.id }).from(orgMemberships).where(and(
    eq(orgMemberships.id, actor.membershipId),
    eq(orgMemberships.organizationId, actor.organizationId),
    eq(orgMemberships.status, "active"),
  )).for("update");
  if (!member) throw new WorkSessionValidationError("成员已停用或不属于当前组织，请重新登录后核对。");
}

async function assertManualLookback(db: WorkExecutor, actor: WorkActor, startAt: Date): Promise<void> {
  try { await assertWorkSubmissionWindow(db, actor.organizationId, actor.membershipId, startAt); }
  catch (error) { if (error instanceof WorkSubmissionPolicyError) throw new WorkSessionValidationError(error.message); throw error; }
}

export class WorkSessionService {
  constructor(private readonly db: Database) {}

  async listBackfillMembers(actor: WorkBackfillActor) {
    return this.db.select({ membershipId: orgMemberships.id, displayName: users.displayName, orgUnitName: orgUnits.name })
      .from(orgMemberships).innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(orgUnits, eq(orgUnits.id, orgMemberships.orgUnitId))
      .where(backfillMemberScope(actor)).orderBy(asc(users.displayName), asc(orgMemberships.id));
  }

  async createAdminBackfill(actor: WorkBackfillActor, rawInput: AdminWorkBackfillInput,
    requestMeta: { requestId?: string; userAgent?: string } = {}) {
    const scope = backfillMemberScope(actor);
    const input = adminWorkBackfillSchema.parse(rawInput);
    const startAt = new Date(input.startAt), endAt = new Date(input.endAt);
    if (endAt > new Date()) throw new WorkSessionValidationError("只能补录已经结束的工作。");
    return this.db.transaction(async (tx) => {
      await lockPayrollInputs(tx, actor.organizationId);
      // Lock membership rows before checking their current status and department.
      const members = await tx.select({ id: orgMemberships.id }).from(orgMemberships)
        .where(and(scope, inArray(orgMemberships.id, input.membershipIds)))
        .orderBy(asc(orgMemberships.id)).for("update");
      if (members.length !== input.membershipIds.length) throw new WorkBackfillPermissionError();
      const [closedPeriod] = await tx.select({ id: payPeriods.id }).from(payPeriods).where(and(
        eq(payPeriods.organizationId, actor.organizationId), inArray(payPeriods.status, ["locked", "settled"]),
        lt(payPeriods.startsAt, endAt), gt(payPeriods.endsAt, startAt),
      )).limit(1);
      if (closedPeriod) throw new WorkSessionConflictError("该时段涉及已锁定或已结算的薪资周期，请先按结算更正流程处理，不能直接补录。");
      const record = createWorkSessionSchema.parse({ startAt: input.startAt, endAt: input.endAt,
        timezone: input.timezone, content: input.content, source: "manual" });
      const sessions = [];
      for (const member of members) {
        try {
          sessions.push(await this.createManualWithExecutor(tx, { ...actor, membershipId: member.id }, record,
            requestMeta, { administrativeActor: actor }));
        } catch (error) {
          if (error instanceof WorkSessionConflictError) {
            const [person] = await tx.select({ name: users.displayName }).from(orgMemberships)
              .innerJoin(users, eq(users.id, orgMemberships.userId)).where(eq(orgMemberships.id, member.id));
            throw new WorkSessionConflictError(`${person?.name ?? "所选员工"}在该时段已有工时，请核对已有记录。本次补录未保存任何记录。`);
          }
          throw error;
        }
      }
      return sessions;
    });
  }

  async recommendProjectNodes(
    actor: WorkActor,
    query: string,
    limit: number,
  ) {
    const candidates = await this.db
      .select({
        id: projectNodes.id,
        projectId: projects.id,
        projectKey: projects.key,
        projectName: projects.name,
        projectColor: projects.color,
        title: projectNodes.title,
        description: projectNodes.description,
        type: projectNodes.type,
        status: projectNodes.status,
        progress: projectNodes.progress,
        progressMode: projectNodes.progressMode,
        updatedAt: projectNodes.updatedAt,
      })
      .from(projectNodes)
      .innerJoin(projects, eq(projects.id, projectNodes.projectId))
      .innerJoin(
        projectMembers,
        and(
          eq(projectMembers.projectId, projects.id),
          eq(projectMembers.membershipId, actor.membershipId),
          isNull(projectMembers.leftAt),
        ),
      )
      .where(
        and(
          eq(projects.organizationId, actor.organizationId),
          ne(projects.status, "archived"),
          isNull(projects.deletedAt),
          isNull(projectNodes.deletedAt),
          ne(projectNodes.status, "cancelled"),
        ),
      )
      .orderBy(desc(projectNodes.updatedAt))
      .limit(1_000);
    if (!candidates.length) return [];
    const nodeIds = candidates.map((candidate) => candidate.id);
    const [recentLinks, assignments] = await Promise.all([
      this.db
        .select({ nodeId: workSessionProjectLinks.projectNodeId })
        .from(workSessionProjectLinks)
        .innerJoin(
          workSessions,
          eq(workSessions.id, workSessionProjectLinks.workSessionId),
        )
        .where(
          and(
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            eq(workSessions.recordKind, "fact"),
            isNull(workSessions.deletedAt),
            inArray(workSessionProjectLinks.projectNodeId, nodeIds),
          ),
        )
        .orderBy(desc(workSessions.startAt))
        .limit(200),
      this.db
        .select({ nodeId: projectNodeAssignees.nodeId })
        .from(projectNodeAssignees)
        .where(
          and(
            eq(projectNodeAssignees.membershipId, actor.membershipId),
            inArray(projectNodeAssignees.nodeId, nodeIds),
          ),
        ),
    ]);
    const recentCounts = new Map<string, number>();
    recentLinks.forEach(({ nodeId }) =>
      recentCounts.set(nodeId, (recentCounts.get(nodeId) ?? 0) + 1),
    );
    const assignedIds = new Set(assignments.map(({ nodeId }) => nodeId));
    const normalizedQuery = normalizedRecommendationText(query);
    const tokens = recommendationTokens(query);
    return candidates
      .map((candidate) => {
        const title = normalizedRecommendationText(candidate.title);
        const description = normalizedRecommendationText(
          candidate.description ?? "",
        );
        const project = normalizedRecommendationText(
          `${candidate.projectKey} ${candidate.projectName}`,
        );
        const recentCount = recentCounts.get(candidate.id) ?? 0;
        const assigned = assignedIds.has(candidate.id);
        let score = Math.min(24, recentCount * 4) + (assigned ? 18 : 0);
        if (candidate.status === "in_progress") score += 10;
        if (normalizedQuery.length > 1 && title.includes(normalizedQuery)) {
          score += 100;
        }
        for (const token of tokens) {
          if (title.includes(token)) score += 22;
          else if (description.includes(token)) score += 9;
          else if (project.includes(token)) score += 7;
        }
        const reasons = [
          score >= 70 ? "内容高度匹配" : score >= 25 ? "内容相关" : null,
          assigned ? "分配给你" : null,
          recentCount ? "最近使用" : null,
          candidate.status === "in_progress" ? "正在推进" : null,
        ].filter((reason): reason is string => Boolean(reason));
        return { ...candidate, score, reasons: reasons.slice(0, 3) };
      })
      .filter((candidate) =>
        normalizedQuery.length > 1
          ? candidate.score > 0
          : candidate.score >= 10,
      )
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.updatedAt.getTime() - left.updatedAt.getTime(),
      )
      .slice(0, limit);
  }

  private async applyReportedProgress(
    db: WorkExecutor,
    actor: WorkActor,
    sessionId: string,
    projectNodeId: string | null,
    reportedProgress: number | null,
    recordKind: WorkRecordKind,
  ): Promise<void> {
    if (
      recordKind !== "fact" ||
      projectNodeId === null ||
      reportedProgress === null
    ) {
      return;
    }
    const before = await db
      .select()
      .from(projectNodes)
      .innerJoin(projects, eq(projects.id, projectNodes.projectId))
      .innerJoin(
        projectMembers,
        and(
          eq(projectMembers.projectId, projects.id),
          eq(projectMembers.membershipId, actor.membershipId),
          isNull(projectMembers.leftAt),
        ),
      )
      .where(
        and(
          eq(projectNodes.id, projectNodeId),
          eq(projects.organizationId, actor.organizationId),
          isNull(projectNodes.deletedAt),
          isNull(projects.deletedAt),
        ),
      )
      .limit(1)
      .then((rows) => rows[0]?.project_nodes);
    if (!before) {
      throw new WorkSessionValidationError(
        "项目节点不存在、已删除或你尚未加入该项目。",
      );
    }
    if (before.progressMode !== "manual") {
      throw new WorkSessionValidationError(
        "该节点使用自动汇总进度，不能由工作记录直接填写完成度；请选择其手动进度子节点。",
      );
    }
    const nextProgress = reportedProgress.toFixed(2);
    const nextStatus =
      reportedProgress >= 100
        ? "completed"
        : reportedProgress > 0 &&
            before.status !== "blocked" &&
            before.status !== "in_review"
          ? "in_progress"
          : before.status === "completed" && reportedProgress < 100
            ? (reportedProgress > 0 ? "in_progress" : "not_started")
            : before.status;
    if (
      Number(before.progress) === reportedProgress &&
      before.status === nextStatus
    ) {
      return;
    }
    const [updated] = await db
      .update(projectNodes)
      .set({
        progress: nextProgress,
        status: nextStatus,
        version: before.version + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(projectNodes.id, before.id),
          eq(projectNodes.version, before.version),
          isNull(projectNodes.deletedAt),
        ),
      )
      .returning();
    if (!updated) {
      throw new WorkSessionVersionConflictError();
    }
    await db.insert(projectNodeVersions).values({
      nodeId: updated.id,
      version: updated.version,
      snapshot: updated,
      changeSummary: `工作记录完成度同步：${reportedProgress}%`,
      createdBy: actor.membershipId,
    });
    await db.insert(projectActivityLog).values({
      projectId: updated.projectId,
      actorMembershipId: actor.membershipId,
      activityType: "updated",
      entityType: "project_node",
      entityId: updated.id,
      entityVersion: updated.version,
      details: {
        source: "work_session_progress_report",
        workSessionId: sessionId,
        beforeProgress: before.progress,
        afterProgress: updated.progress,
      },
    });
    await db.insert(auditLogs).values({
      organizationId: actor.organizationId,
      actorMembershipId: actor.membershipId,
      action: "project.node_progress_reported_from_work",
      entityType: "project_node",
      entityId: updated.id,
      before: { progress: before.progress, status: before.status },
      after: {
        progress: updated.progress,
        status: updated.status,
        workSessionId: sessionId,
      },
    });
    await db.insert(outboxEvents).values({
      organizationId: actor.organizationId,
      eventType: "project.changed",
      entityType: "project_node",
      entityId: updated.id,
      entityVersion: updated.version,
      payload: {
        change: "progress_reported_from_work",
        projectId: updated.projectId,
        workSessionId: sessionId,
      },
    });
  }

  async createManual(
    actor: WorkActor,
    input: CreateWorkSessionInput,
    requestMeta: { requestId?: string; userAgent?: string } = {},
  ) {
    if (input.source !== "manual") {
      throw new WorkSessionValidationError("手工录入只能使用手工来源；导入必须通过有权限的导入预览与确认流程。");
    }
    return this.db.transaction((tx) =>
      this.createManualWithExecutor(tx, actor, input, requestMeta),
    );
  }

  /**
   * Persists an upcoming plan across devices without letting it contaminate
   * facts, approval, payroll, analytics, evidence or AI inputs. It reuses
   * the same immutable snapshots and audit trail as a factual draft so a
   * worker can safely recover or continue editing it on another device.
   */
  async createPlan(
    actor: WorkActor,
    input: CreateWorkSessionInput,
    requestMeta: { requestId?: string; userAgent?: string } = {},
  ) {
    if (input.source !== "manual") {
      throw new WorkSessionValidationError("云端计划草稿只能手工创建。");
    }
    return this.db.transaction((tx) =>
      this.createManualWithExecutor(tx, actor, input, requestMeta, {
        recordKind: "plan",
      }),
    );
  }

  /**
   * Creates an all-or-nothing import batch.  Each row is checked in insertion
   * order, so a non-parallel row also conflicts with an earlier row in the
   * same CSV.  Any failure rolls back every row, version and audit entry.
   */
  async createManualBatch(
    actor: WorkActor,
    inputs: CreateWorkSessionInput[],
    requestMeta: { requestId?: string; userAgent?: string } = {},
  ) {
    return this.createManualBatchForMembers(
      actor,
      inputs.map((input) => ({ input })),
      requestMeta,
    );
  }

  /**
   * Saves a normal end-of-day entry containing several independent work
   * segments in one database transaction. Completed segments become factual
   * drafts, while an explicitly marked not-yet-finished segment remains a
   * private plan. A validation or overlap failure rolls the entire batch back,
   * so the member never has to guess which half of the form was persisted.
   */
  async createStructuredBatch(
    actor: WorkActor,
    records: Array<{
      recordKind: WorkRecordKind;
      input: CreateWorkSessionInput;
    }>,
    requestMeta: { requestId?: string; userAgent?: string } = {},
  ) {
    if (records.some((record) => record.input.source !== "manual")) {
      throw new WorkSessionValidationError("批量手工录入只能使用手工来源，不能伪装成计时或导入记录。");
    }
    return this.db.transaction(async (tx) => {
      const created = [];
      for (const record of records) {
        created.push(
          await this.createManualWithExecutor(
            tx,
            actor,
            record.input,
            requestMeta,
            { recordKind: record.recordKind },
          ),
        );
      }
      return created;
    });
  }

  /**
   * Organization-scoped import is allowed to restore records for their
   * original active members.  Target membership validation occurs inside the
   * same transaction as every row, so an invalid or deactivated recipient
   * cannot leave a partial cross-company import behind.
   */
  async createManualBatchForMembers(
    actor: WorkActor,
    records: ImportedWorkSessionInput[],
    requestMeta: { requestId?: string; userAgent?: string } = {},
  ) {
    return this.db.transaction((tx) =>
      this.createManualBatchForMembersWithExecutor(
        tx,
        actor,
        records,
        requestMeta,
      ),
    );
  }

  /**
   * Lets the guarded import confirmation use the same database transaction
   * for its claim, every work-session write, version/audit snapshots and its
   * final completed status.  Keep this public solely for that cross-service
   * atomic boundary; ordinary callers should use createManualBatchForMembers.
   */
  async createManualBatchForMembersWithExecutor(
    db: WorkExecutor,
    actor: WorkActor,
    records: ImportedWorkSessionInput[],
    requestMeta: { requestId?: string; userAgent?: string } = {},
  ) {
    const membershipIds = Array.from(
      new Set(
        records.map((record) => record.membershipId ?? actor.membershipId),
      ),
    );
    const activeMemberships = membershipIds.length
      ? await db
          .select({ id: orgMemberships.id })
          .from(orgMemberships)
          .where(
            and(
              eq(orgMemberships.organizationId, actor.organizationId),
              inArray(orgMemberships.id, membershipIds),
              eq(orgMemberships.status, "active"),
            ),
          )
      : [];
    if (activeMemberships.length !== membershipIds.length) {
      throw new WorkSessionValidationError(
        "导入目标成员不存在、已停用或不属于当前组织。",
      );
    }
    // A sorted order also prevents two multi-member imports taking member
    // locks in opposite order and deadlocking.
    for (const membershipId of [...membershipIds].sort()) {
      await lockWorkMember(db, { ...actor, membershipId });
    }
    const created = [];
    for (const record of records) {
      created.push(
        await this.createManualWithExecutor(
          db,
          {
            ...actor,
            membershipId: record.membershipId ?? actor.membershipId,
          },
          record.input,
          requestMeta,
        ),
      );
    }
    return created;
  }

  /**
   * Editable work remains a draft until it enters approval. Every replacement
   * of timing, breaks, content, visibility, or project links gets a new
   * immutable version snapshot. Timer/import facts deliberately cannot be
   * rewritten through this path: their source event chains stay authoritative.
   */
  async updateManualOwn(
    actor: WorkActor,
    sessionId: string,
    expectedVersion: number,
    input: CreateWorkSessionInput,
    requestMeta: { requestId?: string; userAgent?: string; resubmit?: boolean } = {},
  ) {
    if (input.source !== "manual") {
      throw new WorkSessionValidationError(
        "只能编辑手工草稿；计时和导入记录保留其原始事实链。",
      );
    }
    const startAt = new Date(input.startAt);
    const endAt = new Date(input.endAt);
    const breaks = input.breaks.map((entry) => ({
      startAt: new Date(entry.startAt),
      endAt: new Date(entry.endAt),
    }));
    let duration;
    try {
      duration = calculateWorkDuration({ startAt, endAt }, breaks);
    } catch (error) {
      throw new WorkSessionValidationError(
        error instanceof Error ? error.message : "休息时段不合法。",
      );
    }
    if (duration.netSeconds <= 0) {
      throw new WorkSessionValidationError("有效工时必须大于 0 秒。");
    }
    const anomalyFlags = workDurationAnomalyFlags(duration);

    return this.db.transaction(async (tx) => {
      await lockWorkMember(tx, actor);
      const [current] = await tx
        .select()
        .from(workSessions)
        .where(
          and(
            eq(workSessions.id, sessionId),
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            eq(workSessions.version, expectedVersion),
            eq(workSessions.source, "manual"),
            eq(workSessions.submissionStatus, "draft"),
            inArray(workSessions.approvalStatus, ["not_requested", "returned"]),
            isNull(workSessions.lockedAt),
            isNull(workSessions.deletedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (!current) throw new WorkSessionVersionConflictError();

      const recordKind: WorkRecordKind = isPlanRecord(current.recordKind)
        ? "plan"
        : "fact";
      if (recordKind === "plan") {
        assertPlanWindow(startAt, endAt);
      } else if (endAt > new Date(Date.now() + factualFutureGraceMs)) {
        throw new WorkSessionValidationError(
          "实际工时的结束时间不能晚于当前时间；未来计划请保存为云端计划草稿。",
        );
      }

      if (recordKind === "fact" && !(current.approvalStatus==="returned" && await hasGrace(tx,actor.organizationId,sessionId,startAt,endAt))) await assertManualLookback(tx, actor, startAt);

      const linkedNodeIds = Array.from(
        new Set([
          ...input.projectNodeIds,
          ...(input.primaryProjectNodeId ? [input.primaryProjectNodeId] : []),
        ]),
      );
      const primaryProjectNodeId = input.primaryProjectNodeId ?? null;
      const progressUpdates = progressUpdatesFor(input, recordKind);
      const linkedNodes = linkedNodeIds.length
        ? await tx
            .select({
              id: projectNodes.id,
              projectId: projectNodes.projectId,
              branchId: projectNodes.branchId,
              progressMode: projectNodes.progressMode,
            })
            .from(projectNodes)
            .innerJoin(projects, eq(projects.id, projectNodes.projectId))
            .innerJoin(
              projectMembers,
              and(
                eq(projectMembers.projectId, projects.id),
                eq(projectMembers.membershipId, actor.membershipId),
                isNull(projectMembers.leftAt),
              ),
            )
            .where(
              and(
                inArray(projectNodes.id, linkedNodeIds),
                eq(projects.organizationId, actor.organizationId),
                isNull(projectNodes.deletedAt),
                isNull(projects.deletedAt),
              ),
            )
        : [];
      if (linkedNodes.length !== linkedNodeIds.length) {
        throw new WorkSessionValidationError("所选项目任务不存在或不可用。");
      }

      const [overlap] = await tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(
          and(
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            ne(workSessions.id, sessionId),
            isNull(workSessions.deletedAt),
            recordKind === "fact"
              ? eq(workSessions.recordKind, "fact")
              : undefined,
            lt(workSessions.startAt, endAt),
            gt(workSessions.endAt, startAt),
          ),
        )
        .limit(1);
      if (overlap && !input.parallelWork) throw new WorkSessionConflictError();

      const now = new Date();
      const [beforeBreaks, beforeProjectLinks] = await Promise.all([
        tx
          .select()
          .from(workBreaks)
          .where(eq(workBreaks.workSessionId, sessionId)),
        tx
          .select()
          .from(workSessionProjectLinks)
          .where(eq(workSessionProjectLinks.workSessionId, sessionId)),
      ]);
      const [updated] = await tx
        .update(workSessions)
        .set({
          startAt,
          endAt,
          timezone: input.timezone,
          grossSeconds: duration.grossSeconds,
          breakSeconds: duration.breakSeconds,
          netSeconds: duration.netSeconds,
          billableSeconds: duration.netSeconds,
          content: input.content,
          result: input.result,
          blockers: input.blockers,
          nextStep: input.nextStep,
          primaryProjectNodeId,
          visibility: recordKind === "plan" ? "private" : input.visibility,
          parallelWork: input.parallelWork,
          anomalyFlags: recordKind === "plan" ? [] : anomalyFlags,
          version: current.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workSessions.id, sessionId),
            eq(workSessions.version, expectedVersion),
          ),
        )
        .returning();
      if (!updated) throw new WorkSessionVersionConflictError();

      await tx.delete(workBreaks).where(eq(workBreaks.workSessionId, sessionId));
      if (breaks.length > 0) {
        await tx.insert(workBreaks).values(
          breaks.map((entry) => ({
            workSessionId: sessionId,
            startAt: entry.startAt,
            endAt: entry.endAt,
          })),
        );
      }
      await tx
        .delete(workSessionProjectLinks)
        .where(eq(workSessionProjectLinks.workSessionId, sessionId));
      const projectLinks = linkedNodeIds.map((nodeId) => {
        const node = linkedNodes.find((candidate) => candidate.id === nodeId);
        if (!node) {
          throw new WorkSessionValidationError("所选项目任务不存在或不可用。");
        }
        return {
          workSessionId: sessionId,
          projectId: node.projectId,
          projectNodeId: node.id,
          projectBranchId: node.branchId,
          isPrimary: node.id === primaryProjectNodeId,
          allocationBasisPoints: node.id === primaryProjectNodeId ? 10_000 : 0,
          reportedProgress: progressUpdates.get(node.id)?.toFixed(2) ??
            beforeProjectLinks.find((link) => link.projectNodeId === node.id)?.reportedProgress ?? null,
          progressReportedAt: progressUpdates.has(node.id) ? now :
            beforeProjectLinks.find((link) => link.projectNodeId === node.id)?.progressReportedAt ?? null,
        };
      });
      if (projectLinks.length > 0) {
        await tx.insert(workSessionProjectLinks).values(projectLinks);
      }
      for (const [nodeId, progress] of progressUpdates) {
        await this.applyReportedProgress(tx, actor, sessionId, nodeId, progress, recordKind);
      }
      const snapshot = { ...updated, breaks, projectLinks };
      await tx.insert(workSessionVersions).values({
        workSessionId: sessionId,
        version: updated.version,
        snapshot,
        changeReason:
          recordKind === "plan" ? "plan_updated" : "draft_updated",
        changedBy: actor.membershipId,
      });
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action:
          recordKind === "plan"
            ? "work_plan.updated"
            : "work_session.draft_updated",
        entityType: "work_session",
        entityId: sessionId,
        before: {
          ...current,
          breaks: beforeBreaks,
          projectLinks: beforeProjectLinks,
        },
        after: snapshot,
        requestId: requestMeta.requestId,
        userAgent: requestMeta.userAgent,
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "work_session.changed",
        entityType: "work_session",
        entityId: updated.id,
        entityVersion: updated.version,
        payload: { change: recordKind === "plan" ? "plan_updated" : "draft_updated" },
      });
      if (requestMeta.resubmit) {
        if (current.approvalStatus !== "returned" || recordKind !== "fact") {
          throw new WorkSessionVersionConflictError();
        }
        // Both snapshots, the new review round and retirement of the previous
        // task commit together. A failed submission leaves the old return intact.
        return this.submitWithin(tx, actor, sessionId, updated.version);
      }
      return snapshot;
    });
  }

  private async createManualWithExecutor(
    db: WorkExecutor,
    actor: WorkActor,
    input: CreateWorkSessionInput,
    requestMeta: { requestId?: string; userAgent?: string } = {},
    options: { recordKind?: WorkRecordKind; administrativeActor?: WorkBackfillActor } = {},
  ) {
    const recordKind = options.recordKind ?? "fact";
    const operator = options.administrativeActor ?? actor;
    const administrative = Boolean(options.administrativeActor);
    await lockWorkMember(db, actor);
    if (input.source === "timer") {
      throw new WorkSessionValidationError(
        "计时来源必须由服务器计时状态机生成。",
      );
    }
    const startAt = new Date(input.startAt);
    const endAt = new Date(input.endAt);
    const breaks = input.breaks.map((entry) => ({
      startAt: new Date(entry.startAt),
      endAt: new Date(entry.endAt),
    }));
    let duration;
    try {
      duration = calculateWorkDuration({ startAt, endAt }, breaks);
    } catch (error) {
      throw new WorkSessionValidationError(
        error instanceof Error ? error.message : "休息时段不合法。",
      );
    }
    if (duration.netSeconds <= 0) {
      throw new WorkSessionValidationError("有效工时必须大于 0 秒。");
    }
    const anomalyFlags = workDurationAnomalyFlags(duration);

    // The import endpoint is separately permission-gated and hashes the
    // preview before confirming it. It may therefore restore historical facts
    // from a verified archive, whereas ordinary manual backfill stays bounded
    // by the member's active expectation profile.
    if (!administrative && input.source !== "import" && recordKind === "fact") await assertManualLookback(db, actor, startAt);
    if (recordKind === "plan") {
      assertPlanWindow(startAt, endAt);
    } else if (endAt > new Date(Date.now() + factualFutureGraceMs)) {
      throw new WorkSessionValidationError("结束时间不能晚于当前时间。");
    }

    const linkedNodeIds = Array.from(
      new Set([
        ...input.projectNodeIds,
        ...(input.primaryProjectNodeId ? [input.primaryProjectNodeId] : []),
      ]),
    );
    const primaryProjectNodeId = input.primaryProjectNodeId ?? null;
    const progressUpdates = progressUpdatesFor(input, recordKind);
    const linkedNodes = linkedNodeIds.length
      ? await db
        .select({
          id: projectNodes.id,
          projectId: projectNodes.projectId,
          branchId: projectNodes.branchId,
          progressMode: projectNodes.progressMode,
        })
        .from(projectNodes)
        .innerJoin(projects, eq(projects.id, projectNodes.projectId))
        .innerJoin(
          projectMembers,
          and(
            eq(projectMembers.projectId, projects.id),
            eq(projectMembers.membershipId, actor.membershipId),
            isNull(projectMembers.leftAt),
          ),
        )
          .where(
            and(
              inArray(projectNodes.id, linkedNodeIds),
              eq(projects.organizationId, actor.organizationId),
              isNull(projectNodes.deletedAt),
              isNull(projects.deletedAt),
            ),
          )
      : [];
    if (linkedNodes.length !== linkedNodeIds.length) {
      throw new WorkSessionValidationError("所选项目任务不存在或不可用。");
    }

    const [overlap] = await db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            isNull(workSessions.deletedAt),
            recordKind === "fact"
              ? eq(workSessions.recordKind, "fact")
              : undefined,
            lt(workSessions.startAt, endAt),
          gt(workSessions.endAt, startAt),
        ),
      )
      .limit(1);
    if (overlap && !input.parallelWork) throw new WorkSessionConflictError();

    const [session] = await db
      .insert(workSessions)
      .values({
        organizationId: actor.organizationId,
        membershipId: actor.membershipId,
        startAt,
        endAt,
        timezone: input.timezone,
        grossSeconds: duration.grossSeconds,
        breakSeconds: duration.breakSeconds,
        netSeconds: duration.netSeconds,
        billableSeconds: duration.netSeconds,
        source: input.source,
        recordKind,
        content: input.content,
        result: input.result,
        blockers: input.blockers,
        nextStep: input.nextStep,
        primaryProjectNodeId,
        visibility: recordKind === "plan" ? "private" : input.visibility,
        parallelWork: input.parallelWork,
        anomalyFlags: recordKind === "plan" ? [] : anomalyFlags,
        ...(administrative ? { submissionStatus: "submitted" as const, approvalStatus: "approved" as const, submittedAt: new Date() } : {}),
      })
      .returning();
    if (!session) throw new Error("Failed to create work session");

    if (breaks.length > 0) {
      await db.insert(workBreaks).values(
        breaks.map((entry) => ({
          workSessionId: session.id,
          startAt: entry.startAt,
          endAt: entry.endAt,
        })),
      );
    }
    const projectLinks = linkedNodeIds.map((nodeId) => {
      const node = linkedNodes.find((candidate) => candidate.id === nodeId);
      if (!node)
        throw new WorkSessionValidationError("所选项目任务不存在或不可用。");
      return {
        workSessionId: session.id,
        projectId: node.projectId,
        projectNodeId: node.id,
        projectBranchId: node.branchId,
        isPrimary: node.id === primaryProjectNodeId,
        allocationBasisPoints: node.id === primaryProjectNodeId ? 10_000 : 0,
        reportedProgress: progressUpdates.get(node.id)?.toFixed(2) ?? null,
        progressReportedAt: progressUpdates.has(node.id) ? new Date() : null,
      };
    });
    if (projectLinks.length > 0) {
      await db.insert(workSessionProjectLinks).values(projectLinks);
    }
    for (const [nodeId, progress] of progressUpdates) {
      await this.applyReportedProgress(db, actor, session.id, nodeId, progress, recordKind);
    }
    const snapshot = { ...session, breaks, projectLinks,
      ...(administrative ? { administrativeBackfill: { recordedBy: operator.membershipId, evidenceExempt: true } } : {}),
    };
    await db.insert(workSessionVersions).values({
      workSessionId: session.id,
      version: 1,
      snapshot,
      changeReason: administrative ? "管理员补录（免证据，已确认）" : recordKind === "plan" ? "plan_created" : "created",
      changedBy: operator.membershipId,
    });
    await db.insert(auditLogs).values({
      organizationId: actor.organizationId,
      actorMembershipId: operator.membershipId,
      action:
        administrative ? "work_session.admin_backfilled" : recordKind === "plan" ? "work_plan.created" : "work_session.created",
      entityType: "work_session",
      entityId: session.id,
      after: snapshot,
      requestId: requestMeta.requestId,
      userAgent: requestMeta.userAgent,
    });
    await db.insert(outboxEvents).values({
      organizationId: actor.organizationId,
      eventType: "work_session.changed",
      entityType: "work_session",
      entityId: session.id,
      entityVersion: session.version,
      payload: { change: administrative ? "admin_backfilled" : recordKind === "plan" ? "plan_created" : "created" },
    });
    if (administrative) {
      const [approval] = await db.insert(approvalRequests).values({ organizationId: actor.organizationId,
        entityType: "work_session", entityId: session.id, entityVersion: String(session.version),
        requestedBy: operator.membershipId, assignedReviewerId: operator.membershipId,
        status: "approved", anomalyFlags, resolvedAt: new Date(),
      }).returning({ id: approvalRequests.id });
      await db.insert(approvalActions).values({ approvalRequestId: approval!.id, actorMembershipId: operator.membershipId,
        action: "management_corrected", reason: "管理员补录工时，免证据并直接确认。", afterSnapshot: snapshot,
        metadata: { administrativeBackfill: true, targetMembershipId: actor.membershipId },
      });
    }
    return snapshot;
  }

  async listOwn(
    actor: WorkActor,
    limit: number,
    options: WorkSessionListOptions = {},
  ) {
    const sessions = await this.db
      .select()
      .from(workSessions)
      .where(
        and(
          eq(workSessions.organizationId, actor.organizationId),
          eq(workSessions.membershipId, actor.membershipId),
          options.archived ? isNotNull(workSessions.deletedAt) : isNull(workSessions.deletedAt),
          options.recordKind
            ? eq(workSessions.recordKind, options.recordKind)
            : undefined,
          options.approvalStatus ? eq(workSessions.approvalStatus, options.approvalStatus) : undefined,
          options.before ? (options.beforeId
            ? or(lt(workSessions.startAt, options.before), and(eq(workSessions.startAt, options.before), lt(workSessions.id, options.beforeId)))
            : lt(workSessions.startAt, options.before)) : undefined,
          options.from ? gt(workSessions.endAt, options.from) : undefined,
          options.to ? lt(workSessions.startAt, options.to) : undefined,
        ),
      )
      .orderBy(desc(workSessions.startAt), desc(workSessions.id))
      .limit(limit);
    if (sessions.length === 0) return sessions;
    const [links, breaks] = await Promise.all([
      this.db
        .select({
          workSessionId: workSessionProjectLinks.workSessionId,
          projectId: workSessionProjectLinks.projectId,
          projectNodeId: workSessionProjectLinks.projectNodeId,
          projectBranchId: workSessionProjectLinks.projectBranchId,
          isPrimary: workSessionProjectLinks.isPrimary,
          allocationBasisPoints: workSessionProjectLinks.allocationBasisPoints,
          reportedProgress: workSessionProjectLinks.reportedProgress,
          progressReportedAt: workSessionProjectLinks.progressReportedAt,
          projectNodeTitle: projectNodes.title,
        })
        .from(workSessionProjectLinks)
        .innerJoin(
          projectNodes,
          eq(projectNodes.id, workSessionProjectLinks.projectNodeId),
        )
        .where(
          inArray(
            workSessionProjectLinks.workSessionId,
            sessions.map((session) => session.id),
          ),
        ),
      this.db
        .select({
          workSessionId: workBreaks.workSessionId,
          startAt: workBreaks.startAt,
          endAt: workBreaks.endAt,
        })
        .from(workBreaks)
        .where(
          inArray(
            workBreaks.workSessionId,
            sessions.map((session) => session.id),
          ),
        )
        .orderBy(asc(workBreaks.startAt)),
    ]);
    const linksBySession = new Map<string, typeof links>();
    for (const link of links) {
      linksBySession.set(link.workSessionId, [
        ...(linksBySession.get(link.workSessionId) ?? []),
        link,
      ]);
    }
    const breaksBySession = new Map<string, typeof breaks>();
    for (const entry of breaks) {
      breaksBySession.set(entry.workSessionId, [
        ...(breaksBySession.get(entry.workSessionId) ?? []),
        entry,
      ]);
    }
    return sessions.map((session) => {
      const sessionBreaks = breaksBySession.get(session.id) ?? [];
      const startAt = options.from && options.from > session.startAt ? options.from : session.startAt;
      const endAt = options.to && options.to < session.endAt ? options.to : session.endAt;
      const periodNetSeconds = calculateWorkDuration({ startAt, endAt }, sessionBreaks.map((entry) => ({
          startAt: entry.startAt > startAt ? entry.startAt : startAt,
          endAt: entry.endAt < endAt ? entry.endAt : endAt,
        })).filter((entry) => entry.startAt < entry.endAt)).netSeconds;
      return {
        ...session,
        periodNetSeconds,
        projectLinks: linksBySession.get(session.id) ?? [],
        breaks: sessionBreaks,
      };
    });
  }

  /**
   * An immutable backup is only useful if its owner can inspect it.  The
   * join keeps both tenant and membership boundaries in the database query;
   * a guessed record id therefore yields no historical payload.
   */
  async listVersionsOwn(actor: WorkActor, sessionId: string, limit: number) {
    return this.db
      .select({
        id: workSessionVersions.id,
        version: workSessionVersions.version,
        snapshot: workSessionVersions.snapshot,
        changeReason: workSessionVersions.changeReason,
        createdAt: workSessionVersions.createdAt,
      })
      .from(workSessionVersions)
      .innerJoin(
        workSessions,
        eq(workSessions.id, workSessionVersions.workSessionId),
      )
      .where(
        and(
          eq(workSessionVersions.workSessionId, sessionId),
          eq(workSessions.organizationId, actor.organizationId),
          eq(workSessions.membershipId, actor.membershipId),
          isNull(workSessions.deletedAt),
        ),
      )
      .orderBy(desc(workSessionVersions.version))
      .limit(limit);
  }

  /** Move an editable draft without altering its approved financial duration. */
  async rescheduleOwn(
    actor: WorkActor,
    sessionId: string,
    expectedVersion: number,
    startAt: Date,
    endAt: Date,
  ) {
    if (endAt <= startAt)
      throw new WorkSessionValidationError("结束时间必须晚于开始时间。");
    return this.db.transaction(async (tx) => {
      await lockWorkMember(tx, actor);
      const [current] = await tx
        .select()
        .from(workSessions)
        .where(
          and(
            eq(workSessions.id, sessionId),
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            eq(workSessions.version, expectedVersion),
            eq(workSessions.submissionStatus, "draft"),
            inArray(workSessions.approvalStatus, ["not_requested", "returned"]),
            isNull(workSessions.lockedAt),
            isNull(workSessions.deletedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (!current) throw new WorkSessionVersionConflictError();
      if (current.source !== "manual") {
        throw new WorkSessionValidationError("只能改期手工草稿；计时和导入记录保留其原始事实链。");
      }
      const recordKind: WorkRecordKind = isPlanRecord(current.recordKind)
        ? "plan"
        : "fact";
      if (recordKind === "plan") {
        assertPlanWindow(startAt, endAt);
      } else if (endAt > new Date(Date.now() + factualFutureGraceMs)) {
        throw new WorkSessionValidationError("结束时间不能晚于当前时间。");
      }
      if (recordKind === "fact" && !(current.approvalStatus==="returned" && await hasGrace(tx,actor.organizationId,sessionId,startAt,endAt))) await assertManualLookback(tx, actor, startAt);
      const originalDuration =
        current.endAt.getTime() - current.startAt.getTime();
      if (endAt.getTime() - startAt.getTime() !== originalDuration) {
        throw new WorkSessionValidationError(
          "日历改期必须保持原记录时长；如需调整时长，请在记录编辑中完成。",
        );
      }
      const [overlap] = await tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(
          and(
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            ne(workSessions.id, sessionId),
            isNull(workSessions.deletedAt),
            recordKind === "fact"
              ? eq(workSessions.recordKind, "fact")
              : undefined,
            lt(workSessions.startAt, endAt),
            gt(workSessions.endAt, startAt),
          ),
        )
        .limit(1);
      if (overlap && !current.parallelWork)
        throw new WorkSessionConflictError();
      const delta = startAt.getTime() - current.startAt.getTime();
      const [updated] = await tx
        .update(workSessions)
        .set({
          startAt,
          endAt,
          version: current.version + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workSessions.id, sessionId),
            eq(workSessions.version, expectedVersion),
          ),
        )
        .returning();
      if (!updated) throw new WorkSessionVersionConflictError();
      const [breaks, projectLinks] = await Promise.all([
        tx
          .select()
          .from(workBreaks)
          .where(eq(workBreaks.workSessionId, sessionId)),
        tx
          .select()
          .from(workSessionProjectLinks)
          .where(eq(workSessionProjectLinks.workSessionId, sessionId)),
      ]);
      const shiftedBreaks = breaks.map((entry) => ({
        ...entry,
        startAt: new Date(entry.startAt.getTime() + delta),
        endAt: new Date(entry.endAt.getTime() + delta),
      }));
      for (const entry of breaks) {
        await tx
          .update(workBreaks)
          .set({
            startAt: new Date(entry.startAt.getTime() + delta),
            endAt: new Date(entry.endAt.getTime() + delta),
            updatedAt: new Date(),
          })
          .where(eq(workBreaks.id, entry.id));
      }
      await tx
        .insert(workSessionVersions)
        .values({
          workSessionId: updated.id,
          version: updated.version,
          snapshot: { ...updated, breaks: shiftedBreaks, projectLinks },
          changeReason:
            recordKind === "plan"
              ? "plan_calendar_rescheduled"
              : "calendar_rescheduled",
          changedBy: actor.membershipId,
        });
      await tx
        .insert(auditLogs)
        .values({
          organizationId: actor.organizationId,
          actorMembershipId: actor.membershipId,
          action:
            recordKind === "plan"
              ? "work_plan.calendar_rescheduled"
              : "work_session.calendar_rescheduled",
          entityType: "work_session",
          entityId: updated.id,
          before: { ...current, breaks, projectLinks },
          after: { ...updated, breaks: shiftedBreaks, projectLinks },
        });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "work_session.changed",
        entityType: "work_session",
        entityId: updated.id,
        entityVersion: updated.version,
        payload: { change: "rescheduled" },
      });
      return { ...updated, breaks: shiftedBreaks, projectLinks };
    });
  }

  /**
   * Turns a synchronized future plan into an ordinary editable fact only
   * after its end time has arrived. The plan row is not copied: its existing
   * versions, breaks and project links remain one continuous audit chain,
   * while the explicit kind transition makes the boundary visible forever.
   */
  async realizePlanOwn(
    actor: WorkActor,
    sessionId: string,
    expectedVersion: number,
  ) {
    return this.db.transaction(async (tx) => {
      await lockWorkMember(tx, actor);
      const [current] = await tx
        .select()
        .from(workSessions)
        .where(
          and(
            eq(workSessions.id, sessionId),
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            eq(workSessions.version, expectedVersion),
            eq(workSessions.recordKind, "plan"),
            eq(workSessions.submissionStatus, "draft"),
            inArray(workSessions.approvalStatus, ["not_requested", "returned"]),
            isNull(workSessions.lockedAt),
            isNull(workSessions.deletedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (!current) throw new WorkSessionVersionConflictError();
      if (
        current.endAt >
        new Date()
      ) {
        throw new WorkSessionValidationError(
          "计划尚未结束，不能提前转成真实工时。请在实际完成后核对时间与结果再转换。",
        );
      }

      await assertManualLookback(tx, actor, current.startAt);
      const [overlap] = await tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(
          and(
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            eq(workSessions.recordKind, "fact"),
            ne(workSessions.id, sessionId),
            isNull(workSessions.deletedAt),
            lt(workSessions.startAt, current.endAt),
            gt(workSessions.endAt, current.startAt),
          ),
        )
        .limit(1);
      if (overlap && !current.parallelWork) throw new WorkSessionConflictError();

      const [breaks, projectLinks] = await Promise.all([
        tx
          .select()
          .from(workBreaks)
          .where(eq(workBreaks.workSessionId, sessionId)),
        tx
          .select()
          .from(workSessionProjectLinks)
          .where(eq(workSessionProjectLinks.workSessionId, sessionId)),
      ]);
      const anomalyFlags = workDurationAnomalyFlags({
        grossSeconds: current.grossSeconds,
        breakSeconds: current.breakSeconds,
        netSeconds: current.netSeconds,
      });
      const [updated] = await tx
        .update(workSessions)
        .set({
          recordKind: "fact",
          anomalyFlags,
          version: current.version + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workSessions.id, sessionId),
            eq(workSessions.version, expectedVersion),
            eq(workSessions.recordKind, "plan"),
          ),
        )
        .returning();
      if (!updated) throw new WorkSessionVersionConflictError();
      const snapshot = { ...updated, breaks, projectLinks };
      await tx.insert(workSessionVersions).values({
        workSessionId: updated.id,
        version: updated.version,
        snapshot,
        changeReason: "plan_realized_as_work_draft",
        changedBy: actor.membershipId,
      });
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "work_plan.realized_as_work_draft",
        entityType: "work_session",
        entityId: updated.id,
        before: { ...current, breaks, projectLinks },
        after: snapshot,
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "work_session.changed",
        entityType: "work_session",
        entityId: updated.id,
        entityVersion: updated.version,
        payload: { change: "plan_realized" },
      });
      return snapshot;
    });
  }

  async submit(actor: WorkActor, sessionId: string, expectedVersion: number) {
    return this.db.transaction(async (tx) => {
      await lockPayrollInputs(tx, actor.organizationId);
      return this.submitWithin(tx, actor, sessionId, expectedVersion);
    });
  }

  private async submitWithin(tx: WorkExecutor, actor: WorkActor, sessionId: string, expectedVersion: number) {
    const [submissionFact] = await tx.select({ startAt: workSessions.startAt, endAt: workSessions.endAt, approvalStatus:workSessions.approvalStatus }).from(workSessions).where(and(eq(workSessions.id, sessionId), eq(workSessions.organizationId, actor.organizationId), eq(workSessions.membershipId, actor.membershipId), isNull(workSessions.deletedAt))).limit(1);
    if (submissionFact && !(submissionFact.approvalStatus==="returned" && await hasGrace(tx,actor.organizationId,sessionId,submissionFact.startAt,submissionFact.endAt))) await assertWorkSubmissionWindow(tx, actor.organizationId, actor.membershipId, submissionFact.startAt, false);
    const evidence = await tx
      .select({
        id: attachments.id,
        kind: attachments.kind,
        status: attachments.status,
        visibility: attachments.visibility,
      })
      .from(attachmentLinks)
      .innerJoin(attachments, eq(attachments.id, attachmentLinks.attachmentId))
      .where(
        and(
          eq(attachmentLinks.entityType, "work_session"),
          eq(attachmentLinks.entityId, sessionId),
          eq(attachments.organizationId, actor.organizationId),
          isNull(attachments.deletedAt),
        ),
      );
    const reviewableEvidence = evidence.find(
      (item) =>
        item.status === "available" &&
        item.visibility !== "private",
    );
    const intake = !evidence.length ? (await policyFor(tx,actor.organizationId)).policy : null;
    // A text-only submission can enter assisted review but cannot be
    // accepted automatically. Never bypass unfinished or private uploads.
    const contentOnly = intake && intake.mode !== "off" && (!intake.projectId || !!(await tx
      .select({id:workSessionProjectLinks.workSessionId}).from(workSessionProjectLinks)
      .where(and(eq(workSessionProjectLinks.workSessionId, sessionId),
        eq(workSessionProjectLinks.projectId,intake.projectId))).limit(1))[0]);
    if (!reviewableEvidence && !contentOnly) {
      const message = !evidence.length
        ? "当前记录没有已上传证据。只在浏览器中选择文件并不等于上传完成，请等待文件显示“内容已核验”，或添加链接/文字证据。"
        : evidence.some((item) => item.status === "pending_upload")
          ? "文件内容仍在上传或服务端完整性核验中，请等待状态变为“内容已核验”后再提交审核。"
          : evidence.some((item) => item.status === "quarantined")
            ? "已提交的文件未通过大小或 SHA-256 内容核验，请替换该文件后再提交审核。"
            : evidence.some(
                  (item) =>
                    item.status === "available" &&
                    item.visibility === "private",
                )
              ? "证据已经保存，但当前仅本人可见。请把证据可见范围改为“审核与管理”或“关联项目”后再提交。"
              : "当前记录没有审核人可见且已完成内容核验的证据。请检查上传状态和可见范围。";
      throw new WorkSessionEvidenceRequiredError(message);
    }
    const [updated] = await tx
      .update(workSessions)
      .set({
        submissionStatus: "submitted",
        approvalStatus: "pending_review",
        submittedAt: new Date(),
        updatedAt: new Date(),
        version: expectedVersion + 1,
      })
      .where(
        and(
          eq(workSessions.id, sessionId),
          eq(workSessions.organizationId, actor.organizationId),
          eq(workSessions.membershipId, actor.membershipId),
          eq(workSessions.version, expectedVersion),
          eq(workSessions.recordKind, "fact"),
          eq(workSessions.submissionStatus, "draft"),
          inArray(workSessions.approvalStatus, ["not_requested", "returned"]),
          isNull(workSessions.lockedAt),
          isNull(workSessions.deletedAt),
          lt(
            workSessions.endAt,
            new Date(Date.now() + factualFutureGraceMs + 1),
          ),
        ),
      )
      .returning();
    if (!updated) throw new WorkSessionVersionConflictError();
    const [breaks, projectLinks] = await Promise.all([
      tx
        .select()
        .from(workBreaks)
        .where(eq(workBreaks.workSessionId, updated.id)),
      tx
        .select()
        .from(workSessionProjectLinks)
        .where(eq(workSessionProjectLinks.workSessionId, updated.id)),
    ]);
    const snapshot = { ...updated, breaks, projectLinks };
    await tx.insert(workSessionVersions).values({
      workSessionId: updated.id,
      version: updated.version,
      snapshot,
      changeReason: "submitted_for_approval",
      changedBy: actor.membershipId,
    });
    const [approvalRequest] = await tx
      .insert(approvalRequests)
      .values({
        organizationId: actor.organizationId,
        entityType: "work_session",
        entityId: updated.id,
        entityVersion: String(updated.version),
        requestedBy: actor.membershipId,
        priority:
          Array.isArray(updated.anomalyFlags) &&
          updated.anomalyFlags.length > 0
            ? "high"
            : "normal",
        anomalyFlags: updated.anomalyFlags,
      })
      .returning({ id: approvalRequests.id });
    if (!approvalRequest)
      throw new Error("Failed to create approval request");
    await enqueue(tx,"work_session",updated,approvalRequest.id);
    await tx.insert(approvalActions).values({
      approvalRequestId: approvalRequest.id,
      actorMembershipId: actor.membershipId,
      action: "submitted",
      afterSnapshot: snapshot,
    });
    await tx.insert(auditLogs).values({
      organizationId: actor.organizationId,
      actorMembershipId: actor.membershipId,
      action: "work_session.submitted",
      entityType: "work_session",
      entityId: updated.id,
      after: snapshot,
    });
    await tx.insert(outboxEvents).values({
      organizationId: actor.organizationId,
      eventType: "work_session.changed",
      entityType: "work_session",
      entityId: updated.id,
      entityVersion: updated.version,
      payload: { change: "submitted" },
    });
    return snapshot;

  }

  async archiveDraftOwn(actor: WorkActor, id: string, expectedVersion: number, restore = false) {
    return this.db.transaction(async (tx) => {
      await lockWorkMember(tx, actor);
      const [current] = await tx.select().from(workSessions).where(and(eq(workSessions.id, id), eq(workSessions.organizationId, actor.organizationId), eq(workSessions.membershipId, actor.membershipId), eq(workSessions.version, expectedVersion), eq(workSessions.submissionStatus, "draft"), inArray(workSessions.approvalStatus, ["not_requested", "returned"]), isNull(workSessions.lockedAt))).for("update");
      if (!current || Boolean(current.deletedAt) !== restore) throw new WorkSessionVersionConflictError();
      if(!restore&&current.approvalStatus==="returned")await retire(tx,actor.organizationId,"work_session",id);
      if (restore && current.recordKind === "fact") {
        await assertWorkSubmissionWindow(tx, actor.organizationId, actor.membershipId, current.startAt);
        const [period] = await tx.select({ id: payPeriods.id }).from(payPeriods).where(and(eq(payPeriods.organizationId, actor.organizationId), inArray(payPeriods.status, ["locked", "settled"]), lt(payPeriods.startsAt, current.endAt), gt(payPeriods.endsAt, current.startAt))).limit(1);
        if (period) throw new WorkSessionValidationError("原时段已属于锁定周期，不能恢复为可计薪事实；请联系管理员处理更正。");
        const [overlap] = await tx.select({ id: workSessions.id }).from(workSessions).where(and(eq(workSessions.organizationId, actor.organizationId), eq(workSessions.membershipId, actor.membershipId), ne(workSessions.id, id), eq(workSessions.recordKind, "fact"), isNull(workSessions.deletedAt), lt(workSessions.startAt, current.endAt), gt(workSessions.endAt, current.startAt))).limit(1);
        if (overlap && !current.parallelWork) throw new WorkSessionConflictError("原时段现在已有其他事实记录，请先修改或归档冲突草稿，再恢复。");
      }
      const [updated] = await tx.update(workSessions).set({ deletedAt: restore ? null : new Date(), updatedAt: new Date(), version: expectedVersion + 1 }).where(eq(workSessions.id, id)).returning();
      const [breaks, links] = await Promise.all([tx.select().from(workBreaks).where(eq(workBreaks.workSessionId, id)), tx.select().from(workSessionProjectLinks).where(eq(workSessionProjectLinks.workSessionId, id))]);
      await tx.insert(workSessionVersions).values({ workSessionId: id, version: updated!.version, snapshot: { ...updated, breaks, projectLinks: links }, changedBy: actor.membershipId, changeReason: restore ? "draft_restored" : "mistaken_draft_archived" });
      await tx.insert(auditLogs).values({ organizationId: actor.organizationId, actorMembershipId: actor.membershipId, entityType: "work_session", entityId: id, action: restore ? "work_session.draft_restored" : "work_session.draft_archived", before: current, after: updated });
      return updated!;
    });
  }

  async withdrawSubmission(
    actor: WorkActor,
    sessionId: string,
    expectedVersion: number,
  ) {
    return this.db.transaction(async (tx) => {
      await lockPayrollInputs(tx, actor.organizationId);
      const [current] = await tx
        .select()
        .from(workSessions)
        .where(
          and(
            eq(workSessions.id, sessionId),
            eq(workSessions.organizationId, actor.organizationId),
            eq(workSessions.membershipId, actor.membershipId),
            eq(workSessions.version, expectedVersion),
            eq(workSessions.recordKind, "fact"),
            eq(workSessions.submissionStatus, "submitted"),
            eq(workSessions.approvalStatus, "pending_review"),
            isNull(workSessions.lockedAt),
            isNull(workSessions.deletedAt),
          ),
        )
        .limit(1);
      if (!current) throw new WorkSessionVersionConflictError();

      const [request] = await tx
        .update(approvalRequests)
        .set({ status: "cancelled", resolvedAt: new Date() })
        .where(
          and(
            eq(approvalRequests.organizationId, actor.organizationId),
            eq(approvalRequests.entityType, "work_session"),
            eq(approvalRequests.entityId, sessionId),
            eq(approvalRequests.status, "pending"),
          ),
        )
        .returning();
      if (!request) throw new WorkSessionVersionConflictError();

      const [updated] = await tx
        .update(workSessions)
        .set({
          submissionStatus: "draft",
          approvalStatus: "not_requested",
          submittedAt: null,
          updatedAt: new Date(),
          version: expectedVersion + 1,
        })
        .where(
          and(
            eq(workSessions.id, sessionId),
            eq(workSessions.version, expectedVersion),
            eq(workSessions.approvalStatus, "pending_review"),
          ),
        )
        .returning();
      if (!updated) throw new WorkSessionVersionConflictError();

      const [breaks, projectLinks] = await Promise.all([
        tx.select().from(workBreaks).where(eq(workBreaks.workSessionId, sessionId)),
        tx
          .select()
          .from(workSessionProjectLinks)
          .where(eq(workSessionProjectLinks.workSessionId, sessionId)),
      ]);
      const beforeSnapshot = { ...current, breaks, projectLinks };
      const snapshot = { ...updated, breaks, projectLinks };
      await tx.insert(workSessionVersions).values({
        workSessionId: sessionId,
        version: updated.version,
        snapshot,
        changeReason: "approval_submission_withdrawn",
        changedBy: actor.membershipId,
      });
      await tx.insert(approvalActions).values({
        approvalRequestId: request.id,
        actorMembershipId: actor.membershipId,
        action: "cancelled",
        reason: "提交人撤回并准备修改",
        beforeSnapshot,
        afterSnapshot: snapshot,
      });
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "work_session.submission_withdrawn",
        entityType: "work_session",
        entityId: sessionId,
        before: beforeSnapshot,
        after: snapshot,
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "work_session.changed",
        entityType: "work_session",
        entityId: sessionId,
        entityVersion: updated.version,
        payload: { change: "submission_withdrawn" },
      });
      await retire(tx,actor.organizationId,"work_session",sessionId);
      return snapshot;
    });
  }
}
