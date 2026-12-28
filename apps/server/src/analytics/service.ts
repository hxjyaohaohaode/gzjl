import { acceptedForHistory, reviewTime } from "@workbench/shared";
import { policyFor } from "../review/lifecycle.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import { and, desc, eq, gt, ilike, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  organizations,
  memberIdentities,
  orgMemberships,
  orgUnits,
  professionalIdentities,
  projectMembers,
  projectNodes,
  projects,
  users,
  workBreaks,
  workSessionProjectLinks,
  workSessions,
  workTypes,
} from "@workbench/db/schema";
import {
  forecastCalendarSeries,
  type PermissionGrant,
} from "@workbench/shared";

import { fullWorkScope } from "../work/review-scope.js";

export interface AnalyticsActor {
  organizationId: string;
  membershipId: string;
  grants: PermissionGrant[];
}

interface TeamActivityFilters {
  memberId?: string | undefined;
  project?: string | undefined;
  q?: string | undefined;
}

interface TeamWorkTiming {
  startAt: string;
  endAt: string;
  netSeconds: number;
}

export interface AnalyticsFilters {
  projectIds?: string[] | undefined;
  nodeIds?: string[] | undefined;
  workTypeIds?: string[] | undefined;
  memberIds?: string[] | undefined;
  orgUnitIds?: string[] | undefined;
  approvalStates?: Array<
    "not_requested" | "pending_review" | "approved" | "returned" | "locked"
  > | undefined;
  sourceTypes?: Array<"manual" | "timer" | "import"> | undefined;
}

// Construct ICU formatters once per report. A year can require thousands of
// hour boundaries, each with several probes. Never allocate a formatter per probe.
function localClock(timezone: string) {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const hour = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    hourCycle: "h23",
  });
  return {
    dateKey: day.format,
    hourKey: (at: number | Date) => Number(hour.format(at)),
  };
}

function addDateKey(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function fillDailySeries(
  from: Date,
  to: Date,
  timezone: string,
  values: ReadonlyMap<string, number>,
): Array<{ date: string; seconds: number }> {
  const result: Array<{ date: string; seconds: number }> = [];
  const lastInstant = new Date(Math.max(from.getTime(), to.getTime() - 1));
  const { dateKey } = localClock(timezone);
  const last = dateKey(lastInstant);
  let cursor = dateKey(from);
  while (cursor <= last && result.length <= 367) {
    result.push({ date: cursor, seconds: Math.round(values.get(cursor) ?? 0) });
    cursor = addDateKey(cursor, 1);
  }
  return result;
}

export function forecastDailySeries(
  observed: Array<{ date: string; seconds: number }>,
  horizonDays = 7,
): Array<{
  date: string;
  seconds: number;
  lowerSeconds: number;
  upperSeconds: number;
}> {
  return forecastCalendarSeries(
    observed.map((item) => ({ date: item.date, value: item.seconds })),
    horizonDays,
  ).points.map((item) => ({
    date: item.date,
    seconds: item.value,
    lowerSeconds: item.lowerValue,
    upperSeconds: item.upperValue,
  }));
}

export interface TimeInterval {
  startAt: Date;
  endAt: Date;
}

export function clipIntervalsToRange(
  intervals: TimeInterval[],
  from: Date,
  to: Date,
): TimeInterval[] {
  if (to <= from) return [];
  return intervals
    .map((interval) => ({
      startAt: interval.startAt < from ? from : interval.startAt,
      endAt: interval.endAt > to ? to : interval.endAt,
    }))
    .filter((interval) => interval.endAt > interval.startAt);
}

export function subtractBreaks(
  startAt: Date,
  endAt: Date,
  breaks: TimeInterval[],
): TimeInterval[] {
  const intervals: TimeInterval[] = [];
  let cursor = startAt.getTime();
  const end = endAt.getTime();
  for (const entry of [...breaks].sort(
    (left, right) => left.startAt.getTime() - right.startAt.getTime(),
  )) {
    const breakStart = Math.max(cursor, entry.startAt.getTime());
    const breakEnd = Math.min(end, entry.endAt.getTime());
    if (breakStart > cursor) {
      intervals.push({ startAt: new Date(cursor), endAt: new Date(breakStart) });
    }
    cursor = Math.max(cursor, breakEnd);
    if (cursor >= end) break;
  }
  if (cursor < end) intervals.push({ startAt: new Date(cursor), endAt });
  return intervals;
}

/**
 * Split an absolute interval whenever its organization-local calendar hour
 * changes. The binary search also handles non-whole-hour UTC offsets and DST
 * transitions without assuming that a local hour always lasts 3,600 seconds.
 */
export function splitByLocalHour(
  interval: TimeInterval,
  timezone: string,
): Array<TimeInterval & { date: string; hour: number }> {
  return splitHours(interval, localClock(timezone));
}

function splitHours(interval: TimeInterval, clock: ReturnType<typeof localClock>) {
  const segments: Array<TimeInterval & { date: string; hour: number }> = [];
  const end = interval.endAt.getTime();
  let cursor = interval.startAt.getTime();
  const token = (at: number) => `${clock.dateKey(at)}:${clock.hourKey(at)}`;
  while (cursor < end) {
    const currentToken = token(cursor);
    const probeEnd = Math.min(end, cursor + 3 * 3_600_000);
    // Most local hours end on a UTC hour. Verify both sides first, then fall
    // back to the original search for fractional offsets or a repeated hour.
    const candidate = Math.min(end, (Math.floor(cursor / 3_600_000) + 1) * 3_600_000);
    let segmentEnd = end;
    if (token(candidate - 1) === currentToken && (candidate === end || token(candidate) !== currentToken)) {
      segmentEnd = candidate;
    } else if (probeEnd < end || token(Math.max(cursor, probeEnd - 1)) !== currentToken) {
      let low = cursor + 1;
      let high = probeEnd;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (token(middle) === currentToken) low = middle + 1;
        else high = middle;
      }
      segmentEnd = low;
    }
    const startAt = new Date(cursor);
    segments.push({
      startAt,
      endAt: new Date(segmentEnd),
      date: clock.dateKey(startAt),
      hour: clock.hourKey(startAt),
    });
    cursor = segmentEnd;
  }
  return segments;
}

export class AnalyticsService {
  constructor(private readonly db: Database) {}

  async buildAccessCondition(actor: AnalyticsActor): Promise<SQL> {
    const broadPermissions = new Set([
      "work.view_full_scope",
      "analytics.view_team",
    ]);
    const relevant = actor.grants.filter((grant) => broadPermissions.has(grant.permission));
    if (relevant.some((grant) => grant.scopeKind === "organization")) {
      return eq(workSessions.organizationId, actor.organizationId);
    }
    const conditions: SQL[] = [eq(workSessions.membershipId, actor.membershipId)];
    const unitIds = relevant
      .filter((grant) => grant.scopeKind === "org_unit" && grant.scopeId)
      .map((grant) => grant.scopeId!);
    if (unitIds.length > 0) {
      const memberships = await this.db
        .select({ id: orgMemberships.id })
        .from(orgMemberships)
        .where(
          and(
            eq(orgMemberships.organizationId, actor.organizationId),
            inArray(orgMemberships.orgUnitId, unitIds),
          ),
        );
      if (memberships.length > 0) {
        conditions.push(inArray(workSessions.membershipId, memberships.map((item) => item.id)));
      }
    }
    const projectIds = relevant
      .filter((grant) => grant.scopeKind === "project" && grant.scopeId)
      .map((grant) => grant.scopeId!);
    if (projectIds.length > 0) {
      const linked = await this.db
        .select({ id: workSessionProjectLinks.workSessionId })
        .from(workSessionProjectLinks)
        .where(inArray(workSessionProjectLinks.projectId, projectIds));
      if (linked.length > 0) {
        conditions.push(inArray(workSessions.id, linked.map((item) => item.id)));
      }
    }
    return and(
      eq(workSessions.organizationId, actor.organizationId),
      or(...conditions),
    )!;
  }

  async summary(
    actor: AnalyticsActor,
    from: Date,
    to: Date,
    filters: AnalyticsFilters = {},
    forecastDays = 7,
  ) {
    const [organization] = await this.db
      .select({ timezone: organizations.timezone })
      .from(organizations)
      .where(eq(organizations.id, actor.organizationId))
      .limit(1);
    const timezone = organization?.timezone ?? "Asia/Shanghai";
    const access = await this.buildAccessCondition(actor);
    const baseRows = await this.db
      .select({
        // Long-range aggregates do not need the content or result of each session.
        session: {
          id: workSessions.id,
          membershipId: workSessions.membershipId,
          startAt: workSessions.startAt,
          endAt: workSessions.endAt,
          primaryProjectNodeId: workSessions.primaryProjectNodeId,
          approvalStatus: workSessions.approvalStatus,
          submissionStatus: workSessions.submissionStatus,
          netSeconds: workSessions.netSeconds,
          billableSeconds: workSessions.billableSeconds,
          source: workSessions.source,
          anomalyFlags: workSessions.anomalyFlags,
        },
        displayName: users.displayName,
        orgUnitId: orgMemberships.orgUnitId,
        orgUnitName: orgUnits.name,
        projectId: projects.id,
        projectName: projects.name,
        projectStatus: projects.status,
        projectDueAt: projects.dueAt,
        workTypeId: workTypes.id,
        workTypeName: workTypes.name,
      })
      .from(workSessions)
      .innerJoin(orgMemberships, eq(orgMemberships.id, workSessions.membershipId))
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(orgUnits, eq(orgUnits.id, orgMemberships.orgUnitId))
      .leftJoin(projectNodes, eq(projectNodes.id, workSessions.primaryProjectNodeId))
      .leftJoin(projects, eq(projects.id, projectNodes.projectId))
      .leftJoin(workTypes, eq(workTypes.id, workSessions.workTypeId))
      .where(
        and(
          access,
          gt(workSessions.endAt, from),
          lt(workSessions.startAt, to),
          eq(workSessions.recordKind, "fact"),
          isNull(workSessions.deletedAt),
        ),
      )
      .orderBy(workSessions.startAt);
    const selectedProjects = new Set(filters.projectIds ?? []);
    const selectedNodes = new Set(filters.nodeIds ?? []);
    const selectedWorkTypes = new Set(filters.workTypeIds ?? []);
    const selectedMembers = new Set(filters.memberIds ?? []);
    const selectedOrgUnits = new Set(filters.orgUnitIds ?? []);
    const selectedApprovals = new Set(filters.approvalStates ?? []);
    const selectedSources = new Set(filters.sourceTypes ?? []);
    const rows = baseRows.filter((row) => {
      if (selectedProjects.size && (!row.projectId || !selectedProjects.has(row.projectId))) return false;
      if (selectedNodes.size && (!row.session.primaryProjectNodeId || !selectedNodes.has(row.session.primaryProjectNodeId))) return false;
      if (selectedWorkTypes.size && (!row.workTypeId || !selectedWorkTypes.has(row.workTypeId))) return false;
      if (selectedMembers.size && !selectedMembers.has(row.session.membershipId)) return false;
      if (selectedOrgUnits.size && (!row.orgUnitId || !selectedOrgUnits.has(row.orgUnitId))) return false;
      if (selectedApprovals.size && !selectedApprovals.has(row.session.approvalStatus)) return false;
      if (selectedSources.size && !selectedSources.has(row.session.source)) return false;
      return true;
    });
    const breaks = rows.length
      ? await this.db
          .select({
            workSessionId: workBreaks.workSessionId,
            startAt: workBreaks.startAt,
            endAt: workBreaks.endAt,
          })
          .from(workBreaks)
          .where(inArray(workBreaks.workSessionId, rows.map((row) => row.session.id)))
      : [];
    const breaksBySession = new Map<string, TimeInterval[]>();
    for (const entry of breaks) {
      breaksBySession.set(entry.workSessionId, [
        ...(breaksBySession.get(entry.workSessionId) ?? []),
        entry,
      ]);
    }

    const byDay = new Map<string, number>();
    const byMember = new Map<
      string,
      { membershipId: string; displayName: string; seconds: number }
    >();
    const byProject = new Map<
      string,
      {
        projectId: string | null;
        projectName: string;
        projectStatus: string | null;
        dueAt: Date | null;
        seconds: number;
      }
    >();
    const byWorkType = new Map<
      string,
      { workTypeId: string | null; workTypeName: string; seconds: number }
    >();
    const byOrgUnit = new Map<
      string,
      { orgUnitId: string | null; orgUnitName: string; seconds: number }
    >();
    const bySource = new Map<string, { source: string; seconds: number; count: number }>();
    const byApproval = new Map<string, { status: string; seconds: number; count: number }>();
    const projectWorkTypes = new Map<
      string,
      {
        projectId: string | null;
        projectName: string;
        workTypeId: string | null;
        workTypeName: string;
        seconds: number;
      }
    >();
    const flowNodes = new Map<string, { id: string; label: string; kind: "project" | "work_type" | "approval" }>();
    const flowLinks = new Map<string, { source: string; target: string; seconds: number }>();
    const anomalies = new Map<string, { category: string; count: number; seconds: number }>();
    const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, seconds: 0, count: 0 }));
    const includedSessionIds = new Set<string>();
    const addFlow = (source: string, target: string, seconds: number) => {
      const key = `${source}\u0000${target}`;
      const current = flowLinks.get(key) ?? { source, target, seconds: 0 };
      current.seconds += seconds;
      flowLinks.set(key, current);
    };
    let totalSeconds = 0;
    let approvedSeconds = 0;
    let pendingSeconds = 0;
    const clock = localClock(timezone);
    let processed = 0;
    for (const row of rows) {
      if (++processed % 64 === 0) await yieldToEventLoop();
      const productiveIntervals = clipIntervalsToRange(
        subtractBreaks(
          row.session.startAt,
          row.session.endAt,
          breaksBySession.get(row.session.id) ?? [],
        ),
        from,
        to,
      );
      const sessionSeconds = productiveIntervals.reduce(
        (total, interval) =>
          total + (interval.endAt.getTime() - interval.startAt.getTime()) / 1_000,
        0,
      );
      if (sessionSeconds <= 0) continue;
      includedSessionIds.add(row.session.id);
      totalSeconds += sessionSeconds;
      if (["approved", "locked"].includes(row.session.approvalStatus)) {
        approvedSeconds += sessionSeconds;
      }
      if (row.session.approvalStatus === "pending_review") {
        pendingSeconds += sessionSeconds;
      }
      for (const interval of productiveIntervals) {
        for (const segment of splitHours(interval, clock)) {
          const seconds =
            (segment.endAt.getTime() - segment.startAt.getTime()) / 1_000;
          byDay.set(segment.date, (byDay.get(segment.date) ?? 0) + seconds);
          const hour = byHour[segment.hour]!;
          hour.seconds += seconds;
        }
      }
      const member = byMember.get(row.session.membershipId) ?? {
        membershipId: row.session.membershipId,
        displayName: row.displayName,
        seconds: 0,
      };
      member.seconds += sessionSeconds;
      byMember.set(row.session.membershipId, member);
      const projectKey = row.projectId ?? "unassigned";
      const project = byProject.get(projectKey) ?? {
        projectId: row.projectId,
        projectName: row.projectName ?? "未关联项目",
        projectStatus: row.projectStatus,
        dueAt: row.projectDueAt,
        seconds: 0,
      };
      project.seconds += sessionSeconds;
      byProject.set(projectKey, project);
      const typeKey = row.workTypeId ?? "unassigned";
      const workType = byWorkType.get(typeKey) ?? {
        workTypeId: row.workTypeId,
        workTypeName: row.workTypeName ?? "未分类",
        seconds: 0,
      };
      workType.seconds += sessionSeconds;
      byWorkType.set(typeKey, workType);
      const unitKey = row.orgUnitId ?? "unassigned";
      const unit = byOrgUnit.get(unitKey) ?? {
        orgUnitId: row.orgUnitId,
        orgUnitName: row.orgUnitName ?? "未分配组织单元",
        seconds: 0,
      };
      unit.seconds += sessionSeconds;
      byOrgUnit.set(unitKey, unit);
      const source = bySource.get(row.session.source) ?? {
        source: row.session.source,
        seconds: 0,
        count: 0,
      };
      source.seconds += sessionSeconds;
      source.count += 1;
      bySource.set(row.session.source, source);
      const approval = byApproval.get(row.session.approvalStatus) ?? {
        status: row.session.approvalStatus,
        seconds: 0,
        count: 0,
      };
      approval.seconds += sessionSeconds;
      approval.count += 1;
      byApproval.set(row.session.approvalStatus, approval);
      byHour[clock.hourKey(productiveIntervals[0]!.startAt)]!.count += 1;

      const jointKey = `${projectKey}\u0000${typeKey}`;
      const joint = projectWorkTypes.get(jointKey) ?? {
        projectId: row.projectId,
        projectName: row.projectName ?? "未关联项目",
        workTypeId: row.workTypeId,
        workTypeName: row.workTypeName ?? "未分类",
        seconds: 0,
      };
      joint.seconds += sessionSeconds;
      projectWorkTypes.set(jointKey, joint);

      const projectNodeId = `project:${projectKey}`;
      const typeNodeId = `work_type:${typeKey}`;
      const approvalNodeId = `approval:${row.session.approvalStatus}`;
      flowNodes.set(projectNodeId, {
        id: projectNodeId,
        label: row.projectName ?? "未关联项目",
        kind: "project",
      });
      flowNodes.set(typeNodeId, {
        id: typeNodeId,
        label: row.workTypeName ?? "未分类",
        kind: "work_type",
      });
      flowNodes.set(approvalNodeId, {
        id: approvalNodeId,
        label: row.session.approvalStatus,
        kind: "approval",
      });
      addFlow(projectNodeId, typeNodeId, sessionSeconds);
      addFlow(typeNodeId, approvalNodeId, sessionSeconds);

      const anomalyFlags = Array.isArray(row.session.anomalyFlags)
        ? row.session.anomalyFlags.filter((value): value is string => typeof value === "string")
        : [];
      for (const category of anomalyFlags) {
        const anomaly = anomalies.get(category) ?? { category, count: 0, seconds: 0 };
        anomaly.count += 1;
        anomaly.seconds += sessionSeconds;
        anomalies.set(category, anomaly);
      }
    }

    const activeProjectIds = [...byProject.values()]
      .flatMap((item) => (item.projectId ? [item.projectId] : []));
    const projectNodeRows = activeProjectIds.length
      ? await this.db
          .select({
            projectId: projectNodes.projectId,
            status: projectNodes.status,
            progress: projectNodes.progress,
            weight: projectNodes.weight,
          })
          .from(projectNodes)
          .where(
            and(
              inArray(projectNodes.projectId, activeProjectIds),
              isNull(projectNodes.deletedAt),
            ),
          )
      : [];
    const projectHealth = [...byProject.values()]
      .filter((item): item is typeof item & { projectId: string } => item.projectId !== null)
      .map((item) => {
        const nodes = projectNodeRows.filter((node) => node.projectId === item.projectId);
        const activeNodes = nodes.filter((node) => node.status !== "cancelled");
        const totalWeight = activeNodes.reduce((total, node) => total + Number(node.weight), 0);
        const progress = totalWeight > 0
          ? activeNodes.reduce(
              (total, node) => total + Number(node.progress) * Number(node.weight),
              0,
            ) / totalWeight
          : 0;
        return {
          projectId: item.projectId,
          projectName: item.projectName,
          status: item.projectStatus,
          dueAt: item.dueAt,
          seconds: Math.round(item.seconds),
          progress: Math.round(progress * 100) / 100,
          blockedNodes: nodes.filter((node) => node.status === "blocked").length,
          totalNodes: nodes.length,
        };
      })
      .sort((left, right) => right.blockedNodes - left.blockedNodes || right.seconds - left.seconds);
    const dailyObserved = fillDailySeries(from, to, timezone, byDay);
    const forecastResult = forecastCalendarSeries(
      dailyObserved.map((item) => ({ date: item.date, value: item.seconds })),
      forecastDays,
    );
    const forecast = forecastResult.points.map((item) => ({
      date: item.date,
      seconds: item.value,
      lowerSeconds: item.lowerValue,
      upperSeconds: item.upperValue,
      confidence: item.confidence,
    }));
    const availableMembers = new Map<string, string>();
    const availableProjects = new Map<string, string>();
    const availableWorkTypes = new Map<string, string>();
    const availableOrgUnits = new Map<string, string>();
    for (const row of baseRows) {
      availableMembers.set(row.session.membershipId, row.displayName);
      if (row.projectId) availableProjects.set(row.projectId, row.projectName ?? "未命名项目");
      if (row.workTypeId) availableWorkTypes.set(row.workTypeId, row.workTypeName ?? "未分类");
      if (row.orgUnitId) availableOrgUnits.set(row.orgUnitId, row.orgUnitName ?? "未命名组织单元");
    }
    const {policy}=await policyFor(this.db,actor.organizationId);
    const byPerson=new Map<string,typeof rows>();
    for(const row of rows)if(row.session.submissionStatus==="submitted"){
      const list=byPerson.get(row.session.membershipId)??[];list.push(row);byPerson.set(row.session.membershipId,list);
    }
    const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone });
    const load=[...byPerson.entries()].map(([membershipId,list])=>{
      const r=reviewTime(list.map(({session})=>({...session,breaks:breaksBySession.get(session.id)??[]})),timezone,undefined,policy,{startAt:from,endAt:to});
      const invalid = new Set(r.discrepancies);
      // Keep partial boundary sessions in the totals. Use complete, verified
      // sessions only when describing the employee's typical shift.
      const accepted = list.map(row => row.session).filter(s =>
        acceptedForHistory(s) && s.startAt >= from && s.endAt <= to && !invalid.has(s.id)
      );
      const lengths = accepted.map(s => s.netSeconds).sort((a,b) => a-b);
      const n = lengths.length;
      const habits = n ? {
        accepted: n,
        average: Math.round(lengths.reduce((sum, seconds) => sum + seconds, 0) / n),
        median: (lengths[Math.floor((n-1)/2)]! + lengths[Math.floor(n/2)]!) / 2,
        p90: lengths[Math.ceil(0.9*n)-1]!,
        overnight: accepted.filter(s => localDay.format(s.startAt) !== localDay.format(+s.endAt - 1)).length,
        withBreaks: accepted.filter(s => breaksBySession.get(s.id)?.length).length,
        sufficient: n >= 20 && new Set(accepted.map(s => localDay.format(s.startAt))).size >= 10,
      } : null;
      return {membershipId,habits,displayName:list[0]!.displayName,coverage:r.coverage,activeDays:r.days.length,flags:r.flags,continuous:r.continuous,rolling:r.rolling,
        longDays:r.days.filter(d=>d.high||d.overlap),meanSeconds:r.days.length?Math.round(r.days.reduce((s,d)=>s+d.seconds,0)/r.days.length):null};
    });
    return {
      workload:{members:load,dailyHours:policy.dailyHours,memberDays:load.reduce((s,r)=>s+r.activeDays,0),checked:load.reduce((s,r)=>s+r.coverage,0)},
      range: { from, to, timezone },
      totals: {
        sessionCount: includedSessionIds.size,
        totalSeconds: Math.round(totalSeconds),
        approvedSeconds: Math.round(approvedSeconds),
        pendingSeconds: Math.round(pendingSeconds),
      },
      appliedFilters: filters,
      availableFilters: {
        members: [...availableMembers].map(([id, label]) => ({ id, label })),
        projects: [...availableProjects].map(([id, label]) => ({ id, label })),
        workTypes: [...availableWorkTypes].map(([id, label]) => ({ id, label })),
        orgUnits: [...availableOrgUnits].map(([id, label]) => ({ id, label })),
        approvalStates: [...new Set(baseRows.map((row) => row.session.approvalStatus))],
        sourceTypes: [...new Set(baseRows.map((row) => row.session.source))],
      },
      // Keep zero-work calendar days. Omitting them made the x-axis spacing
      // misleading and caused both the heatmap and forecast to visually join
      // work performed several days apart as if it were consecutive.
      byDay: dailyObserved,
      byMember: [...byMember.values()]
        .map((item) => ({ ...item, seconds: Math.round(item.seconds) }))
        .sort((a, b) => b.seconds - a.seconds),
      byProject: [...byProject.values()]
        .map((item) => ({ ...item, seconds: Math.round(item.seconds) }))
        .sort((a, b) => b.seconds - a.seconds),
      byWorkType: [...byWorkType.values()]
        .map((item) => ({ ...item, seconds: Math.round(item.seconds) }))
        .sort((a, b) => b.seconds - a.seconds),
      byOrgUnit: [...byOrgUnit.values()]
        .map((item) => ({ ...item, seconds: Math.round(item.seconds) }))
        .sort((a, b) => b.seconds - a.seconds),
      bySource: [...bySource.values()]
        .map((item) => ({ ...item, seconds: Math.round(item.seconds) }))
        .sort((a, b) => b.seconds - a.seconds),
      byApproval: [...byApproval.values()]
        .map((item) => ({ ...item, seconds: Math.round(item.seconds) }))
        .sort((a, b) => b.seconds - a.seconds),
      byHour: byHour.map((item) => ({ ...item, seconds: Math.round(item.seconds) })),
      projectWorkTypes: [...projectWorkTypes.values()]
        .map((item) => ({ ...item, seconds: Math.round(item.seconds) }))
        .sort((a, b) => b.seconds - a.seconds),
      flow: {
        nodes: [...flowNodes.values()],
        links: [...flowLinks.values()].map((item) => ({ ...item, seconds: Math.round(item.seconds) })),
      },
      anomalies: [...anomalies.values()]
        .map((item) => ({ ...item, seconds: Math.round(item.seconds) }))
        .sort((a, b) => b.count - a.count),
      projectHealth,
      forecast: {
        observed: dailyObserved,
        predicted: forecast,
        model: {
          method: forecastResult.method,
          sampleDays: forecastResult.sampleDays,
          nonZeroSampleDays: forecastResult.nonZeroSampleDays,
          horizonDays: forecast.length,
          validationPoints: forecastResult.validationPoints,
          validationWape: forecastResult.validationWape,
          intervalCoverage: forecastResult.intervalCoverage,
          seasonalityStrength: forecastResult.seasonalityStrength,
          trendPerDay: forecastResult.trendPerDay,
        },
      },
      funnel: [
        { stage: "已记录", count: includedSessionIds.size },
        { stage: "已提交", count: rows.filter((row) => includedSessionIds.has(row.session.id) && row.session.submissionStatus === "submitted").length },
        { stage: "已批准", count: rows.filter((row) => includedSessionIds.has(row.session.id) && ["approved", "locked"].includes(row.session.approvalStatus)).length },
        { stage: "可计薪", count: rows.filter((row) => includedSessionIds.has(row.session.id) && row.session.billableSeconds !== null && ["approved", "locked"].includes(row.session.approvalStatus)).length },
      ],
    };
  }

  async teamActivity(actor: AnalyticsActor, limit = 30, filters: TeamActivityFilters = {}) {
    const timingScope = fullWorkScope(actor.grants);
    const memberProjectRows = await this.db
      .select({
        membershipId: orgMemberships.id,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        positionTitle: orgMemberships.positionTitle,
        projectName: projects.name,
      })
      .from(orgMemberships)
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(projectMembers, and(
        eq(projectMembers.membershipId, orgMemberships.id),
        isNull(projectMembers.leftAt),
      ))
      .leftJoin(projects, and(
        eq(projects.id, projectMembers.projectId),
        eq(projects.organizationId, actor.organizationId),
        isNull(projects.deletedAt),
      ))
      .where(and(
        eq(orgMemberships.organizationId, actor.organizationId),
        eq(orgMemberships.status, "active"),
        isNull(orgMemberships.leftAt),
      ));

    const rows = await this.submittedTeamWork(actor.organizationId, filters, timingScope)
      .orderBy(desc(workSessions.endAt), desc(workSessions.id))
      .limit(limit);
    const activities = rows.map(({ timing, ...content }) =>
      timing ? { ...content, timing } : content,
    );

    const membersById = new Map<
      string,
      {
        membershipId: string;
        displayName: string;
        avatarUrl: string | null;
        positionTitle: string | null;
        projectNames: Set<string>;
      }
    >();
    for (const row of memberProjectRows) {
      const member = membersById.get(row.membershipId) ?? {
        membershipId: row.membershipId,
        displayName: row.displayName,
        avatarUrl: row.avatarUrl,
        positionTitle: row.positionTitle,
        projectNames: new Set<string>(),
      };
      if (row.projectName) member.projectNames.add(row.projectName);
      membersById.set(row.membershipId, member);
    }
    const membershipIds = [...membersById.keys()];
    const identityRows = membershipIds.length
      ? await this.db
          .select({
            membershipId: memberIdentities.membershipId,
            name: professionalIdentities.name,
          })
          .from(memberIdentities)
          .innerJoin(
            professionalIdentities,
            eq(professionalIdentities.id, memberIdentities.identityId),
          )
          .where(
            and(
              inArray(memberIdentities.membershipId, membershipIds),
              eq(professionalIdentities.organizationId, actor.organizationId),
              isNull(professionalIdentities.archivedAt),
            ),
          )
      : [];
    const identitiesByMembership = new Map<string, string[]>();
    for (const identity of identityRows) {
      identitiesByMembership.set(identity.membershipId, [
        ...(identitiesByMembership.get(identity.membershipId) ?? []),
        identity.name,
      ]);
    }
    const latestByMembership = new Map<string, (typeof activities)[number]>();
    for (const activity of activities) {
      if (!latestByMembership.has(activity.membershipId)) {
        latestByMembership.set(activity.membershipId, activity);
      }
    }

    return {
      scope: "organization" as const,
      canViewTiming: timingScope !== null,
      items: activities,
      members: [...membersById.values()]
        .map((member) => ({
          membershipId: member.membershipId,
          displayName: member.displayName,
          avatarUrl: member.avatarUrl,
          positionTitle: member.positionTitle,
          projectNames: [...member.projectNames].sort((left, right) =>
            left.localeCompare(right, "zh-CN"),
          ),
          professionalIdentities: identitiesByMembership.get(member.membershipId) ?? [],
          lastActivity: latestByMembership.get(member.membershipId) ?? null,
        }))
        .sort((left, right) =>
          left.displayName.localeCompare(right.displayName, "zh-CN"),
        ),
    };
  }

  async teamActivityTimeline(
    actor: AnalyticsActor & { timezone: string },
    date: string,
    filters: TeamActivityFilters = {},
  ) {
    const timingScope = fullWorkScope(actor.grants);
    if (!timingScope) return null;

    // Use organization-local calendar boundaries and include records spanning midnight.
    const from = sql`(${date}::date::timestamp at time zone ${actor.timezone})`;
    const to = sql`((${date}::date + 1)::timestamp at time zone ${actor.timezone})`;
    const rows = await this.submittedTeamWork(actor.organizationId, filters, timingScope, and(
      timingScope,
      gt(workSessions.endAt, from),
      lt(workSessions.startAt, to),
    )).orderBy(workSessions.startAt, workSessions.id);

    const items = rows.flatMap(({ timing, ...content }) => timing ? [{ ...content, ...timing }] : []);
    if (!items.length) return { items, totals: [] };

    // Only return sums for displayed members. Reuse the same permission and
    // project/search predicates as the day query, without the feed's item cap.
    const month = sql`date_trunc('month', ${date}::date::timestamp)`;
    const monthFrom = sql`(${month} at time zone ${actor.timezone})`;
    const monthTo = sql`((${month} + interval '1 month') at time zone ${actor.timezone})`;
    const eligible = this.submittedTeamWork(actor.organizationId, filters, null, and(
      timingScope,
      inArray(workSessions.membershipId, [...new Set(items.map((item) => item.membershipId))]),
      gt(workSessions.endAt, monthFrom),
      lt(workSessions.startAt, monthTo),
    )).as("eligible");

    // Whole records use their stored net duration. Only boundary records
    // need an intersection with their actual break intervals.
    const netIn = (start: SQL, end: SQL) => sql<number>`round(sum(case
      when ${workSessions.endAt} <= ${start} or ${workSessions.startAt} >= ${end} then 0
      when ${workSessions.startAt} >= ${start} and ${workSessions.endAt} <= ${end}
        then ${workSessions.netSeconds}
      else greatest(0, least(${workSessions.netSeconds},
        extract(epoch from least(${workSessions.endAt}, ${end}) - greatest(${workSessions.startAt}, ${start}))
        - coalesce((select sum(extract(epoch from least(b.end_at, ${end}) - greatest(b.start_at, ${start})))
          from ${workBreaks} b where b.work_session_id = ${workSessions.id}
          and b.end_at > ${start} and b.start_at < ${end}), 0)))
      end))`.mapWith(Number);
    const totals = await this.db.select({
      membershipId: workSessions.membershipId,
      daySeconds: netIn(from, to),
      monthSeconds: netIn(monthFrom, monthTo),
    }).from(workSessions).innerJoin(eligible, eq(eligible.id, workSessions.id))
      .groupBy(workSessions.membershipId);
    return { items, totals };
  }

  private submittedTeamWork(
    organizationId: string,
    filters: TeamActivityFilters,
    timingScope: SQL | null,
    condition?: SQL,
  ) {
    const pattern = filters.q ? `%${filters.q.replace(/[\\%_]/g, "\\$&")}%` : null;
    // The public feed includes every submitted description. Timing is projected
    // only for records covered by a full-work grant.
    return this.db
      .select({
        id: workSessions.id,
        membershipId: workSessions.membershipId,
        displayName: users.displayName,
        content: workSessions.content,
        result: workSessions.result,
        projectName: projects.name,
        timing: timingScope ? sql<TeamWorkTiming | null>`case when ${timingScope} then jsonb_build_object(
          'startAt', ${workSessions.startAt}, 'endAt', ${workSessions.endAt}, 'netSeconds', ${workSessions.netSeconds}
        ) end` : sql<null>`null`,
      })
      .from(workSessions)
      .innerJoin(orgMemberships, and(
        eq(orgMemberships.id, workSessions.membershipId),
        eq(orgMemberships.organizationId, organizationId),
      ))
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(projectNodes, eq(projectNodes.id, workSessions.primaryProjectNodeId))
      .leftJoin(projects, and(
        eq(projects.id, projectNodes.projectId),
        eq(projects.organizationId, organizationId),
        isNull(projects.deletedAt),
      ))
      .where(and(
        eq(workSessions.organizationId, organizationId),
        eq(workSessions.recordKind, "fact"),
        eq(workSessions.submissionStatus, "submitted"),
        isNull(workSessions.deletedAt),
        filters.memberId ? eq(workSessions.membershipId, filters.memberId) : undefined,
        filters.project === "__unlinked" ? isNull(projects.name)
          : filters.project ? eq(projects.name, filters.project) : undefined,
        pattern ? or(
          ilike(workSessions.content, pattern),
          ilike(workSessions.result, pattern),
          ilike(users.displayName, pattern),
          ilike(projects.name, pattern),
        ) : undefined,
        condition,
      ));
  }
}
