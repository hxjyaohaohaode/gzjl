import { and, desc, eq, gt, inArray, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  orgMemberships,
  projectNodes,
  projects,
  reviewCases,
  users,
  workBreaks,
  workSessionProjectLinks,
  workSessions as work,
  workTypes,
} from "@workbench/db/schema";
import { historyWindowDays } from "@workbench/shared";
import { workContentScope } from "../work/review-scope.js";
import type { AnalyticsActor } from "../analytics/service.js";
import { buildWorkHistory, type Focus, type HistoryRow } from "./work-history.js";

type ReadStore = Pick<Database, "select">;
export interface HistoryScope {
  organizationId: string;
  through: Date;
  zone: string;
  focus?: Focus;
}
type Scope = HistoryScope &
  (
    | { kind: "self"; member: string }
    | { kind: "team"; actor: AnalyticsActor; access: SQL }
    | { kind: "review"; member: string; exclude: string; projectId?: string }
  );

// Restrict narratives before loading them. Team aggregate permissions alone
// never open another member's history, corrections or private attachments.
export async function readHistory(db: ReadStore, scope: Scope) {
  const org = scope.organizationId;
  const filter =
    scope.kind === "team"
      ? and(
          eq(work.organizationId, scope.actor.organizationId),
          scope.access,
          workContentScope(scope.actor.membershipId, scope.actor.grants),
        )
      : eq(work.membershipId, scope.member);
  const project = scope.kind === "review" ? scope.projectId : undefined;
  const rows = await db
    .select({
      id: work.id,
      version: work.version,
      membershipId: work.membershipId,
      name: users.displayName,
      role: orgMemberships.positionTitle,
      startAt: work.startAt,
      endAt: work.endAt,
      submittedAt: work.submittedAt,
      netSeconds: work.netSeconds,
      approvalStatus: work.approvalStatus,
      content: sql<string>`left(${work.content},640)`,
      result: sql<string>`left(${work.result},260)`,
      blockers: sql<string>`left(${work.blockers},120)`,
      nextStep: sql<string>`left(${work.nextStep},120)`,
      type: workTypes.name,
      project: projects.name,
      projectId: projects.id,
      node: projectNodes.title,
      nodeId: projectNodes.id,
      // Only a closed outcome is meaningful. Discard old model suspicions and
      // all free-form reviewer notes; they cannot become facts about a person.
      correction: sql<HistoryRow["correction"] | null>`(
      select case
        when ${reviewCases.state} = 'approved' and ${reviewCases.facts}->'priorReturn' is not null then 'reversed'
        when ${reviewCases.state} = 'restored' or ${reviewCases.facts}->>'origin' = 'restored' then 'restored'
        when ${reviewCases.state} = 'approved' and ${reviewCases.facts}->>'origin' = 'amendment' then 'resubmitted'
        else null end
      from ${reviewCases} where ${reviewCases.organizationId} = ${work.organizationId}
        and ${reviewCases.entityId} = ${work.id} and ${reviewCases.kind} = 'work_session'
        and ${reviewCases.membershipId} = ${work.membershipId}
        and ${reviewCases.state} in ('approved','restored')
      order by ${reviewCases.version} desc limit 1)`,
    })
    .from(work)
    .innerJoin(
      orgMemberships,
      and(eq(orgMemberships.id, work.membershipId), eq(orgMemberships.organizationId, org)),
    )
    .innerJoin(users, eq(users.id, orgMemberships.userId))
    .leftJoin(workTypes, and(eq(workTypes.id, work.workTypeId), eq(workTypes.organizationId, org)))
    .leftJoin(
      projectNodes,
      and(
        eq(projectNodes.id, work.primaryProjectNodeId),
        isNull(projectNodes.deletedAt),
        sql`exists(select 1 from ${projects} where ${projects.id} = ${projectNodes.projectId}
        and ${projects.organizationId} = ${org} and ${projects.deletedAt} is null)`,
      ),
    )
    .leftJoin(projects, eq(projects.id, projectNodes.projectId))
    .where(
      and(
        eq(work.organizationId, org),
        filter,
        eq(work.recordKind, "fact"),
        eq(work.submissionStatus, "submitted"),
        inArray(work.approvalStatus, ["approved", "locked"]),
        isNull(work.deletedAt),
        gt(work.startAt, new Date(+scope.through - historyWindowDays * 86400000)),
        lte(work.endAt, scope.through),
        scope.kind === "review" ? ne(work.id, scope.exclude) : undefined,
        project
          ? or(
              eq(projects.id, project),
              sql`exists(select 1 from ${workSessionProjectLinks}
        where ${workSessionProjectLinks.workSessionId} = ${work.id} and ${workSessionProjectLinks.projectId} = ${project})`,
            )
          : undefined,
      ),
    )
    .orderBy(desc(work.startAt), work.id);
  const pauses = new Map<string, HistoryRow["breaks"]>();
  for (let i = 0; i < rows.length; i += 1000) {
    const list = await db
      .select({ id: workBreaks.workSessionId, startAt: workBreaks.startAt, endAt: workBreaks.endAt })
      .from(workBreaks)
      .where(
        inArray(
          workBreaks.workSessionId,
          rows.slice(i, i + 1000).map((r) => r.id),
        ),
      );
    for (const pause of list) {
      const items = pauses.get(pause.id) ?? [];
      items.push({ startAt: pause.startAt, endAt: pause.endAt });
      pauses.set(pause.id, items);
    }
  }
  const records: HistoryRow[] = rows.map(({ correction, ...item }) => ({
    ...item,
    ...(correction ? { correction } : {}),
    breaks: pauses.get(item.id) ?? [],
  }));
  return buildWorkHistory(records, scope.zone, scope.through, scope.focus);
}
