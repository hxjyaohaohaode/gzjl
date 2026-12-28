import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  orgMemberships,
  projectActivityLog,
  projectMembers,
  projectNodeAssignees,
  projectNodes,
  projects,
  users,
} from "@workbench/db/schema";
import { hasPermission } from "@workbench/shared";
import type { AnalyticsActor } from "../analytics/service.js";
import { excerpt } from "./work-history.js";

/** A current assignment is explicit. No responsibility is derived from a
 * keyword, the last time somebody touched the module, or a number of hours. */
export async function currentAssignments(
  db: Pick<Database, "select">,
  actor: AnalyticsActor,
  scope: "self" | "team",
  projectIds?: string[],
) {
  if (projectIds && !projectIds.length) return [];
  const full =
    scope === "team" &&
    hasPermission(actor.grants, "ai.team_analysis", { scopeKind: "organization" }) &&
    hasPermission(actor.grants, "work.view_full_scope", { scopeKind: "organization" }) &&
    hasPermission(actor.grants, "project.view_all", { scopeKind: "organization" });
  const rows = await db
    .select({
      projectId: projects.id,
      project: projects.name,
      projectStatus: projects.status,
      nodeId: projectNodes.id,
      node: projectNodes.title,
      status: projectNodes.status,
      version: projectNodes.version,
      member: orgMemberships.id,
      name: users.displayName,
      responsible: projectNodeAssignees.isResponsible,
      assignedAt: projectNodeAssignees.assignedAt,
      dueAt: projectNodes.dueAt,
      lastChange: sql<string | null>`(select ${projectActivityLog.activityType} from ${projectActivityLog}
      where ${projectActivityLog.projectId}=${projects.id} and ${projectActivityLog.entityId}=${projectNodes.id}
      order by ${projectActivityLog.createdAt} desc,${projectActivityLog.id} desc limit 1)`,
    })
    .from(projectNodeAssignees)
    .innerJoin(projectNodes, eq(projectNodes.id, projectNodeAssignees.nodeId))
    .innerJoin(projects, eq(projects.id, projectNodes.projectId))
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.id, projectNodeAssignees.membershipId),
        eq(orgMemberships.organizationId, actor.organizationId),
        eq(orgMemberships.status, "active"),
      ),
    )
    .innerJoin(users, eq(users.id, orgMemberships.userId))
    .innerJoin(
      projectMembers,
      and(
        eq(projectMembers.projectId, projects.id),
        eq(projectMembers.membershipId, orgMemberships.id),
        isNull(projectMembers.leftAt),
      ),
    )
    .where(
      and(
        eq(projects.organizationId, actor.organizationId),
        isNull(projects.deletedAt),
        isNull(projects.archivedAt),
        inArray(projects.status, ["active", "paused", "planned"]),
        isNull(projectNodes.deletedAt),
        ne(projectNodes.status, "cancelled"),
        ne(projectNodes.status, "completed"),
        projectIds ? inArray(projects.id, projectIds) : undefined,
        full ? undefined : eq(orgMemberships.id, actor.membershipId),
      ),
    )
    .orderBy(projectNodes.dueAt, desc(projectNodeAssignees.assignedAt), projectNodeAssignees.id);
  return rows.map((row) => ({ ...row, node: excerpt(row.node, 72), project: excerpt(row.project, 50) }));
}
