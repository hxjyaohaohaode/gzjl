import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { encryptSecret, type Database } from "@workbench/db";
import { aiJobs, aiReports, aiReportSources, organizationAiSettings, organizations, orgMemberships, users } from "@workbench/db/schema";
import { createAiJobProcessor, recoverStaleAiJobs } from "./ai-jobs.js";

const clients: PGlite[] = [];
const config = { AI_ENABLED: false, AI_CONFIG_ENCRYPTION_KEY: "worker-encryption-test-key-at-least-32-characters", AI_REQUEST_TIMEOUT_MS: 5000, AI_MAX_RETRIES: 1 };
afterEach(async () => { await Promise.all(clients.splice(0).map((client) => client.close())); });

async function setup() {
  const client = new PGlite();
  clients.push(client);
  const dir = resolve(import.meta.dirname, "../../../packages/db/drizzle");
  for (const file of (await readdir(dir)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort()) {
    for (const statement of (await readFile(resolve(dir, file), "utf8")).split("--> statement-breakpoint").filter((value) => value.trim())) await client.exec(statement);
  }
  const db = drizzle(client) as unknown as Database;
  const [org] = await db.insert(organizations).values({ name: "AI Worker 测试" }).returning();
  const [user] = await db.insert(users).values({ displayName: "测试成员" }).returning();
  const [member] = await db.insert(orgMemberships).values({ organizationId: org!.id, userId: user!.id, status: "active" }).returning();
  await db.insert(organizationAiSettings).values({ organizationId: org!.id, enabled: true, baseUrl: "https://new-provider.example/v1", model: "vendor/new-model", apiKeyCiphertext: encryptSecret("current-provider-key", config.AI_CONFIG_ENCRYPTION_KEY), maxOutputTokens: 8000, generationOptions: { maxAttempts: 2, tokenLimitParameter: "max_completion_tokens", extraBody: { reasoning_effort: "high", enable_thinking: false } } });
  const [job] = await db.insert(aiJobs).values({ organizationId: org!.id, requestedBy: member!.id, scope: {}, taskType: "work_qa", provider: "openai_compatible", model: "old-provider-model", promptTemplateVersion: "test", inputHash: crypto.randomUUID(), sourceSummary: { sources: [] }, maxAttempts: 1, maxOutputTokens: 1200 }).returning();
  return { db, job: job!, readJob: async () => (await db.select().from(aiJobs).where(eq(aiJobs.id, job!.id)))[0]! };
}
function completion() {
  return new Response(JSON.stringify({ id: "current-request", choices: [{ message: { content: JSON.stringify({ title: "实际任务测试", summary: "已完成验证。", highlights: [], risks: [], suggestions: [] }) } }], usage: { prompt_tokens: 20, completion_tokens: 30 } }));
}

it("forwards a chat choice to the active provider without changing the organization default", async () => {
  const { db, job, readJob } = await setup();
  await db.update(organizationAiSettings).set({ model: "gpt-5.2", generationOptions: { protocol: "responses", extraBody: { reasoning: { effort: "low" } } } });
  await db.update(aiJobs).set({ taskType: "assistant_chat", scope: { effort: "high" } });
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.input[1].content).not.toContain("effort");
    return new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ title: "对话", summary: "测试回复" }) }] }], usage: { input_tokens: 62, output_tokens: 15 } }));
  });
  await createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  expect(await readJob()).toMatchObject({ status: "completed", inputTokens: 62, outputTokens: 15 });
  expect((await db.select().from(organizationAiSettings))[0]?.generationOptions).toMatchObject({ extraBody: { reasoning: { effort: "low" } } });
});

it("preserves a completed paid report if notification preferences fail", async () => {
  const { db, job, readJob } = await setup();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetcher = vi.fn(async () => completion()) as typeof fetch;
  try {
    const process = createAiJobProcessor(db, config, async () => { throw new Error("private-database-error"); }, fetcher);
    await process(job.id);
    await process(job.id);
    expect(await readJob()).toMatchObject({ status: "completed", attempt: 1 });
    expect(await db.select().from(aiReports)).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("AI job notification unavailable; job result preserved.");
  } finally { warn.mockRestore(); }
});

it("uses the entire current provider after a switch and claims a job only once", async () => {
  const { db, job, readJob } = await setup();
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "vendor/new-model", max_completion_tokens: 8000, reasoning_effort: "high", enable_thinking: false });
    expect(JSON.parse(String(init?.body))).not.toHaveProperty("temperature");
    expect(init?.headers).toMatchObject({ authorization: "Bearer current-provider-key" });
    return completion();
  }) as typeof fetch;
  const process = createAiJobProcessor(db, config, async () => false, fetcher);
  await Promise.all([process(job.id), process(job.id)]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith("https://new-provider.example/v1/chat/completions", expect.anything());
  expect(await readJob()).toMatchObject({ status: "completed", model: "vendor/new-model", maxAttempts: 2, maxOutputTokens: 8000, providerRequestId: "current-request", attempt: 1 });
  expect(await db.select().from(aiReports)).toHaveLength(1);
});

it("honors saved retry limits for transient errors and terminates authentication errors immediately", async () => {
  const { db, job, readJob } = await setup();
  const temporaryFetch = vi.fn(async () => new Response("upstream-secret", { status: 429 })) as typeof fetch;
  const process = createAiJobProcessor(db, config, async () => false, temporaryFetch);
  await expect(process(job.id)).rejects.toThrow("HTTP 429");
  expect(await readJob()).toMatchObject({ status: "queued", attempt: 1 });
  await process(job.id);
  expect(await readJob()).toMatchObject({ status: "failed", attempt: 2 });
  await process(job.id);
  expect(temporaryFetch).toHaveBeenCalledTimes(2);
  await db.update(aiJobs).set({ status: "queued", attempt: 0 }).where(eq(aiJobs.id, job.id));
  const deniedFetch = vi.fn(async () => new Response("secret-url-token", { status: 401 })) as typeof fetch;
  await createAiJobProcessor(db, config, async () => false, deniedFetch)(job.id);
  expect(await readJob()).toMatchObject({ status: "failed", attempt: 1, errorSummary: expect.stringContaining("API Key") });
  expect(JSON.stringify(await readJob())).not.toContain("secret-url-token");
  expect(await db.select().from(aiReports)).toHaveLength(0);
});

it("does not resurrect a cancelled task when an in-flight provider finishes", async () => {
  const { db, job, readJob } = await setup();
  let started!: () => void;
  let finish!: () => void;
  const sent = new Promise<void>((resolve) => { started = resolve; });
  const release = new Promise<void>((resolve) => { finish = resolve; });
  const fetcher = vi.fn(async () => { started(); await release; return completion(); }) as typeof fetch;
  const processing = createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  await sent;
  await db.update(aiJobs).set({ status: "cancelled" }).where(eq(aiJobs.id, job.id));
  finish();
  await processing;
  expect(await readJob()).toMatchObject({ status: "cancelled" });
  expect(await db.select().from(aiReports)).toHaveLength(0);
});

it("recovers interrupted jobs and rejects results from an obsolete attempt", async () => {
  const { db, job, readJob } = await setup();
  let started!: () => void;
  let finish!: () => void;
  const sent = new Promise<void>((resolve) => { started = resolve; });
  const release = new Promise<void>((resolve) => { finish = resolve; });
  const fetcher = vi.fn(async () => { started(); await release; return completion(); }) as typeof fetch;
  const oldAttempt = createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  await sent;
  await recoverStaleAiJobs(db);
  expect((await readJob()).status).toBe("running");
  await db.update(aiJobs).set({ startedAt: new Date(Date.now() - 7 * 60000) }).where(eq(aiJobs.id, job.id));
  await recoverStaleAiJobs(db);
  expect((await readJob()).status).toBe("queued");
  // Simulate the next queue consumer having already claimed the recovered job.
  await db.update(aiJobs).set({ status: "running", attempt: 2, startedAt: new Date() }).where(eq(aiJobs.id, job.id));
  finish();
  await oldAttempt;
  expect(await readJob()).toMatchObject({ status: "running", attempt: 2 });
  expect(await db.select().from(aiReports)).toHaveLength(0);
  await db.update(aiJobs).set({ startedAt: new Date(Date.now() - 7 * 60000) }).where(eq(aiJobs.id, job.id));
  await recoverStaleAiJobs(db);
  expect(await readJob()).toMatchObject({ status: "failed", errorSummary: expect.stringContaining("达到尝试次数") });
});

it("rejects a late response after cancellation and a manual retry resets the attempt counter", async () => {
  const { db, job, readJob } = await setup();
  let started!: () => void;
  let finish!: () => void;
  const sent = new Promise<void>((resolve) => { started = resolve; });
  const release = new Promise<void>((resolve) => { finish = resolve; });
  const fetcher = vi.fn(async () => { started(); await release; return completion(); }) as typeof fetch;
  const oldAttempt = createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  await sent;
  const old = await readJob();
  // The cancelled attempt and manually retried attempt can both be number 1.
  await db.update(aiJobs).set({ status: "running", attempt: 1, startedAt: new Date(old.startedAt!.getTime() + 1_000) }).where(eq(aiJobs.id, job.id));
  finish();
  await oldAttempt;
  expect(await readJob()).toMatchObject({ status: "running", attempt: 1 });
  expect(await db.select().from(aiReports)).toHaveLength(0);
});


it.each(["invented", "malformed", "missing"])("rejects %s source markers instead of publishing untraceable AI conclusions", async (kind) => {
  const { db, job, readJob } = await setup();
  const id = crypto.randomUUID();
  await db.update(aiJobs).set({ promptTemplateVersion: "structured-work-intelligence-v6-provenance", sourceSummary: { sources: [{ entityType: "work_session", entityId: id, entityVersion: "2", label: "事实" }] } }).where(eq(aiJobs.id, job.id));
  const summary = kind === "invented" ? `完成工作 [source:${crypto.randomUUID()}]` : kind === "malformed" ? "完成工作 [source:unknown]" : "完成工作，未标注来源。";
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ title: "来源验证", summary, highlights: [], risks: [], suggestions: [] }) } }] }))) as typeof fetch;
  await createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  expect(await readJob()).toMatchObject({ status: "failed", errorSummary: expect.stringContaining("来源") });
  expect(await db.select().from(aiReports)).toHaveLength(0);
});

it("persists the complete manifest across insert chunks while sending only bounded authorized provider facts", async () => {
  const { db, job } = await setup();
  const manifest = Array.from({ length: 610 }, (_, i) => ({ entityType: "work_session", entityId: crypto.randomUUID(), entityVersion: String(i + 1), label: "事实 " + i }));
  const known = manifest[0]!;
  await db.update(aiJobs).set({ promptTemplateVersion: "structured-work-intelligence-v6-provenance", sourceSummary: { sources: [known], sourceManifest: manifest } }).where(eq(aiJobs.id, job.id));
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(init?.body)).not.toContain("sourceManifest");
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ title: "完整来源验收", summary: `事实可核对 [source:${known.entityId}]`, highlights: [`已批准工作 [source:${known.entityId}]`], risks: [], suggestions: [] }) } }] }));
  }) as typeof fetch;
  await createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  expect((await db.select().from(aiReports))[0]!.sourceCount).toBe(610);
  expect(await db.select().from(aiReportSources)).toHaveLength(610);
});

it("saves a report from a newly selected Responses model without exposing intermediate reasoning", async () => {
  const { db, job, readJob } = await setup();
  await db.update(organizationAiSettings).set({ model: "any-model-v3", generationOptions: { protocol: "responses" } });
  const fetcher = vi.fn(async () => Response.json({ status: "completed", output: [
    { type: "message", content: [{ type: "output_text", text: '<think>hidden</think>{"title":"回应","summary":"已经整理。"}' }] },
  ] })) as typeof fetch;
  await createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  expect(fetcher).toHaveBeenCalledWith("https://new-provider.example/v1/responses", expect.anything());
  expect(await readJob()).toMatchObject({ status: "completed", model: "any-model-v3", provider: "responses" });
  expect((await db.select().from(aiReports))[0]).toMatchObject({ title: "回应", summary: "已经整理。" });
});

it.each(["uncited", "invalid JSON", "filled outcome"])("replaces an %s focused answer with only the verified return reason without another paid call", async (format) => {
  const { db, job, readJob } = await setup();
  const entityId = crypto.randomUUID();
  await db.update(aiJobs).set({
    taskType: "assistant_chat",
    promptTemplateVersion: "structured-work-intelligence-v6-provenance",
    sourceSummary: {
      scope: "self", focusOnly: true,
      sources: [{ entityType: "work_session", entityId, entityVersion: "3", label: "本人单据" }],
      pageContext: { entityId, review: { state: "returned", reason: "请说明未通过的测试项" } },
    },
  }).where(eq(aiJobs.id, job.id));
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(init?.body)).toContain("[source:" + entityId + "]");
    return new Response(JSON.stringify({ choices: [{ message: { content: format === "invalid JSON" ? "{\"summary\":" : JSON.stringify({
      title: "虚构", summary: format === "filled outcome" ? "【待本人填】类已通过 [source:" + entityId + "]" : "已全部通过。", suggestions: ["全部通过"],
    }) } }] }));
  });
  await createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  expect(await readJob()).toMatchObject({ status: "completed" });
  const [report] = await db.select().from(aiReports);
  expect(report?.summary).toContain("请说明未通过的测试项 [source:" + entityId + "]");
  expect(JSON.stringify(report)).not.toContain("全部通过");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("keeps the entire long response and strips secrets from the outbound structured context",async()=>{
  const {db,job,readJob}=await setup();
  await db.update(organizationAiSettings).set({maxOutputTokens:258060});
  const summary="按工作记录核实并跟进。".repeat(1800)+"最后一段";
  await db.update(aiJobs).set({taskType:"assistant_chat",sourceSummary:{sources:[],
    recentRecords:[{content:"https://docs.qq.com/doc/tenant?invite=abc，工时测试。",result:"me@example.test"}],
    conversationHistory:[{summary:"Bearer should-not-leave"}],
  }});
  const fetcher:typeof fetch=async(_url,init)=>{
    const body=JSON.parse(String(init?.body));
    expect(body.max_completion_tokens).toBe(258060);
    expect(body.stream).toBe(true);
    expect(body.messages[1].content).toContain("工时测试");
    expect(body.messages[1].content).not.toMatch(/docs\.qq\.com|example\.test|should-not-leave/);
    return Response.json({id:"large-receipt",choices:[{message:{content:JSON.stringify({title:"完整结论",summary})}}]});
  };
  await createAiJobProcessor(db,config,async()=>false,fetcher)(job.id);
  expect(await readJob()).toMatchObject({status:"completed"});
  expect((await db.select().from(aiReports))[0]?.summary).toBe(summary);
});

it("discards uncited planning advice, keeps current meeting facts only, and accounts for the single paid call", async () => {
  const { db, job, readJob } = await setup();
  const id = crypto.randomUUID(), wrong = crypto.randomUUID();
  const { reviewUsage } = await import("@workbench/db/schema");
  const meeting = { id, version: 3, phase: "upcoming", today: true, conflict: false, start: "15:00", end: "15:15",
    title: "样例评审", assigned: ["林言提交回归清单"] };
  const snapshot = {
    scope: "self", sources: [{ entityType: "assistant_meeting", entityId: id, entityVersion: "3", label: "会议" },
      { entityType: "assistant_meeting", entityId: wrong, entityVersion: "4", label: "更新" }],
    calendar: { zone:"Asia/Shanghai", at:"14:00", meetings: [meeting, {...meeting, id:wrong, title:"过期会议"}] },
  };
  await db.update(aiJobs).set({taskType:"assistant_chat",promptTemplateVersion:"structured-work-intelligence-v6-provenance",
    sourceSummary:snapshot}).where(eq(aiJobs.id, job.id));
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(init?.body)).toContain("[source:" + id + "]");
    return Response.json({ choices:[{ message:{content: JSON.stringify({
      title:"虚构",summary:"已完成多数任务",highlights:["虚构事项"],suggestions:["已替你添加了会议"],
    })}}],usage:{prompt_tokens:42,completion_tokens:19} });
  });
  await createAiJobProcessor(db, config, async () => false, fetcher)(job.id);
  expect(await readJob()).toMatchObject({status:"completed",inputTokens:42,outputTokens:19});
  const [report] = await db.select().from(aiReports);
  expect(report?.summary).toContain("林言提交回归清单 [source:" + id + "]");
  expect(JSON.stringify(report)).not.toMatch(/虚构|替你添加|已完成多数|过期会议/);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await db.select().from(reviewUsage)).toMatchObject([{status:"received", input:42, output:19}]);
  const {verifiedReply}=await import("./return-reply.js");
  expect(verifiedReply("assistant_chat",{...snapshot,scope:"team"})).toBeUndefined();
  expect(verifiedReply("assistant_chat",{...snapshot,sources:[]})).toBeUndefined();
  expect(verifiedReply("monthly_report",snapshot)).toBeUndefined();
});

it("sends the selected chat effort and stores provider subcounts without adding them to the totals", async()=>{
  const {db, job, readJob}=await setup();
  await db.update(organizationAiSettings).set({model:"deepseek-v4.1-flash-1214",maxOutputTokens:262144,
    generationOptions:{protocol:"openai_compatible",extraBody:{reasoning_effort:"max",thinking:{type:"enabled"}}}});
  await db.update(aiJobs).set({taskType:"assistant_chat",scope:{chatMode:"regular",question:"接下来做什么？"},
    sourceSummary:{sources:[],sourceManifest:[{entityId:job.id,entityType:"work_session",label:"not for transmission"}]}});
  const fetcher=vi.fn(async(_url: RequestInfo|URL,init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body));
    expect(body).toMatchObject({thinking:{type:"disabled"},stream:true,max_tokens:8192});
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body.messages[1].content).not.toContain("not for transmission");
    return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({title:"计划",summary:"请先复查变更。"})}}],
      usage:{prompt_tokens:1220,completion_tokens:189,prompt_cache_hit_tokens:820,completion_tokens_details:{reasoning_tokens:0}}}));
  });
  await createAiJobProcessor(db,config,async()=>false,fetcher)(job.id);
  expect(await readJob()).toMatchObject({status:"completed",inputTokens:1220,outputTokens:189,
    scope:{question:"接下来做什么？",usageDetails:{effort:"off",cachedInputTokens:820,reasoningTokens:0}}});
  expect(fetcher).toHaveBeenCalledOnce();
});
