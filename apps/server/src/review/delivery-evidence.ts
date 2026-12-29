import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { attachments as a, attachmentLinks as l, notifications as n, notificationEmails as sent,
  workSessions as w } from "@workbench/db/schema";
import { createHash } from "node:crypto";
import type { ReviewCase, Store } from "./lifecycle.js";
import type { Reading } from "./evidence.js";

type Delivery = { id: string; start: Date; zone: string; batch: string | null; at: Date; notice: string; deadline: Date | null };
type File = { id: string; sha256: string | null; uploadedBy: string | null; mimeType: string | null };
export type SharedNotice = { fingerprint: string; fileId: string; image: string; count: number; at: string };
function dateMarker(row: Delivery, date: Date) {
  const value = new Intl.DateTimeFormat("zh-CN", { timeZone: row.zone, month:"numeric", day:"numeric",
    hour:"2-digit", minute:"2-digit", hourCycle:"h23" }).formatToParts(date);
  const part = (name: string) => value.find(p => p.type === name)?.value;
  return part("month") + "月" + part("day") + "日" + part("hour") + ":" + part("minute");
}
export function receiptMatches(image: Reading, deliveries: Delivery[]) {
  if (deliveries.length < 2 || image.source !== "附件正文或识别结果" ||
      !image.parts.every(p => p.at.startsWith("截图 · 第 ") && p.score !== undefined)) return false;
  if (!deliveries[0]?.batch || deliveries.some(d => d.batch !== deliveries[0]!.batch)) return false;
  const starts = deliveries.map(d => dateMarker(d,d.start));
  const deadlines = deliveries.flatMap(d => d.deadline ? [dateMarker(d,d.deadline)] : []);
  const text = image.parts.filter(p => (p.score ?? 0) >= 0.8).map(p => p.text)
    .join(" ").normalize("NFKC").replace(/\s+/gu, "")
    // Mobile mail OCR sometimes confuses the *delimiters* of a correction
    // deadline. Only normalize inside a complete labelled month/day/time.
    // Neither digits, confidence, sender nor the batch constraint can change.
    .replace(/补\p{Script=Han}{0,3}[至室](\d{1,2})[月胃](\d{1,2})[日目](\d{2}:\d{2})/gu,
      "补正至$1月$2日$3").replace(/0(\d)(?=月|日)/gu, "$1");
  const header = image.parts.some(p => (p.score ?? 0) >= 0.75 && /时序/.test(p.text));
  if (!header || !/补正|补充|退回|待修改|核对|补.{0,3}至\d+月/u.test(text)) return false;
  const unique = (slots:string[]) => new Set(slots).size === deliveries.length;
  if (unique(starts) && starts.every(s => text.includes(s))) return true;
  // The mobile mail client sometimes splits month/day and hour into
  // different OCR blocks. Require both a unique deadline AND the start clock
  // for every row. Matching a deadline alone is insufficient.
  const clocks = starts.map(v => v.slice(-5));
  return unique(clocks) && unique(deadlines) && clocks.every(t => text.includes(t)) &&
    deadlines.every(t => text.includes(t));
}

// No expense or cross-member exception. All other uses of the file must be
// linked to the same member's original returned notices in one completed
// batch. Recompute this set inside the final approval transaction.
export async function matchDelivery(db: Store, c: ReviewCase, files: File[], previous?: SharedNotice, readings?: Reading[]) {
  if (c.kind !== "work_session" || c.round < 2) return;
  const hashes = files.flatMap(f => f.sha256 ? [f.sha256] : []);
  if (!hashes.length) return;
  const matches = await db.select({ hash: a.sha256, id: l.entityId, owner: a.uploadedBy })
    .from(a).innerJoin(l, eq(a.id,l.attachmentId))
    .where(and(eq(a.organizationId, c.organizationId), inArray(a.sha256, hashes),
      isNull(a.deletedAt), ne(a.visibility,"private"), eq(l.entityType, c.kind), ne(l.entityId,c.entityId)))
    .limit(51);
  if (!matches.length || matches.length > 50 || matches.some(x => x.owner !== c.membershipId || x.hash !== matches[0]!.hash)) return;
  const file = files.find(f => f.sha256 === matches[0]!.hash && f.uploadedBy === c.membershipId && f.mimeType?.startsWith("image/"));
  if (!file) return;
  const ids = [...new Set([c.entityId, ...matches.map(m => m.id)])].sort();
  const rows = await db.select({ id:w.id, start:w.startAt, zone:w.timezone, notice:n.id,
    batch:n.digestBatch, at:sent.updatedAt, deadline:n.validUntil }).from(w)
    .innerJoin(n, and(eq(n.organizationId,w.organizationId), eq(n.recipientMembershipId,w.membershipId),
      sql`split_part(${n.dedupeKey}, ':', 1) = 'review' and split_part(${n.dedupeKey}, ':', 2) = ${w.id}::text and ${n.actionUrl} like ('/work?record=' || ${w.id}::text || '&version=%&amend=1')`))
    .innerJoin(sent,and(eq(sent.notificationId,n.id),eq(sent.status,"completed")))
    .where(and(inArray(w.id,ids),eq(w.membershipId,c.membershipId),eq(w.organizationId,c.organizationId),
      isNull(w.deletedAt),eq(n.category,"approval_returned"),isNotNull(n.digestBatch)))
    .orderBy(asc(w.id), asc(n.id)).limit(201);
  if (rows.length > 200) return;
  const image = readings?.find(r => r.id === file.id);
  if (!image && (!previous || previous.fileId !== file.id || !previous.image)) return;
  const batches = new Map<string, Delivery[]>();
  for (const row of rows) if (row.batch) {
    const group = batches.get(row.batch) ?? [];
    group.push(row);
    batches.set(row.batch, group);
  }
  for (const group of batches.values()) {
    if (group.length !== ids.length || group.some((v,i) => v.id !== ids[i]) || (image && !receiptMatches(image, group))) continue;
    const proof = image?.fingerprint ?? previous!.image;
    const fingerprint = createHash("sha256").update(JSON.stringify([c.organizationId, c.membershipId,
      c.entityId,c.version,file.id,file.sha256,proof,group])).digest("hex");
    if (!image && previous?.fingerprint !== fingerprint) continue;
    return { fingerprint, fileId:file.id, image:proof, count:ids.length, at:group[0]!.at.toISOString() };
  }
}

export function deliveryReading(c: ReviewCase, receipt: SharedNotice): Reading {
  return {
    id:"delivery-" + c.entityId, version:c.version, source:"平台合并通知回执", weak:true, fingerprint:receipt.fingerprint,
    parts:[{ at:"通知记录 · 发送完成", text:"截图中的时间信息与同一封合并邮件匹配，平台记录 " +
      receipt.at + " 完成发送，包含本单在内共 " + receipt.count +
      " 条。此图可共用。仅佐证该批发送，不能单独证明申报时段内已开发、部署、收件或完成全部测试。" }],
  };
}
