import { liveOrigin, livePort, storageOrigin } from "../../../tests/live/runtime.js";
// Isolated acceptance runtime. Never connects to DATABASE_URL or real storage.
import { createECDH, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import staticFiles from "@fastify/static";
import type { Database } from "@workbench/db";
import { buildApp } from "../src/app.js";
import { loadServerConfig } from "../src/config.js";
import { SetupService } from "../src/setup/service.js";

// The interactive local preview uses the same isolated data and storage, with
// a real job consumer. It never inherits production mail, AI, or database settings.
const preview = process.argv.includes("--review-preview");
if (preview) {
  delete process.env.REVIEW_GITHUB_BINDINGS;
  delete process.env.REVIEW_GITHUB_INSTALLATIONS;
  delete process.env.REVIEW_GITHUB_APP_SLUG;
  delete process.env.REVIEW_PUBLIC_HOSTS;
  delete process.env.REVIEW_TENCENT_DOCS_FILE;
}
const stage = process.env.TEST_RESUMABLE === "1" ? await mkdtemp(resolve(tmpdir(), "workbench-live-parts-")) : undefined;
const database = new PGlite();
const migrations = resolve(import.meta.dirname, "../../../packages/db/drizzle");
for (const file of (await readdir(migrations)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) {
  for (const statement of (await readFile(resolve(migrations, file), "utf8")).split("--> statement-breakpoint").filter((sql) => sql.trim())) {
    await database.exec(statement);
  }
}
const db = drizzle(database) as unknown as Database;
const initialOwner = await new SetupService(db).createInitialOwner({
  organizationName: "隔离验收组织", displayName: "验收负责人", email: "owner@acceptance.test",
  password: "Acceptance-Only-Password-2026!", timezone: "Asia/Shanghai",
});

// Exercises actual browser PUT/CORS and SDK HEAD/GET with real file bytes.
// This fixture does not attest to any cloud provider's signature enforcement.
const objects = new Map<string, { bytes: Buffer; sha: string }>();
const storage = createServer(async (request, response) => {
  const url = new URL(request.url!, storageOrigin);
  response.setHeader("access-control-allow-origin", liveOrigin);
  response.setHeader("access-control-allow-methods", "PUT, GET, HEAD, OPTIONS");
  response.setHeader("access-control-allow-headers", request.headers["access-control-request-headers"] ?? "*");
  if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
  if (request.method === "PUT") {
    // Drop marked browser uploads at the storage boundary. The authenticated
    // server relay can still write the same object with its server-side request.
    if (request.headers.origin && decodeURIComponent(url.pathname).split("/").at(-1)?.startsWith("断线验收-")) {
      request.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    objects.set(url.pathname, { bytes: Buffer.concat(chunks), sha: String(request.headers["x-amz-meta-sha256"] ?? url.searchParams.get("x-amz-meta-sha256") ?? "") });
    response.writeHead(200).end();
    return;
  }
  const object = objects.get(url.pathname);
  if (!object) { response.writeHead(404).end(); return; }
  response.setHeader("content-length", object.bytes.length);
  response.setHeader("content-type", url.searchParams.get("response-content-type") ?? "application/octet-stream");
  response.setHeader("x-amz-meta-sha256", object.sha);
  if (url.searchParams.has("response-content-disposition")) response.setHeader("content-disposition", url.searchParams.get("response-content-disposition")!);
  response.writeHead(200).end(request.method === "HEAD" ? undefined : object.bytes);
});
// Match the API server's persistent connection lifetime. Playwright shares a
// pool for the redirected download and the earlier signed upload.
storage.keepAliveTimeout = 75_000;
storage.headersTimeout = 80_000;
await new Promise<void>((resolve) => storage.listen(livePort + 1, "127.0.0.1", resolve));
const config = loadServerConfig({
  // Opt-in smoke tests only. The server gets a fresh public key and can never
  // send notifications to the browser or read production subscriptions.
  ...(process.env.PLAYWRIGHT_TEST_PUSH === "1" ? {
    VAPID_PUBLIC_KEY: createECDH("prime256v1").generateKeys("base64url"),
    PUSH_SUBSCRIPTION_ENCRYPTION_KEY: randomBytes(32).toString("base64url"),
  } : {}),
  ...(preview && process.env.REVIEW_PREVIEW_KEY ? {
    AI_ENABLED: "true", AI_API_KEY: process.env.REVIEW_PREVIEW_KEY,
    AI_API_BASE_URL: "https://api.aa.com.cn/api/v1", AI_MODEL: "deepseek-v4-flash", AI_MAX_OUTPUT_TOKENS: "8192", AI_MAX_RETRIES: "1", AI_REQUEST_TIMEOUT_MS: "90000",
  } : {}),
  NODE_ENV: "test", SESSION_SECRET: "isolated-acceptance-session-secret-2026",
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1/unused",
  AI_CONFIG_ENCRYPTION_KEY: "isolated-ai-encryption-key-for-acceptance-only-2026",
  WEB_ORIGIN: liveOrigin, PUBLIC_APP_URL: liveOrigin,
  S3_ENDPOINT: storageOrigin, S3_BROWSER_ORIGIN: storageOrigin,
  S3_REGION: "us-east-1", S3_BUCKET: "acceptance", S3_ACCESS_KEY_ID: "test-only",
  S3_SECRET_ACCESS_KEY: "test-only", S3_FORCE_PATH_STYLE: "true",
  ...(stage ? { ATTACHMENT_RELAY_DIRECTORY: stage, ATTACHMENT_MAX_BYTES: "536870912" } : {}),
});
// The interactive sandbox owns its own in-memory organization. A public
// endpoint change cannot reuse the key (the processor also restricts egress).
if (preview && config.AI_API_KEY && config.AI_CONFIG_ENCRYPTION_KEY) {
  const { encryptSecret, organizationAiSettings, resolveOrganizationAiProvider } = await import("@workbench/db");
  const defaults = await resolveOrganizationAiProvider(db, initialOwner.organizationId, config);
  if (!defaults) throw new Error("本机验收模型配置不完整");
  await db.insert(organizationAiSettings).values({
    organizationId: initialOwner.organizationId, enabled: true, model: defaults.model,
    baseUrl: defaults.baseUrl, maxOutputTokens: defaults.maxOutputTokens,
    generationOptions: defaults.generationOptions,
    apiKeyCiphertext: encryptSecret(config.AI_API_KEY, config.AI_CONFIG_ENCRYPTION_KEY),
  });
}
// Exercise the real authenticated settings routes without relaxing the public
// endpoint validator or sending paid requests to an external AI provider.
const aiProviderCalls: Array<{ url: string; body: unknown; acceptanceKeyMatched: boolean }> = [];
let budget = 12;
const aiProviderFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  if (preview) {
    if (url !== "https://api.aa.com.cn/api/v1/chat/completions") return new Response(null, { status: 403 });
    if (budget <= 0) return new Response(null, { status: 429 });
    budget--;
    return fetch(input, { ...init, redirect: "error" });
  }
  if (url !== "https://ai.acceptance.test/v1/chat/completions") return new Response("Unexpected acceptance provider", { status: 404 });
  aiProviderCalls.push({ url, body: JSON.parse(String(init?.body)), acceptanceKeyMatched: new Headers(init?.headers).get("authorization") === "Bearer acceptance-key-only" });
  return new Response(JSON.stringify({ id: "acceptance-check", choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { headers: { "content-type": "application/json" } });
};
const clockStart = Date.now();
const annualClock = () => Date.parse("2026-12-26T08:00:00Z") + (Date.now() - clockStart);
const app = await buildApp({ config, database: db, annualClock, aiProviderFetch, readiness: { async check() { await database.query("select 1"); } } });
if (!preview) app.get("/__acceptance/ai-provider-calls", () => ({ items: aiProviderCalls }));
if (preview) {
  const { createAiJobProcessor } = await import("../../worker/src/ai-jobs.js");
  const { aiJobs } = await import("@workbench/db/schema");
  const { eq } = await import("drizzle-orm");
  const run = createAiJobProcessor(db, config, async () => false, aiProviderFetch);
  let busy = false;
  const pump = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const [next] = await db.select({ id: aiJobs.id }).from(aiJobs).where(eq(aiJobs.status, "queued")).limit(1);
      if (next) await run(next.id);
    } catch {
      console.warn("本地预览的对话处理暂时不可用");
    } finally {
      busy = false;
    }
  }, 1500);
  app.addHook("onClose", async () => { clearInterval(pump); });
}
await app.register(staticFiles, { root: resolve(import.meta.dirname, "../../web/dist") });
app.setNotFoundHandler((request, reply) => request.url.startsWith("/api/")
  ? reply.code(404).send({ error: "not_found" }) : reply.sendFile("index.html"));
await app.listen({ host: "127.0.0.1", port: livePort });
async function shutdown() {
  await app.close(); storage.close(); await database.close();
  if (stage) await rm(stage, { recursive: true, force: true });
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
