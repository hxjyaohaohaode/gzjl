import { isIP } from "node:net";

import { and, count, desc, eq, gte, sql } from "drizzle-orm";
import {
  encryptSecret,
  deploymentAiSettings,
  resolveOrganizationAiProvider,
  type EffectiveAiProvider,
  type Database,
} from "@workbench/db";
import {
  aiJobs,
  aiProviderChecks,
  auditLogs,
  organizationAiSettings,
  organizationOwners,
  organizations,
} from "@workbench/db/schema";

import { aiBasePath, aiEndpointProtocol, aiGenerationOptionsSchema, AiProviderResponseError, requestAiChatCompletion, type AiGenerationOptions } from "@workbench/shared";

import type { ServerConfig } from "../config.js";

const defaultDailyRequestLimit = 20;
const defaultMonthlyRequestLimit = 300;
const defaultMaxOutputTokens = 4_096;

export interface OrganizationAiActor {
  organizationId: string;
  membershipId: string;
}

export type { EffectiveAiProvider } from "@workbench/db";

export interface UpdateOrganizationAiSettingsInput {
  enabled: boolean;
  baseUrl: string;
  model: string;
  dailyRequestLimit: number;
  monthlyRequestLimit: number;
  maxOutputTokens: number;
  generationOptions?: AiGenerationOptions | undefined;
  apiKey?: string | undefined;
  clearApiKey?: boolean | undefined;
}

type QueryExecutor = Pick<Database, "select">;

export class AiConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiConfigurationError";
  }
}

export class AiConfigurationForbiddenError extends Error {
  constructor() {
    super("只有当前唯一 Owner 可以查看或修改组织级 AI 配置。");
    this.name = "AiConfigurationForbiddenError";
  }
}

export class AiQuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiQuotaExceededError";
  }
}

export function safeAiProviderError(error: unknown): string {
  if (error instanceof AiProviderResponseError) return error.message;
  if (error instanceof DOMException && error.name === "AbortError") {
    return "连接超时，请检查 Base URL、网络或供应商状态。";
  }
  if (error instanceof Error) {
    if (/^AI provider returned HTTP \d{3}$/.test(error.message)) {
      return error.message.replace("AI provider returned", "供应商返回");
    }
    if (error.message === "AI provider returned an invalid response") {
      return "供应商响应格式不兼容。";
    }
  }
  // Network errors can contain internal socket details or a credential-bearing
  // upstream URL.  Keep the persisted/UI message useful but deliberately
  // generic, while normal server logs retain the original exception.
  return "无法连接 AI 供应商，请检查地址、密钥、模型和供应商状态。";
}

function isBlockedIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  const [first, second] = octets;
  if (first === undefined || second === undefined || octets.length !== 4)
    return true;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && (second === 0 || second === 168)) ||
    (first === 198 && (second === 18 || second === 19))
  );
}

function isBlockedIpv6(address: string): boolean {
  const normalized = address.toLocaleLowerCase("en-US");
  if (normalized === "::" || normalized === "::1") return true;
  // Reject mapped addresses as well. A public IPv4 endpoint can use its
  // ordinary form; this closes the common ::ffff:127.0.0.1 bypass.
  if (normalized.startsWith("::ffff:")) return true;
  const firstHextet = normalized.split(":").find(Boolean);
  if (!firstHextet) return true;
  const first = Number.parseInt(firstHextet, 16);
  if (!Number.isFinite(first)) return true;
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link local
    (first & 0xff00) === 0xff00 // ff00::/8 multicast/reserved
  );
}

/**
 * Validates an owner-supplied OpenAI-compatible base URL before it can become
 * a server-side fetch target. It intentionally accepts public providers and
 * normal API path prefixes, but not local, private or credential-bearing URLs.
 */
export function normalizeAiBaseUrl(
  value: string,
  nodeEnv: ServerConfig["NODE_ENV"],
): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new AiConfigurationError("AI Base URL 格式不正确。");
  }
  if (
    url.protocol !== "https:" &&
    !(nodeEnv !== "production" && url.protocol === "http:")
  ) {
    throw new AiConfigurationError("生产环境的 AI Base URL 必须使用 HTTPS。");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new AiConfigurationError("AI Base URL 不能包含账号、查询参数或片段。");
  }
  const hostname = url.hostname.toLocaleLowerCase("en-US");
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  const addressFamily = isIP(bareHost);
  const isBlockedAddress =
    (addressFamily === 4 && isBlockedIpv4(bareHost)) ||
    (addressFamily === 6 && isBlockedIpv6(bareHost));
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa") ||
    isBlockedAddress
  ) {
    throw new AiConfigurationError(
      "AI Base URL 不能指向本机、保留地址或私有网络地址。",
    );
  }
  return aiBasePath(url.toString());
}

function localBoundary(timezone: string, kind: "day" | "month"): Date {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  const year = read("year");
  const month = read("month");
  const day = kind === "day" ? read("day") : 1;
  const midnightAsUtc = new Date(Date.UTC(year, month - 1, day));
  const offsetParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(midnightAsUtc);
  const readOffset = (type: Intl.DateTimeFormatPartTypes) =>
    Number(offsetParts.find((part) => part.type === type)?.value ?? 0);
  const localAsUtc = Date.UTC(
    readOffset("year"),
    readOffset("month") - 1,
    readOffset("day"),
    readOffset("hour"),
    readOffset("minute"),
    readOffset("second"),
  );
  return new Date(midnightAsUtc.getTime() - (localAsUtc - midnightAsUtc.getTime()));
}

export class AiConfigurationService {
  constructor(
    private readonly db: Database,
    private readonly config: ServerConfig,
    private readonly providerFetch: typeof fetch = fetch,
  ) {}

  async assertOwner(actor: OrganizationAiActor): Promise<void> {
    const [owner] = await this.db
      .select({ membershipId: organizationOwners.membershipId })
      .from(organizationOwners)
      .where(
        and(
          eq(organizationOwners.organizationId, actor.organizationId),
          eq(organizationOwners.membershipId, actor.membershipId),
        ),
      )
      .limit(1);
    if (!owner) throw new AiConfigurationForbiddenError();
  }

  async resolveEffective(
    organizationId: string,
  ): Promise<EffectiveAiProvider | null> {
    return resolveOrganizationAiProvider(this.db, organizationId, this.config);
  }

  async getSettings(actor: OrganizationAiActor) {
    await this.assertOwner(actor);
    const [[settings], [organization]] = await Promise.all([
      this.db
        .select()
        .from(organizationAiSettings)
        .where(eq(organizationAiSettings.organizationId, actor.organizationId))
        .limit(1),
      this.db
        .select({ timezone: organizations.timezone })
        .from(organizations)
        .where(eq(organizations.id, actor.organizationId))
        .limit(1),
    ]);
    const timezone = organization?.timezone ?? "Asia/Shanghai";
    const [daily, monthly] = await Promise.all([
      this.countRequests(actor.organizationId, localBoundary(timezone, "day")),
      this.countRequests(actor.organizationId, localBoundary(timezone, "month")),
    ]);
    const effective = await this.resolveEffective(actor.organizationId);
    const deployment = deploymentAiSettings(this.config);
    return {
      source: settings ? "organization" : "deployment_default",
      enabled: settings ? settings.enabled : this.config.AI_ENABLED,
      baseUrl: settings?.baseUrl ?? deployment.baseUrl ?? "",
      model: settings?.model ?? deployment.model ?? "",
      hasApiKey: Boolean(settings ? settings.apiKeyCiphertext : deployment.apiKey),
      encryptionReady: Boolean(this.config.AI_CONFIG_ENCRYPTION_KEY),
      usable: Boolean(effective),
      dailyRequestLimit:
        settings?.dailyRequestLimit ?? defaultDailyRequestLimit,
      monthlyRequestLimit:
        settings?.monthlyRequestLimit ?? defaultMonthlyRequestLimit,
      maxOutputTokens: settings?.maxOutputTokens ?? this.config.AI_MAX_OUTPUT_TOKENS ?? defaultMaxOutputTokens,
      generationOptions: effective?.generationOptions ?? aiGenerationOptionsSchema.parse(settings?.generationOptions ?? {
        protocol: this.config.AI_API_PROTOCOL ?? aiEndpointProtocol(deployment.baseUrl ?? ""),
      }),
      usage: { daily, monthly, timezone },
    };
  }

  async updateSettings(
    actor: OrganizationAiActor,
    input: UpdateOrganizationAiSettingsInput,
  ) {
    await this.assertOwner(actor);
    if (input.monthlyRequestLimit < input.dailyRequestLimit) {
      throw new AiConfigurationError("月度请求上限不能低于每日请求上限。");
    }
    const baseUrl = normalizeAiBaseUrl(input.baseUrl, this.config.NODE_ENV);
    const model = input.model.trim();
    if (!model || model.length > 160 || /[\s\p{Cc}]/u.test(model)) {
      throw new AiConfigurationError("模型标识不能为空或包含空白、控制字符；请复制供应商提供的完整标识。");
    }
    const apiKey = input.apiKey?.trim();
    if (apiKey && !this.config.AI_CONFIG_ENCRYPTION_KEY) {
      throw new AiConfigurationError(
        "服务端尚未配置 AI_CONFIG_ENCRYPTION_KEY，不能安全保存组织 API Key。",
      );
    }
    const now = new Date();
    await this.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(organizationAiSettings)
        .where(eq(organizationAiSettings.organizationId, actor.organizationId))
        .for("update")
        .limit(1);
      if (current?.apiKeyCiphertext && !apiKey && !input.clearApiKey && aiBasePath(current.baseUrl) !== baseUrl) {
        throw new AiConfigurationError("更换 API 地址时请重新填写密钥，避免将旧密钥发送到其他服务。");
      }
      const apiKeyCiphertext = input.clearApiKey
        ? null
        : apiKey
          ? encryptSecret(apiKey, this.config.AI_CONFIG_ENCRYPTION_KEY!)
          : current?.apiKeyCiphertext ?? null;
      if (input.enabled && !apiKeyCiphertext) {
        throw new AiConfigurationError(
          "启用组织级 AI 前必须填写 API Key；密钥只会加密保存，之后无法再次读取。",
        );
      }
      const generationOptions = aiGenerationOptionsSchema.parse(input.generationOptions ?? current?.generationOptions ?? {});
      const endpointProtocol = aiEndpointProtocol(input.baseUrl);
      if (endpointProtocol) generationOptions.protocol = endpointProtocol;
      const next = {
        enabled: input.enabled,
        baseUrl,
        model,
        apiKeyCiphertext,
        dailyRequestLimit: input.dailyRequestLimit,
        monthlyRequestLimit: input.monthlyRequestLimit,
        maxOutputTokens: input.maxOutputTokens,
        generationOptions,
        updatedAt: now,
      };
      if (current) {
        await tx
          .update(organizationAiSettings)
          .set({ ...next, version: current.version + 1 })
          .where(eq(organizationAiSettings.organizationId, actor.organizationId));
      } else {
        await tx.insert(organizationAiSettings).values({
          organizationId: actor.organizationId,
          ...next,
        });
      }
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "organization.ai_settings_updated",
        entityType: "organization",
        entityId: actor.organizationId,
        after: {
          enabled: input.enabled,
          baseUrl,
          model,
          hasApiKey: Boolean(apiKeyCiphertext),
          dailyRequestLimit: input.dailyRequestLimit,
          monthlyRequestLimit: input.monthlyRequestLimit,
          maxOutputTokens: input.maxOutputTokens,
          generationOptions,
        },
      });
    });
    return this.getSettings(actor);
  }

  async listProviderChecks(actor: OrganizationAiActor, limit = 10) {
    await this.assertOwner(actor);
    return this.db
      .select({
        id: aiProviderChecks.id,
        source: aiProviderChecks.source,
        endpointHost: aiProviderChecks.endpointHost,
        model: aiProviderChecks.model,
        status: aiProviderChecks.status,
        latencyMs: aiProviderChecks.latencyMs,
        httpStatus: aiProviderChecks.httpStatus,
        errorSummary: aiProviderChecks.errorSummary,
        providerRequestId: aiProviderChecks.providerRequestId,
        checkedAt: aiProviderChecks.checkedAt,
      })
      .from(aiProviderChecks)
      .where(eq(aiProviderChecks.organizationId, actor.organizationId))
      .orderBy(desc(aiProviderChecks.checkedAt))
      .limit(Math.max(1, Math.min(20, limit)));
  }

  async checkProvider(actor: OrganizationAiActor) {
    await this.assertOwner(actor);
    const provider = await this.resolveEffective(actor.organizationId);
    if (!provider) {
      throw new AiConfigurationError("请先启用 AI 并保存有效的 API Key。");
    }
    const startedAt = Date.now();
    const endpointHost = new URL(provider.baseUrl).host;
    // Reserve the probe before making the paid provider request. The
    // organization-scoped transaction lock closes the multi-tab/multi-device
    // race where two Owners (or two requests from the same Owner) could both
    // pass a read-then-call cooldown check.
    const reservation = await this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${actor.organizationId}))`,
      );
      const [latest] = await tx
        .select({ checkedAt: aiProviderChecks.checkedAt })
        .from(aiProviderChecks)
        .where(eq(aiProviderChecks.organizationId, actor.organizationId))
        .orderBy(desc(aiProviderChecks.checkedAt))
        .limit(1);
      if (latest && startedAt - latest.checkedAt.getTime() < 30_000) {
        throw new AiConfigurationError("连接测试最多每 30 秒执行一次，请稍后再试。");
      }
      const [reserved] = await tx
        .insert(aiProviderChecks)
        .values({
          organizationId: actor.organizationId,
          requestedBy: actor.membershipId,
          source: provider.source,
          endpointHost,
          model: provider.model,
          status: "running",
          latencyMs: 0,
          checkedAt: new Date(startedAt),
        })
        .returning({ id: aiProviderChecks.id });
      if (!reserved) throw new Error("Failed to reserve AI provider check");
      return reserved;
    });

    let status: "succeeded" | "failed" = "failed";
    let httpStatus: number | null = null;
    let providerRequestId: string | null = null;
    let errorSummary: string | null = null;
    try {
      const result = await requestAiChatCompletion(provider, [{ role: "user", content: provider.generationOptions.responseFormat === "json_object" ? '这是一次连接测试，只输出 JSON：{"ok":true}' : "这是一次连接测试。只回复 OK。" }], this.providerFetch);
      httpStatus = result.httpStatus;
      providerRequestId = result.id ?? null;
      status = "succeeded";
    } catch (error) {
      if (error instanceof AiProviderResponseError) httpStatus = error.httpStatus;
      errorSummary = safeAiProviderError(error);
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    return this.db.transaction(async (tx) => {
      const [check] = await tx
        .update(aiProviderChecks)
        .set({
          status,
          latencyMs,
          httpStatus,
          errorSummary,
          providerRequestId,
        })
        .where(eq(aiProviderChecks.id, reservation.id))
        .returning();
      if (!check) throw new Error("Failed to finish AI provider check");
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "organization.ai_provider_checked",
        entityType: "organization",
        entityId: actor.organizationId,
        after: {
          status,
          source: provider.source,
          endpointHost,
          model: provider.model,
          latencyMs,
          httpStatus,
        },
      });
      return check;
    });
  }

  async assertQuota(
    organizationId: string,
    executor: QueryExecutor = this.db,
  ): Promise<void> {
    const [[settings], [organization]] = await Promise.all([
      executor
        .select()
        .from(organizationAiSettings)
        .where(eq(organizationAiSettings.organizationId, organizationId))
        .limit(1),
      executor
        .select({ timezone: organizations.timezone })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1),
    ]);
    const timezone = organization?.timezone ?? "Asia/Shanghai";
    const dailyLimit = settings?.dailyRequestLimit ?? defaultDailyRequestLimit;
    const monthlyLimit = settings?.monthlyRequestLimit ?? defaultMonthlyRequestLimit;
    const [daily, monthly] = await Promise.all([
      this.countRequests(
        organizationId,
        localBoundary(timezone, "day"),
        executor,
      ),
      this.countRequests(
        organizationId,
        localBoundary(timezone, "month"),
        executor,
      ),
    ]);
    if (daily >= dailyLimit) {
      throw new AiQuotaExceededError("组织今日 AI 请求额度已用尽，请明日再试或由 Owner 调整上限。");
    }
    if (monthly >= monthlyLimit) {
      throw new AiQuotaExceededError("组织本月 AI 请求额度已用尽，请由 Owner 调整上限。");
    }
  }

  private async countRequests(
    organizationId: string,
    since: Date,
    executor: QueryExecutor = this.db,
  ): Promise<number> {
    const [result] = await executor
      .select({ value: count() })
      .from(aiJobs)
      .where(
        and(
          eq(aiJobs.organizationId, organizationId),
          gte(aiJobs.queuedAt, since),
          sql`${aiJobs.provider} <> 'local'`,
        ),
      );
    const [retries] = await executor.select({ value: count() }).from(auditLogs).where(and(
      eq(auditLogs.organizationId, organizationId),
      eq(auditLogs.action, "ai.job.manual_retry"),
      gte(auditLogs.createdAt, since),
    ));
    return Number(result?.value ?? 0) + Number(retries?.value ?? 0);
  }
}
