import { and, desc, eq, ilike, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { hasPermission, zonedCalendarTime } from "@workbench/shared";
import type { Database } from "@workbench/db";
import {
  attachmentLinks as link,
  attachments as file,
  orgMemberships,
  reimbursementRequests as bill,
  users,
  workSessionProjectLinks as projects,
  workSessions as work,
} from "@workbench/db/schema";
import type { AuthContext } from "../auth/service.js";
import { workReviewScope } from "../work/review-scope.js";

const uploader = alias(orgMemberships, "library_uploader");
export const libraryQuery = z
  .object({
    scope: z.enum(["self", "team"]).default("self"),
    owner: z.uuid().optional(),
    q: z.string().trim().max(120).default(""),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    origin: z.enum(["work_session", "reimbursement"]).optional(),
    type: z.enum(["pdf", "word", "sheet", "slide", "image", "other", "url", "text"]).optional(),
    cursor: z.string().max(110).optional(),
    limit: z.coerce.number().int().min(1).max(60).default(24),
  })
  .strict()
  .refine((input) => !input.from || !input.to || input.from <= input.to, {
    message: "结束日期不能早于开始日期。",
  });
export type LibraryQuery = z.infer<typeof libraryQuery>;
const after = z.object({ time: z.iso.datetime({ offset: true }), id: z.uuid() });

// Identical predicate on library, original record, preview, version history
// and download. Apply it before searching, counting or revealing filenames.
export function visibleEvidence(actor: AuthContext): SQL {
  const org = actor.organizationId;
  const manage = hasPermission(actor.grants, "evidence.view_management", { scopeKind: "organization" });
  const finance = hasPermission(actor.grants, "payroll.settle", { scopeKind: "organization" });
  const publicWork = hasPermission(actor.grants, "work.view_project_public", { scopeKind: "organization" });
  const ids = actor.grants
    .filter((g) => g.permission === "work.view_project_public" && g.scopeKind === "project" && g.scopeId)
    .map((g) => g.scopeId!);
  const readableProject = publicWork
    ? sql`true`
    : ids.length
      ? sql`exists(select 1 from ${projects}
      where ${projects.workSessionId}=${work.id} and ${inArray(projects.projectId, ids)})`
      : sql`false`;
  const workRule = or(
    eq(work.membershipId, actor.membershipId),
    and(
      ne(file.visibility, "private"),
      inArray(work.approvalStatus, ["pending_review", "approved", "returned", "locked"]),
      workReviewScope(actor.grants),
    ),
    manage ? eq(file.visibility, "management_only") : undefined,
    and(eq(file.visibility, "project_visible"), readableProject),
  );
  const expenseRule = or(
    eq(bill.membershipId, actor.membershipId),
    finance ? and(ne(file.visibility, "private"), ne(bill.status, "draft")) : undefined,
  );
  return and(
    eq(file.organizationId, org),
    isNull(file.deletedAt),
    or(
      and(
        eq(link.entityType, "work_session"),
        sql`exists(select 1 from ${work}
      join ${orgMemberships} on ${orgMemberships.id}=${work.membershipId} and ${orgMemberships.organizationId}=${org}
      where ${work.id}=${link.entityId} and ${work.organizationId}=${org}
        and ${work.recordKind}='fact' and ${work.deletedAt} is null and ${workRule})`,
      ),
      and(
        eq(link.entityType, "reimbursement"),
        sql`exists(select 1 from ${bill}
      where ${bill.id}=${link.entityId} and ${bill.organizationId}=${org} and ${expenseRule})`,
      ),
    ),
  )!;
}

function midnight(value: string, zone: string, offset = 0) {
  const d = new Date(value + "T00:00:00Z");
  return zonedCalendarTime(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate() + offset, 0, 0, zone);
}
const category = sql<string>`case
  when ${file.kind}='url' then 'url'
  when ${file.kind}='text' then 'text'
  when ${file.mimeType}='application/pdf' or ${file.originalName} ~* '[.]pdf$' then 'pdf'
  when ${file.mimeType} like 'image/%' or ${file.originalName} ~* '[.](png|jpe?g|gif|webp|heic|avif|bmp)$' then 'image'
  when ${file.originalName} ~* '[.](docx?|dotx|rtf|odt|wps)$' or ${file.mimeType} ~* 'wordprocessingml|msword' then 'word'
  when ${file.originalName} ~* '[.](xlsx?|ods|csv|et)$' or ${file.mimeType} ~* 'spreadsheet|ms-excel' then 'sheet'
  when ${file.originalName} ~* '[.](pptx?|odp|dps)$' or ${file.mimeType} ~* 'presentation|powerpoint' then 'slide'
  else 'other' end`;

export async function libraryPage(db: Pick<Database, "select">, actor: AuthContext, input: LibraryQuery) {
  const { scope, owner, q, origin, from, to, type, limit } = input;
  const cursor = input.cursor
    ? after.parse({ time: input.cursor.split("|")[0], id: input.cursor.split("|")[1] })
    : null;
  const search = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const where = and(
    visibleEvidence(actor),
    eq(file.status, "available"),
    scope === "self"
      ? eq(file.uploadedBy, actor.membershipId)
      : and(
          ne(file.visibility, "private"),
          sql`(${link.entityType}<>'reimbursement' or exists(
        select 1 from ${bill} where ${bill.id}=${link.entityId} and ${bill.status}<>'draft'))`,
        ),
    origin ? eq(link.entityType, origin) : undefined,
    type ? sql`${category}=${type}` : undefined,
    from ? sql`${file.uploadedAt} >= ${midnight(from, actor.timezone).toISOString()}::timestamptz` : undefined,
    to ? sql`${file.uploadedAt} < ${midnight(to, actor.timezone, 1).toISOString()}::timestamptz` : undefined,
    search
      ? or(
          ilike(file.originalName, search),
          ilike(users.displayName, search),
          ilike(file.note, search),
          ilike(file.textContent, search),
          ilike(file.externalUrl, search),
        )
      : undefined,
  );
  const join = and(eq(uploader.id, file.uploadedBy), eq(uploader.organizationId, actor.organizationId));
  // Keep the full precision timestamp in the cursor. Postgres stores
  // microseconds; JS Date alone would lose items uploaded in the same ms.
  const rows = await db
    .select({
      id: file.id,
      version: file.version,
      kind: file.kind,
      originalName: file.originalName,
      label: sql<string>`case when ${file.kind}='text' then left(${file.textContent},80)
      when ${file.kind}='url' then split_part(${file.externalUrl},'/',3) else ${file.originalName} end`,
      type: category,
      visibility: file.visibility,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      uploadedBy: file.uploadedBy,
      displayName: users.displayName,
      uploadedAt: file.uploadedAt,
      precise: sql<string>`to_char(${file.uploadedAt} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      origin: link.entityType,
      entityId: link.entityId,
      receiptPending: sql<boolean>`case when ${link.entityType}='reimbursement' then exists(
      select 1 from ${bill} where ${bill.id}=${link.entityId} and ${bill.organizationId}=${actor.organizationId} and ${bill.status}='pending'
    ) else false end`,
    })
    .from(file)
    .innerJoin(link, eq(link.attachmentId, file.id))
    .innerJoin(uploader, join)
    .innerJoin(users, eq(users.id, uploader.userId))
    .where(
      and(
        where,
        owner ? eq(file.uploadedBy, owner) : undefined,
        cursor
          ? sql`(${file.uploadedAt},${file.id}) < (${cursor.time}::timestamptz,${cursor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(file.uploadedAt), desc(file.id))
    .limit(limit + 1);
  const people = cursor
    ? []
    : await db
        .select({ id: file.uploadedBy, name: users.displayName, count: sql<number>`count(*)::int` })
        .from(file)
        .innerJoin(link, eq(link.attachmentId, file.id))
        .innerJoin(uploader, join)
        .innerJoin(users, eq(users.id, uploader.userId))
        .where(where)
        .groupBy(file.uploadedBy, users.displayName)
        .orderBy(users.displayName, file.uploadedBy);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map(({ precise, ...row }) => ({ ...row, uploadedAt: precise })),
    people,
    total: cursor ? null : people.filter((v) => !owner || v.id === owner).reduce((n, v) => n + v.count, 0),
    next: rows.length > limit && last ? last.precise + "|" + last.id : null,
  };
}
