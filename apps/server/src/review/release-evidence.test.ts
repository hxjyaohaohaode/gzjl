import { expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { Database } from "@workbench/db";
import { auditLogs } from "@workbench/db/schema";
import { checkResultField, InvalidAssessment, type Result } from "./assessment.js";
import { claimsRelease, projectReleases, releaseReading, verifiedReleases } from "./release-evidence.js";
import { reviewFocus } from "./review-focus.js";

const org = "00000000-0000-4000-8000-000000000011";
const other = "00000000-0000-4000-8000-000000000022";
const work = { organizationId:org, startAt:new Date("2026-08-20T12:00Z"),endAt:new Date("2026-08-20T16:00Z"),
  version:3, id:"order" };
const target = { project:org,repo:"team/project",repositoryId:71 };
const receipt = { observedAt:work.startAt.toISOString(),source:"verified-https-release",
  repositoryId:71,repo:"team/project",htmlDigest:"ef".repeat(32) };

it("filters operational observations in SQL before exposing a strictly limited, non-attributing reading", async () => {
  const pg = new PGlite();
  try {
    await pg.exec('create table audit_logs(id uuid primary key default gen_random_uuid(),organization_id uuid, actor_membership_id uuid,actor_type text,action text,entity_type text,entity_id uuid,"before" jsonb,"after" jsonb,reason text,request_id text,ip_hash text,user_agent text,created_at timestamptz default now())');
    const db = drizzle(pg) as unknown as Database;
    const event = { actorType:"system",action:"deployment.verified",entityType:"repository_release",
      entityId:org,organizationId:org,after:receipt };
    await db.insert(auditLogs).values([{...event,actorMembershipId:other},{...event,actorType:"user"},
      {...event,organizationId:other},{...event,entityId:other},{...event,action:"deployment.failed"},
      {...event,after:{...receipt,observedAt:work.endAt.toISOString()}}]);
    expect((await verifiedReleases(db,work,target)).observed).toEqual([]);
    await db.insert(auditLogs).values([event,event]);
    const trace = await verifiedReleases(db,work,target);
    expect(trace).toEqual({observed:[receipt.observedAt],partial:false});
    expect((await verifiedReleases(db,work,{...target,repo:"team/other"})).observed).toEqual([]);
    const proof = releaseReading(work,trace);
    expect(proof?.weak).toBe(true);
    expect(JSON.stringify(proof)).not.toContain(receipt.htmlDigest);
  } finally { await pg.close(); }
},20000);

it("excludes unrelated, off-window, forged and overlong release records", () => {
  expect(claimsRelease("本轮修复，并完成部署与推送。")).toBe(true);
  for (const t of ["没有部署","准备上线","仅本地联调","https://github.com/org/deployed","部署尚未完成"])
    expect(claimsRelease(t)).toBe(false);
  expect(projectReleases([{...receipt,repositoryId:7},{...receipt,repo:"x/y"},
    {...receipt,htmlDigest:"bad"},{...receipt,source:"chat"},{...receipt,operator:"person"},
    {...receipt,observedAt:work.endAt.toISOString()}],target,work).observed).toEqual([]);
  const rows = Array.from({length:25},(_,i)=>({...receipt,observedAt:new Date(+work.startAt+i*1000).toISOString()}));
  const trace = projectReleases(rows,target,work);
  expect(trace.partial).toBe(true);
  expect(trace.observed).toHaveLength(24);
  expect(releaseReading(work,{observed:[],partial:false})).toBeUndefined();
});

const reviews = ["primary","countercheck"].map(pass=>({ pass, gap:"duration", workload:"uncertain",
  checks:[{status:"supports"}] }));
const context = { timezone:"Asia/Shanghai",start:work.startAt.toISOString(),end:work.endAt.toISOString() };
const facts = { reviewFinishedAt:"2026-08-23T12:00Z",read:3,expected:3,context,seconds:14400,
  investigation:{ github:{ complete:true,pace:{ thin:true,substantiveCommits:2,files:8,
    points:["2026-08-20T15:15:00.000Z","2026-08-20T15:35:00.000Z"] } } } };

it("only shows exact times for matching duration doubts, never calls a commit gap a break", () => {
  const focus = reviewFocus(facts,reviews);
  expect(focus?.verified).toMatch(/4 小时.*2 次.*8 处.*20 分钟/);
  expect(focus?.action).toMatch(/20:00:00.*23:15:00/);
  expect(focus?.question).toContain("不能据此扣减");
  for (const update of [{repeated:true},{context:{...context,timezone:"invalid"}},{serviceIncident:true},
    {seconds:99999},{read:0},{timeline:{overlaps:[{}]}},{reviewFinishedAt:null}])
    expect(reviewFocus({...facts,...update},reviews)).toBeUndefined();
  expect(reviewFocus(facts,[reviews[0],reviews[0]])).toBeUndefined();
  expect(reviewFocus(facts,[reviews[0],{...reviews[1],gap:"dispute"}])).toBeUndefined();
});

it("separates shared notifications from evidence of an attributable change", () => {
  const votes = reviews.map(r=>({...r,gap:"evidence"}));
  const mail = {...facts,receipt:{count:2},repeated:false,investigation:{}};
  expect(reviewFocus(mail,votes)?.verified).toContain("2 条通知");
  expect(reviewFocus(mail,votes)?.verified).not.toContain("发布成功");
  const joined = {...mail,investigation:{releases:{observed:[receipt.observedAt],partial:false}}};
  expect(reviewFocus(joined,votes)?.verified).toContain("1 次项目发布成功");
  expect(reviewFocus(joined,votes)?.action).toContain("无需再证明");
  const workItems = {...joined,tasks:[{ref:"T1",text:"修复提醒"},{ref:"T2",text:"验证附件预览"}]};
  const matches = votes.map(v=>({...v,tasks:[{ref:"T1",status:"supports"},{ref:"T2",status:"unknown"}]}));
  expect(reviewFocus(workItems,matches)?.question).toContain("验证附件预览");
  expect(reviewFocus(workItems,matches)?.question).not.toContain("修复提醒");
});

it("rejects a false claim of a missing mandatory field before it becomes a decision", () => {
  const reading = {decision:"missing_result"} as Result;
  expect(()=>checkResultField(reading,false)).toThrow(InvalidAssessment);
  expect(checkResultField(reading,true)).toBe(reading);
});
