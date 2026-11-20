import { eq, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { orgMemberships, workSessionProjectLinks, workSessions } from "@workbench/db/schema";
import type { PermissionGrant } from "@workbench/shared";

/** Apply authorization before ORDER BY/LIMIT so unrelated busy teams cannot
 * hide an authorized reviewer's own waiting work. The caller still filters
 * the authenticated organization and excludes self review. */
export function workReviewScope(grants: readonly PermissionGrant[]) {
  return scopedWorkAccess(grants.filter((grant) => grant.permission === "work.review"));
}

function scopedWorkAccess(grants: readonly PermissionGrant[]) {
  if (grants.some((grant) => grant.scopeKind === "organization")) return undefined;
  const units = grants.filter((grant) => grant.scopeKind === "org_unit" && grant.scopeId).map((grant) => grant.scopeId!);
  const projects = grants.filter((grant) => grant.scopeKind === "project" && grant.scopeId).map((grant) => grant.scopeId!);
  return or(
    units.length ? inArray(orgMemberships.orgUnitId, units) : undefined,
    projects.length ? sql`exists (select 1 from ${workSessionProjectLinks}
      where ${workSessionProjectLinks.workSessionId} = ${workSessions.id}
      and ${inArray(workSessionProjectLinks.projectId, projects)})` : undefined,
  ) ?? sql`false`;
}

export function fullWorkScope(grants: readonly PermissionGrant[]) {
  const scoped = grants.filter((grant) => grant.permission === "work.view_full_scope" && (
    grant.scopeKind === "organization" ||
    ((grant.scopeKind === "org_unit" || grant.scopeKind === "project") && grant.scopeId)
  ));
  return scoped.length ? scopedWorkAccess(scoped) ?? sql`true` : null;
}

/** Counts permission does not grant access to another member's narrative. */
export function workContentScope(membershipId: string, grants: readonly PermissionGrant[]) {
  return or(eq(workSessions.membershipId, membershipId), fullWorkScope(grants) ?? undefined)!;
}
export function visibleWorkText(field: SQLWrapper, membershipId: string, grants: readonly PermissionGrant[]) {
  return sql<string>`case when ${workContentScope(membershipId, grants)} then ${field} else '[按字段权限隐藏]' end`;
}
