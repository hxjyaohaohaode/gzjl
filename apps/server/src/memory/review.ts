import { and, desc, eq, isNull, lte } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  projectActivityLog,
  projectNodeAssignees,
  projectNodes,
  projects,
  type workSessions,
} from "@workbench/db/schema";
import type { ReviewPolicy } from "@workbench/shared";
import { currentAssignments } from "./assignments.js";
import { readHistory } from "./repository.js";
import { reviewBackground } from "./context.js";
import { excerpt } from "./work-history.js";

export async function reviewMemory(
  db: Pick<Database, "select">,
  item: typeof workSessions.$inferSelect,
  zone: string,
  policy: ReviewPolicy,
) {
  // Names/notes from other employees are never needed to verify this claim.
  const [node] = item.primaryProjectNodeId
    ? await db
        .select({
          projectId: projects.id,
          name: projects.name,
          status: projects.status,
          node: projectNodes.title,
          nodeStatus: projectNodes.status,
          responsible: projectNodeAssignees.isResponsible,
          assignedAt: projectNodeAssignees.assignedAt,
        })
        .from(projectNodes)
        .innerJoin(projects, eq(projectNodes.projectId, projects.id))
        .leftJoin(
          projectNodeAssignees,
          and(
            eq(projectNodeAssignees.nodeId, projectNodes.id),
            eq(projectNodeAssignees.membershipId, item.membershipId),
          ),
        )
        .where(
          and(
            eq(projectNodes.id, item.primaryProjectNodeId),
            eq(projects.organizationId, item.organizationId),
            policy.projectId ? eq(projects.id, policy.projectId) : undefined,
            isNull(projects.deletedAt),
            isNull(projectNodes.deletedAt),
          ),
        )
    : [];
  const changes = node
    ? await db
        .select({ type: projectActivityLog.activityType, at: projectActivityLog.createdAt })
        .from(projectActivityLog)
        .where(
          and(
            eq(projectActivityLog.projectId, node.projectId),
            eq(projectActivityLog.entityId, item.primaryProjectNodeId!),
            lte(projectActivityLog.createdAt, item.endAt),
          ),
        )
        .orderBy(desc(projectActivityLog.createdAt), projectActivityLog.id)
        .limit(4)
    : [];
  const otherNodes = await currentAssignments(
    db,
    { organizationId: item.organizationId, membershipId: item.membershipId, grants: [] },
    "self",
    policy.projectId ? [policy.projectId] : undefined,
  );
  const assignedNow = otherNodes
    .filter((v) => v.nodeId !== item.primaryProjectNodeId)
    .sort((a, b) => Number(b.projectId === node?.projectId) - Number(a.projectId === node?.projectId))
    .slice(0, 4)
    .map((v) => ({
      project: v.project,
      node: v.node,
      responsible: v.responsible,
      status: v.status,
      assignedAt: v.assignedAt,
    }));
  const history = await readHistory(db, {
    kind: "review",
    member: item.membershipId,
    organizationId: item.organizationId,
    through: item.startAt,
    exclude: item.id,
    zone,
    ...(policy.projectId ? { projectId: policy.projectId } : {}),
    focus: {
      text: [node?.node, item.content, item.result].join(" "),
      nodeId: item.primaryProjectNodeId,
      projectId: node?.projectId ?? null,
    },
  });
  const background = reviewBackground(history, Math.min(3700, Math.floor(policy.contextTokens * 0.14)));
  const assignment = node
    ? {
        project: excerpt(node.name, 40),
        node: excerpt(node.node, 50),
        statusNow: node.status,
        nodeStatusNow: node.nodeStatus,
        assignedAt: node.assignedAt,
        responsibleNow: node.responsible,
        changes,
      }
    : undefined;
  // Store only a non-narrative explanation in the review case. The transient
  // model packet is the sole consumer of earlier redacted excerpts.
  const summary = background
    ? {
        records: background.records,
        locked: background.locked,
        from: background.from,
        to: background.to,
        changedNode: background.changedNode,
        possibleRework: background.possibleRework,
        corrections: background.previousCorrections,
        examples: background.examples.length,
      }
    : null;
  return {
    summary,
    packet: background || assignment || assignedNow.length ? { background, assignment, assignedNow } : null,
  };
}
