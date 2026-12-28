import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq, sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import type { Database } from "@workbench/db";
import { attachments, organizations, orgMemberships, users, workSessions } from "@workbench/db/schema";
import type { AuthContext } from "../auth/service.js";
import type { ServerConfig } from "../config.js";
import { EvidenceService, EvidenceValidationError } from "./service.js";

const clients: PGlite[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map((client) => client.close())); });
async function setup() {
  const client = new PGlite(); clients.push(client);
  const dir = resolve(import.meta.dirname, "../../../../packages/db/drizzle");
  for (const file of (await readdir(dir)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort()) {
    for (const statement of (await readFile(resolve(dir, file), "utf8")).split("--> statement-breakpoint").filter((value) => value.trim())) await client.exec(statement);
  }
  const db = drizzle(client) as unknown as Database;
  const [org] = await db.insert(organizations).values({ name: "附件竞态测试" }).returning();
  const [user] = await db.insert(users).values({ displayName: "提交人" }).returning();
  const [member] = await db.insert(orgMemberships).values({ organizationId: org!.id, userId: user!.id, status: "active" }).returning();
  const actor: AuthContext = { organizationId: org!.id, membershipId: member!.id, userId: user!.id, displayName: user!.displayName, timezone: "Asia/Shanghai", isOwner: false, grants: [] };
  const [session] = await db.insert(workSessions).values({ organizationId: org!.id, membershipId: member!.id, startAt: new Date("2026-09-22T01:00:00Z"), endAt: new Date("2026-09-22T02:00:00Z"), timezone: "Asia/Shanghai", grossSeconds: 3_600, breakSeconds: 0, netSeconds: 3_600, billableSeconds: 3_600, source: "manual", content: "附件测试" }).returning();
  const service = new EvidenceService(db, { ATTACHMENT_MAX_BYTES: 10485760 } as ServerConfig);
  const verify = vi.fn(async () => undefined);
  Object.assign(service, { store: { createUploadUrl: async () => ({ uploadUrl: "https://storage.example.test/fixture", requiredHeaders: {} }), verify } });
  const intent = await service.initiateFile(actor, session!.id, { originalName: "旧文件.png", mimeType: "image/png", sizeBytes: 68, sha256: "a".repeat(64), visibility: "management_only" });
  return { db, actor, service, verify, id: intent.attachment.id, readAttachment: async () => (await db.select().from(attachments).where(eq(attachments.id, intent.attachment.id)))[0]! };
}

it.each(["verified", "corrupt"])("does not apply an old %s verification to a replacement version", async (outcome) => {
  const { actor, service, verify, id, readAttachment } = await setup();
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  verify.mockImplementationOnce(async () => { start(); await blocked; if (outcome === "corrupt") throw new EvidenceValidationError("旧文件校验失败"); });
  const oldCompletion = service.completeFile(actor, id).then(() => null, (error: unknown) => error);
  await started;
  const replacement = await service.initiateReplacement(actor, id, { originalName: "新文件.png", mimeType: "image/png", sizeBytes: 69, sha256: "b".repeat(64), reason: "原图有误，重新上传" });
  finish();
  expect(await oldCompletion).toBeInstanceOf(EvidenceValidationError);
  expect(await readAttachment()).toMatchObject({ version: 2, status: "pending_upload", objectKey: replacement.attachment.objectKey, sha256: "b".repeat(64) });
  await expect(service.completeFile(actor, id)).resolves.toMatchObject({ attachment: { status: "available", version: 2 } });
});

it("commits verified status, audit and refresh event atomically so a failed completion can be retried", async () => {
  const { db, actor, service, id, readAttachment } = await setup();
  await db.execute(sql`create function reject_evidence_audit() returns trigger language plpgsql as $$ begin if new.action = 'evidence.upload_completed' then raise exception 'audit unavailable'; end if; return new; end $$`);
  await db.execute(sql`create trigger reject_evidence_audit before insert on audit_logs for each row execute function reject_evidence_audit()`);
  await expect(service.completeFile(actor, id)).rejects.toThrow();
  expect((await readAttachment()).status).toBe("pending_upload");
  await db.execute(sql`drop trigger reject_evidence_audit on audit_logs`);
  await expect(service.completeFile(actor, id)).resolves.toMatchObject({ attachment: { status: "available" } });
});

it("checks the same scoped work and receipt permissions before listing, counting, reading and downloading",async()=>{
  const {db,actor,service,id}=await setup();
  const {attachmentLinks,reimbursementRequests}=await import("@workbench/db/schema");
  const {libraryQuery}=await import("./library.js");
  const [user]=await db.insert(users).values({displayName:"另一名成员"}).returning();
  const [someone]=await db.insert(orgMemberships).values({userId:user!.id,organizationId:actor.organizationId,status:"active"}).returning();
  const reader:AuthContext={...actor,membershipId:someone!.id,userId:user!.id,displayName:user!.displayName};
  const review:AuthContext={...reader, grants:[{permission:"work.review",scopeKind:"organization",scopeId:null}]};
  const finance:AuthContext={...reader,grants:[{permission:"payroll.settle",scopeKind:"organization",scopeId:null}]};
  const management:AuthContext={...reader,grants:[{permission:"evidence.view_management",scopeKind:"organization",scopeId:null}]};
  const library=(as:AuthContext, scope="team",extra:Record<string,unknown>={})=>service.library(as,libraryQuery.parse({scope,...extra}));
  const [work]=await db.select().from(workSessions);
  const [claim]=await db.insert(reimbursementRequests).values({organizationId:actor.organizationId,
    membershipId:actor.membershipId,title:"测试报销",description:"不在清单返回",amount:"71.60",expenseDate:"2026-09-04"}).returning();
  const add=async(entityId:string,visibility:"private"|"management_only"|"project_visible",originalName:string)=>{
    const [file]=await db.insert(attachments).values({organizationId:actor.organizationId,uploadedBy:actor.membershipId,visibility,
      kind:"file",originalName,objectKey:"NEVER_LEAK/"+originalName,status:"available",sizeBytes:50,mimeType:"application/octet-stream",
      uploadedAt:new Date("2026-09-04T16:09:02.500Z")}).returning();
    await db.insert(attachmentLinks).values({attachmentId:file!.id,entityType:entityId===work!.id?"work_session":"reimbursement",entityId,createdBy:actor.membershipId});
    return file!;
  };
  const secret=await add(work!.id,"private","个人备忘.pdf");
  const report=await add(work!.id,"management_only","原型_2.docx");
  await add(work!.id,"project_visible","共享评审.PDF");
  const invoice=await add(claim!.id,"management_only","票据.png");
  await add(claim!.id,"private","私人票据.jpg");
  const self=await library(actor,"self",{limit:2,from:"2026-09-05",to:"2026-09-05"});
  expect(self.total).toBe(5);
  expect(self.items.every(v=>v.uploadedBy===actor.membershipId&&v.displayName===actor.displayName)).toBe(true);
  expect(JSON.stringify(self)).not.toMatch(/NEVER_LEAK|不在清单返回/);
  const second=await library(actor,"self",{limit:3,cursor:self.next});
  expect(new Set([...self.items,...second.items].map(v=>v.id)).size).toBe(5);
  expect((await library(actor,"self",{type:"word"})).items.map(v=>v.id)).toEqual([report.id]);
  expect((await library(actor,"self",{to:"2026-09-04"})).total).toBe(0);
  expect((await library(actor,"self",{q:"%"})).total).toBe(0);
  expect((await library(actor,"self",{q:"_"})).total).toBe(1);
  expect((await library(actor,"self")).items.some(v=>v.id===id)).toBe(false);
  expect((await library(actor)).total).toBe(2);
  expect((await library(reader)).people).toEqual([]);
  expect((await library(review)).total).toBe(0);
  expect((await library(management)).items.map(v=>v.id)).toEqual([report.id]);
  expect((await library(finance)).total).toBe(0);
  await db.update(reimbursementRequests).set({status:"pending"});
  await db.update(workSessions).set({approvalStatus:"pending_review",submissionStatus:"submitted"});
  expect((await library(review)).total).toBe(2);
  expect((await library(finance)).items.map(v=>v.id)).toEqual([invoice.id]);
  expect((await library(finance,"self")).total).toBe(0);
  expect((await library(management,"team",{q:"票据"})).people).toEqual([]);
  expect((await library({...reader,grants:[{permission:"work.view_project_public",scopeKind:"organization",scopeId:null}]})).total).toBe(1);
  expect((await library({...review,organizationId:crypto.randomUUID()})).people).toEqual([]);
  expect((await service.listForSession(review,work!.id)).filter(f=>f.status==="available").map(f=>f.id).sort()).toEqual((await library(review)).items.map(f=>f.id).sort());
  expect(await service.libraryItem(finance,invoice.id,1)).toMatchObject({id:invoice.id});
  await expect(service.libraryItem(reader,invoice.id,1)).rejects.toThrow();
  await expect(service.libraryItem(review,secret.id,1)).rejects.toThrow();
  await expect(service.access(review,secret.id,"download")).rejects.toThrow();
  await db.update(attachments).set({version:2}).where(eq(attachments.id,report.id));
  await expect(service.libraryItem(review,report.id,1)).rejects.toThrow("更新");
  await db.update(workSessions).set({deletedAt:new Date()});
  expect((await library(review)).total).toBe(0);
  await expect(service.libraryItem(review,report.id,2)).rejects.toThrow();
});
