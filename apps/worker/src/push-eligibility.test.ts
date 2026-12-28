import { ensureNotificationDefaults } from "./notification-defaults.js";
import { createTransport } from "nodemailer";
import { createServer } from "node:net";
import { once } from "node:events";
import { reviewSender } from "./notification-email.js";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import type { Database } from "@workbench/db";
import { reviewTemplateVersions,reviewPresence,reviewPolicies,notificationEmails, userCredentials, notificationPreferences, notifications, organizations, orgMemberships, pushSubscriptions, users } from "@workbench/db/schema";
import { deliverNotificationEmails,deliverReviewDigest } from "./notification-email.js";
import { currentPushEligibility } from "./push-eligibility.js";

const clients: PGlite[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map((client) => client.close())); });
async function setup() {
  const client = new PGlite(); clients.push(client);
  const dir = resolve(import.meta.dirname, "../../../packages/db/drizzle");
  for (const file of (await readdir(dir)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort()) {
    for (const statement of (await readFile(resolve(dir, file), "utf8")).split("--> statement-breakpoint").filter((value) => value.trim())) await client.exec(statement);
  }
  const db = drizzle(client) as unknown as Database;
  const [org] = await db.insert(organizations).values({ name: "推送权限测试" }).returning();
  const people = await db.insert(users).values([{ displayName: "甲" }, { displayName: "乙" }]).returning();
  const members = await db.insert(orgMemberships).values(people.map((person) => ({ organizationId: org!.id, userId: person.id, status: "active" as const }))).returning();
  const [preference] = await db.insert(notificationPreferences).values({ membershipId: members[0]!.id, category: "export_ready", pushEnabled: true, quietHours: {} }).returning();
  const [notification] = await db.insert(notifications).values({ organizationId: org!.id, recipientMembershipId: members[0]!.id, category: "export_ready", title: "导出", body: "个人敏感提示", severity: "info", dedupeKey: "test" }).returning();
  const [subscription] = await db.insert(pushSubscriptions).values({ membershipId: members[0]!.id, endpointHash: "test", endpointCiphertext: "encrypted", p256dhCiphertext: "encrypted", authCiphertext: "encrypted" }).returning();
  return { db, members, preference: preference!, subscription: subscription!, check: (now?: Date) => currentPushEligibility(db, notification!.id, subscription!.id, now), notification: notification! };
}

it("rechecks subscription ownership and member status when dispatching an already queued message", async () => {
  const { db, check, members, subscription } = await setup();
  expect((await check()).decision).toBe("send");
  await db.update(pushSubscriptions).set({ membershipId: members[1]!.id }).where(eq(pushSubscriptions.id, subscription.id));
  expect((await check()).decision).toBe("cancel");
  await db.update(pushSubscriptions).set({ membershipId: members[0]!.id }).where(eq(pushSubscriptions.id, subscription.id));
  await db.update(orgMemberships).set({ status: "inactive" }).where(eq(orgMemberships.id, members[0]!.id));
  expect((await check()).decision).toBe("cancel");
});

it("defers muted and quiet-hour deliveries without consuming attempts and honors later opt-out", async () => {
  const { db, check, preference } = await setup();
  const now = new Date("2026-09-22T15:00:00Z");
  await db.update(notificationPreferences).set({ mutedUntil: new Date(now.getTime() + 60_000) }).where(eq(notificationPreferences.id, preference.id));
  expect((await check(now)).decision).toBe("defer");
  expect((await check(new Date(now.getTime() + 61_000))).decision).toBe("send");
  await db.update(notificationPreferences).set({ mutedUntil: null, quietHours: { start: "22:00", end: "08:00", timeZone: "Asia/Shanghai" } }).where(eq(notificationPreferences.id, preference.id));
  expect((await check(now)).decision).toBe("defer");
  expect((await check(new Date("2026-09-23T01:00:00Z"))).decision).toBe("send");
  await db.update(notificationPreferences).set({ pushEnabled: false }).where(eq(notificationPreferences.id, preference.id));
  expect((await check()).decision).toBe("cancel");
});

it.each(["readAt", "ignoredAt", "handledAt"] as const)("does not push notifications whose %s changed on another device", async (field) => {
  const { db, check, notification } = await setup();
  await db.update(notifications).set({ [field]: new Date() }).where(eq(notifications.id, notification.id));
  expect((await check()).decision).toBe("cancel");
});

it("only mails a newly opted-in verified identity once, even with competing workers", async () => {
  const { db, notification, members } = await setup();
  const now = new Date(notification.createdAt.getTime() + 2000);
  const [contact] = await db.insert(userCredentials).values({
    userId: members[0]!.userId, kind: "email", normalizedIdentifier: "user@example.test", passwordHash: "unused",
    verifiedAt: new Date(now.getTime() - 5000),
  }).returning();
  const sent: string[] = [];
  const cycle = () => deliverNotificationEmails(db, async (email, category) => { sent.push(email + "/" + category); }, () => now);
  await db.update(notificationPreferences).set({ emailEnabled: true, emailCredentialId: contact!.id, emailEnabledAt: now });
  await cycle();
  expect(sent).toEqual([]);
  await db.update(notifications).set({ createdAt: now });
  await db.update(notificationPreferences).set({ mutedUntil: new Date(now.getTime() + 1000) });
  await cycle();
  expect(sent).toEqual([]);
  await db.update(notificationPreferences).set({ mutedUntil: null });
  await db.update(userCredentials).set({ verifiedAt: null });
  await cycle();
  expect(sent).toEqual([]);
  await db.update(userCredentials).set({ verifiedAt: now });
  // A full earlier page of reminders in quiet hours must not block this one.
  await db.insert(notificationPreferences).values({
    membershipId: members[0]!.id, category: "export_failed", emailEnabled: true,
    emailCredentialId: contact!.id, emailEnabledAt: now,
    quietHours: { start: "22:00", end: "08:00", timeZone: "Asia/Shanghai" },
  });
  const night = new Date(now);
  night.setUTCHours(15, 0, 0, 0);
  night.setUTCDate(night.getUTCDate() + 1);
  await db.insert(notifications).values(Array.from({ length: 100 }, (_, index) => ({
    organizationId: notification.organizationId, recipientMembershipId: members[0]!.id,
    category: "export_failed", title: "test", body: "test", severity: "info" as const,
    createdAt: now, dedupeKey: "quiet-" + index,
  })));
  await db.update(notifications).set({ createdAt: night }).where(eq(notifications.id, notification.id));
  now.setTime(night.getTime());
  await Promise.all([cycle(), cycle()]);
  await cycle();
  expect(sent).toEqual(["user@example.test/export_ready"]);
  expect(await db.select().from(notificationEmails)).toMatchObject([{ attempts: 1, status: "completed" }]);
});

it("groups only eligible offline notices and enforces the two-batch ceiling across retries and devices",async()=>{
  const {db,members,notification}=await setup();
  const member=members[0]!,organizationId=member.organizationId;
  const created=new Date(+notification.createdAt+5000);
  const [contact]=await db.insert(userCredentials).values({userId:member.userId,kind:"email",normalizedIdentifier:"digest@example.test",passwordHash:"unused",
    verifiedAt:new Date(+created-3000)}).returning();
  await db.insert(notificationPreferences).values({membershipId:member.id,category:"approval_returned",emailEnabled:true,quietHours:{},
    emailCredentialId:contact!.id,emailEnabledAt:new Date(+created-2000)});
  const add=(id:number,read=false)=>db.insert(notifications).values({organizationId,recipientMembershipId:member.id,
    category:"approval_returned",severity:"warning",title:"工时",body:"这段内容必须留在站内",actionUrl:"/work?record="+id,
    dedupeKey:"review:"+id+":1:work_return",createdAt:created,readAt:read?created:null,digestAt:new Date(+created+900000)});
  await add(1);await add(2);await add(3,true);
  let now=new Date(+created+900001);
  const sent:string[]=[];
  const cycle=()=>deliverReviewDigest(db,"https://workspace.example.test",async(to,m)=>{sent.push(to+m.subject+m.text);},()=>now);
  await db.insert(reviewPolicies).values({organizationId,membershipId:members[1]!.id,generation:0,policy:{emails:false}});
  await cycle();expect(sent).toHaveLength(0);
  await db.insert(reviewPolicies).values({organizationId,membershipId:members[1]!.id,generation:1,policy:{emails:true},createdAt:new Date(+created-1000)});
  await db.insert(reviewPresence).values([-10000,45000].map(offset=>({organizationId,membershipId:member.id,device:crypto.randomUUID(),expires:new Date(+now+offset)})));
  await cycle();expect(sent).toHaveLength(0);
  now=new Date(+now+900000);await cycle();expect(sent).toHaveLength(0);
  now=new Date(+now+50000);await Promise.all([cycle(),cycle()]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("2 项工作进展");
  expect(sent[0]).not.toContain("必须留在站内");
  expect(sent[0]).not.toContain("record=3");
  await add(4);await cycle();await add(5);await cycle();expect(sent).toHaveLength(2);
  now=new Date(+now+86400001);await cycle();await cycle();
  expect(sent).toHaveLength(3);
  expect(sent[2]).toContain("record=5");
});

it("delivers an offline digest through the actual SMTP envelope once, with text and HTML alternatives",async()=>{
  const {db,members,notification}=await setup();
  const member=members[0]!,organizationId=member.organizationId;
  const created=new Date(+notification.createdAt+5000);
  const [contact]=await db.insert(userCredentials).values({userId:member.userId,kind:"email",normalizedIdentifier:"capture@example.test",passwordHash:"unused",
    verifiedAt:new Date(+created-3000)}).returning();
  await db.insert(notificationPreferences).values({membershipId:member.id,category:"approval_returned",emailEnabled:true,quietHours:{},
    emailCredentialId:contact!.id,emailEnabledAt:new Date(+created-2000)});
  await db.insert(reviewPolicies).values({organizationId,membershipId:members[1]!.id,generation:1,policy:{emails:true},createdAt:new Date(+created-1000)});
  await db.insert(reviewTemplateVersions).values([1,2].map(revision => ({
    organizationId, membershipId:members[1]!.id, revision, scenario:"missing_result", title:"自定义标题"+revision,
    body:"自定义操作"+revision, createdAt:new Date(+created+(revision===1?-1000:1000)),
  })));
  for(const type of ["missing_result","work_pass"]){
    await db.insert(notifications).values({organizationId,recipientMembershipId:member.id,category:"approval_returned",severity:"info",
      title:"不外发",body:"私密内容",actionUrl:type === "missing_result" ? "/work?record="+type+"&version=2" : null,dedupeKey:"review:"+type+":1:"+type,
      createdAt:created,digestAt:new Date(+created+900000)});
  }
  const messages:string[]=[], envelope:string[]=[];
  const server=createServer(socket=>{
    socket.setEncoding("utf8");
    let input="", collecting=false, mail="";
    socket.write("220 local.test ESMTP\r\n");
    socket.on("data",data=>{
      input+=data;
      while(input.includes("\r\n")){
        const end=input.indexOf("\r\n"), line=input.slice(0,end);
        input=input.slice(end+2);
        if(collecting && line!=="."){mail+=line+"\r\n";continue;}
        if(collecting){messages.push(mail);collecting=false;mail="";}
        if(line.startsWith("EHLO")){socket.write("250-local.test\r\n250 8BITMIME\r\n");continue;}
        if(line==="DATA"){collecting=true;socket.write("354 send body\r\n");continue;}
        if(line==="QUIT"){socket.end("221 bye\r\n");continue;}
        if(/^(MAIL FROM|RCPT TO)/.test(line))envelope.push(line);
        socket.write("250 OK\r\n");
      }
    });
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const addr=server.address();
  if(!addr || typeof addr==="string")throw Error("missing loopback port");
  const transport=createTransport({host:"127.0.0.1",port:addr.port,secure:false,ignoreTLS:true,disableFileAccess:true,disableUrlAccess:true});
  try{
    const send=reviewSender(transport,"hjjj40361@jianxiaoh.cn");
    const run=()=>deliverReviewDigest(db,"https://workspace.example.test",send,()=>new Date(+created+901000));
    await run();await run();
    expect(envelope).toEqual(["MAIL FROM:<hjjj40361@jianxiaoh.cn>","RCPT TO:<capture@example.test>"]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("multipart/alternative");
    expect(messages[0]).toContain("Content-Type: text/plain");
    expect(messages[0]).toContain("Content-Type: text/html");
    const parts = messages[0]!.split(/--_NmP-[^\r\n]+/).filter(v=>v.includes("Content-Transfer-Encoding:"));
    const decoded=parts.map(v=>{
      const raw=v.split("\r\n\r\n").slice(1).join("\r\n");
      return /Content-Transfer-Encoding: base64/i.test(v)?Buffer.from(raw,"base64").toString("utf8")
        :Buffer.from(raw.replace(/=\r\n/g,"").replace(/=([0-9a-f]{2})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16))),"binary").toString("utf8");
    });
    expect(decoded.length).toBe(2);
    for (const part of decoded) {
      expect(part).toContain("自定义标题1");
      expect(part).toContain("自定义操作1");
      expect(part).not.toContain("自定义操作2");
      expect(part).toContain("工时复审已通过");
      expect(part).not.toContain("私密内容");
    }
    expect(decoded[1]).toContain("record=missing_result&amp;version=2");
    expect(decoded[0]!.split(/\r?\n/)).toContain("https://workspace.example.test/");
    expect(await db.select().from(notificationEmails)).toMatchObject([{status:"completed",attempts:1},{status:"completed",attempts:1}]);
  }finally{transport.close();server.close();}
});

it("starts new categories with all channels enabled and no retroactive mail, defers push and chooses one review channel", async () => {
  const { db, members, subscription } = await setup();
  const member = members[0]!;
  const createdAt = new Date("2026-09-22T17:45:00Z");
  const insert = async (n: number, time: Date) => (await db.insert(notifications).values({
    organizationId: member.organizationId, recipientMembershipId: member.id, category: "approval_returned",
    severity: "warning", title: "审核退回", body: "只在站内显示", actionUrl: "/work?record=" + n,
    dedupeKey: "review:" + n + ":1:work_return", createdAt: time, digestAt: new Date(+time + 900000),
  }).returning())[0]!;
  const first = await insert(1, createdAt);
  const readPreference = async () => (await db.select().from(notificationPreferences)
    .where(eq(notificationPreferences.category, "approval_returned")))[0]!;
  expect(await readPreference()).toMatchObject({ inAppEnabled: true, pushEnabled: true, emailEnabled: true,
    emailCredentialId: null, emailEnabledAt: null, quietHours: { start: "02:00", end: "05:00", timeZone: "Asia/Shanghai" } });
  const check = async (id:string, iso:string, mail=true) =>
    (await currentPushEligibility(db, id, subscription.id, new Date("2026-09-22T"+iso+"Z"), mail)).decision;
  expect(await check(first.id, "17:59:59")).toBe("defer");
  expect(await check(first.id, "18:00:00")).toBe("defer");
  expect(await check(first.id, "20:59:59")).toBe("defer");
  expect(await check(first.id, "21:00:00")).toBe("send");
  await db.insert(userCredentials).values({ userId:member.userId, kind:"email", normalizedIdentifier:"verified@example.test",
    passwordHash:"none", verifiedAt:new Date(+createdAt + 1000) });
  const next = await insert(2, new Date(+createdAt + 2000));
  expect((await readPreference()).emailEnabledAt).toEqual(next.createdAt);
  expect(await check(first.id, "21:00:00")).toBe("send");
  expect(await check(next.id, "21:00:00")).toBe("cancel");
  expect(await check(next.id, "21:00:00", false)).toBe("send");
  await db.update(notificationPreferences).set({emailEnabled:false}).where(eq(notificationPreferences.category,"approval_returned"));
  expect(await check(next.id, "21:00:00")).toBe("send");
  await db.insert(reviewPresence).values({organizationId:member.organizationId,membershipId:member.id,device:crypto.randomUUID(),
    expires:new Date("2026-09-22T21:00:01Z")});
  expect(await check(next.id, "21:10:00")).toBe("defer");
  expect(await check(next.id, "21:16:00")).toBe("send");
});

it("merges a burst of ordinary reminders under concurrent workers, reserving a slot for actual review outcomes",async()=>{
  const {db,members,subscription,notification}=await setup();
  const member=members[0]!;
  const now = new Date("2026-12-22T04:00:00Z");
  const time = new Date(+now-1200000);
  const [contact]=await db.insert(userCredentials).values({userId:member.userId,kind:"email",normalizedIdentifier:"group@example.test",
    passwordHash:"unused",verifiedAt:new Date(+time-10000)}).returning();
  await db.update(notificationPreferences).set({emailEnabled:true,emailCredentialId:contact!.id,emailEnabledAt:time});
  await db.update(notifications).set({createdAt:time});
  const general=(k:number)=>({organizationId:member.organizationId,recipientMembershipId:member.id,createdAt:time,
    category:"export_ready",title:"仅站内可见",body:"不应传给邮件发送者",dedupeKey:"extra-"+k,severity:"info" as const});
  await db.insert(notifications).values(Array.from({length:121},(_,k)=>general(k)));
  const sent:number[]=[];
  const cycle=()=>deliverNotificationEmails(db,async(_,category,count)=>{expect(category).toBe("export_ready");sent.push(count);},()=>now);
  await db.insert(reviewPresence).values({organizationId:member.organizationId,membershipId:member.id,device:crypto.randomUUID(),expires:new Date(+now+60000)});
  await cycle();
  expect(sent).toEqual([]);
  now.setTime(+now+1200000);
  await Promise.all([cycle(),cycle()]);
  expect(sent).toEqual([122]);
  expect((await currentPushEligibility(db,notification.id,subscription.id,now,true)).decision).toBe("cancel");
  await db.insert(notifications).values(general(122));
  await cycle();
  expect(sent).toEqual([122]);
  const addReview = (id:string)=>db.insert(notifications).values({...general(0),category:"approval_returned",
    actionUrl:"/work?record="+id,dedupeKey:"review:"+id+":2:work_pass",digestAt:time});
  const messages:string[]=[];
  const review=()=>deliverReviewDigest(db,"https://workspace.example.test",async(_,m)=>{messages.push(m.subject);},()=>now);
  await addReview("first");
  await Promise.all([review(),review()]);
  expect(messages).toHaveLength(1);
  await addReview("second");
  await review();
  expect(messages).toHaveLength(1);
  now.setTime(+now+86400001);
  await review();
  expect(messages).toHaveLength(2);
});

it("fills missing channels once, binds new verified email, and preserves explicit opt-outs", async () => {
  const { db, members, preference } = await setup();
  const who = members[0]!;
  await db.update(notificationPreferences).set({ emailEnabled: false, pushEnabled: false })
    .where(eq(notificationPreferences.id, preference.id));
  const list = () => db.select().from(notificationPreferences).where(eq(notificationPreferences.membershipId, who.id));
  await ensureNotificationDefaults(db);
  const before = await list();
  expect(before).toHaveLength(17);
  const notice = before.find(p => p.category === "approval_returned")!;
  expect(notice).toMatchObject({ emailEnabled: true, pushEnabled: true, inAppEnabled: true,
    emailCredentialId: null, quietHours: { start: "02:00", end: "05:00" } });
  const [verified] = await db.insert(userCredentials).values({ userId: who.userId, normalizedIdentifier: "check@example.test",
    kind: "email", passwordHash: "test", verifiedAt: new Date(Date.now()-10000) }).returning();
  await ensureNotificationDefaults(db);
  const after = await list();
  expect(after.find(p => p.id === preference.id)).toMatchObject({ emailEnabled: false, pushEnabled: false, quietHours: {} });
  expect(after.find(p => p.id === notice.id)?.emailCredentialId).toBe(verified!.id);
  await ensureNotificationDefaults(db);
  expect((await list()).sort((a,b)=>a.id.localeCompare(b.id))).toEqual(after.sort((a,b)=>a.id.localeCompare(b.id)));
});
