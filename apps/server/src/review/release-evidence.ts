import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "@workbench/db";
import { auditLogs } from "@workbench/db/schema";
import type { CompanyRepository } from "@workbench/shared";
import type { Reading } from "./evidence.js";
import { digest } from "./lifecycle.js";

type Window = { organizationId: string; startAt: Date; endAt: Date };
type Target = Pick<CompanyRepository, "project" | "repositoryId" | "repo">;
export type ReleaseTrace = { observed: string[]; partial: boolean };

// The deployment job records successful HTTPS verification under its own
// identity. No raw log text, file names or operator identities enter a prompt.
const receipt = z.strictObject({
  observedAt: z.iso.datetime(), repositoryId: z.int().positive(),
  repo: z.string().max(180), htmlDigest: z.string().regex(/^[a-f\d]{64}$/),
  source: z.literal("verified-https-release"),
});

export function claimsRelease(content: string) {
  return content.replace(/https?:\/\/\S+/gi, " ").split(/[，,。；;！\n]/u).some(part =>
    /部署|上线|发布到生产|已发布至|发布上线|\bdeployed\b/i.test(part) &&
    !/暂不|未|尚无|没|不(?:用|必|涉及|需|含)|仅本地|计划|待部署|待上线|准备|明天|下次|预计|\b(?:not|never)\b/i.test(part));
}

const limit = 24;
export function projectReleases(raw: unknown[], target: Target, work: Window): ReleaseTrace {
  const points = new Set<string>();
  for (const value of raw) {
    const row = receipt.safeParse(value);
    if (!row.success || row.data.repositoryId !== target.repositoryId ||
        row.data.repo !== target.repo.toLowerCase()) continue;
    const time = Date.parse(row.data.observedAt);
    if (time >= +work.startAt && time < +work.endAt) points.add(new Date(time).toISOString());
  }
  return { observed: [...points].sort().slice(0,limit), partial: raw.length > limit };
}

export async function verifiedReleases(db: Pick<Database,"select">, work: Window, target: Target) {
  const a = auditLogs;
  const rows = await db.select({ receipt: a.after }).from(a).where(and(
    eq(a.organizationId,work.organizationId), eq(a.entityId,target.project),
    eq(a.entityType,"repository_release"), eq(a.action,"deployment.verified"),
    eq(a.actorType,"system"), isNull(a.actorMembershipId),
    sql`${a.after}->>'repositoryId' = ${String(target.repositoryId)}`,
    sql`${a.after}->>'repo' = ${target.repo.toLowerCase()}`,
    sql`${a.after}->>'observedAt' >= ${work.startAt.toISOString()}`,
    sql`${a.after}->>'observedAt' < ${work.endAt.toISOString()}`,
  )).orderBy(sql`${a.after}->>'observedAt'`,a.id).limit(limit+1);
  return projectReleases(rows.map(v => v.receipt),target,work);
}

export function releaseReading(work: Window & { id: string; version: number }, trace?: ReleaseTrace): Reading | undefined {
  if (!trace?.observed.length) return;
  // A successful project release proves neither personal attribution nor time
  // worked. It must never independently clear the employee's work item.
  const parts = trace.observed.map(at => ({ at: "发布核验 · " + at,
    text: "项目发布成功标记与 HTTPS 验证摘要相符。时间为回执记录时间。未记录操作者和功能清单，不能单独确认个人贡献或投入。" }));
  return { id: "release-"+work.id, version: work.version, weak:true, source:"项目发布回执",
    fingerprint:digest([work.organizationId,work.id,work.version,parts]), parts };
}
