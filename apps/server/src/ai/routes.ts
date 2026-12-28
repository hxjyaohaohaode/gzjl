import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import { aiEffortSchema, aiGenerationOptionsSchema, AiProviderResponseError, chatEfforts } from "@workbench/shared";

import { isAuthorized } from "../auth/authorization.js";
import {
  InvalidCredentialsError,
  TotpCodeError,
  type AuthService,
} from "../auth/service.js";
import {
  AiConfigurationError,
  AiConfigurationForbiddenError,
  AiQuotaExceededError,
} from "./configuration.js";
import type { AiConfigurationService } from "./configuration.js";
import {
  AiJobConflictError,
  AiPayrollAccessError,
  AiUnavailableError,
  aiPageAreas,
  aiTaskTypes,
  type AiService,
} from "./service.js";

const requestSchema = z
  .object({
    taskType: z.enum(aiTaskTypes).default("weekly_summary"),
    scope: z.enum(["self", "team"]).default("self"),
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    question: z.string().trim().min(1).optional(),
    effort: aiEffortSchema.optional(),
    conversationId: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
    pageContext: z
      .object({
        area: z.enum(aiPageAreas),
        entityId: z.uuid().optional(),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    if (value.effort && value.taskType !== "assistant_chat") {
      context.addIssue({ code: "custom", path: ["effort"], message: "思考强度仅用于对话。" });
    }
    const from = new Date(value.from);
    const to = new Date(value.to);
    if (to <= from) {
      context.addIssue({
        code: "custom",
        path: ["to"],
        message: "结束时间必须晚于开始时间。",
      });
    }
    if (to.getTime() - from.getTime() > 366 * 86_400_000) {
      context.addIssue({
        code: "custom",
        path: ["from"],
        message: "单次 AI 分析最多覆盖 366 天，避免无界成本与失真结论。",
      });
    }
    if (value.taskType === "assistant_chat" && !value.question) {
      context.addIssue({
        code: "custom",
        path: ["question"],
        message: "请输入要询问 AI 的内容。",
      });
    }
  });
const reportParams = z.object({ reportId: z.uuid() });
const jobParams = z.object({ jobId: z.uuid() });
const settingsSchema = z
  .object({
    enabled: z.boolean(),
    baseUrl: z.string().trim().min(8).max(512),
    model: z.string().trim().min(1).max(160),
    dailyRequestLimit: z.number().int().min(1).max(10_000),
    monthlyRequestLimit: z.number().int().min(1).max(300_000),
    maxOutputTokens: z.number().pipe(z.int32().min(128)),
    generationOptions: aiGenerationOptionsSchema.optional(),
    apiKey: z.string().trim().min(8).max(2_000).optional(),
    clearApiKey: z.boolean().default(false),
  })
  .superRefine((input, context) => {
    if (input.clearApiKey && input.apiKey) {
      context.addIssue({
        code: "custom",
        path: ["apiKey"],
        message: "清除密钥与填写新密钥不能同时进行。",
      });
    }
    if (input.monthlyRequestLimit < input.dailyRequestLimit) {
      context.addIssue({
        code: "custom",
        path: ["monthlyRequestLimit"],
        message: "月度请求上限不能低于每日请求上限。",
      });
    }
  });
const updateSettingsSchema = settingsSchema.extend({
  password: z.string().min(8).max(1_024),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
});
const checkSettingsSchema = z.object({
  password: z.string().min(8).max(1_024),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
});

function sendConfigurationError(error: unknown, reply: {
  code: (statusCode: number) => { send: (payload: object) => unknown };
}) {
  // Changing an organization-wide provider key is a sensitive action. Keep a
  // bad current password and a bad TOTP code indistinguishable to callers,
  // while returning a deliberate authentication failure instead of letting it
  // fall through to Fastify's generic 500 handler.
  if (error instanceof InvalidCredentialsError || error instanceof TotpCodeError) {
    return reply.code(401).send({
      error: "sensitive_action_denied",
      message: "当前密码或动态验证码不正确。",
    });
  }
  if (error instanceof AiConfigurationForbiddenError) {
    return reply.code(403).send({
      error: "ai_configuration_forbidden",
      message: error.message,
    });
  }
  if (error instanceof AiConfigurationError) {
    return reply.code(409).send({
      error: "ai_configuration_invalid",
      message: error.message,
    });
  }
  throw error;
}

export async function registerAiRoutes(
  app: FastifyInstance,
  service: AiService,
  configuration: AiConfigurationService,
  authService: AuthService,
  authenticate: preHandlerHookHandler,
): Promise<void> {
  app.get("/api/ai/work-history", { preHandler: authenticate }, async (request, reply) => {
    const {scope,q}=z.object({scope:z.enum(["self","team"]).default("self"),
      q:z.string().trim().max(120).default("")}).strict().parse(request.query);
    const actor=request.auth!;
    reply.header("cache-control","private, no-store");
    if (scope==="team" && !isAuthorized(actor.grants,"ai.team_analysis",{scopeKind:"organization"})) {
      return reply.code(403).send({error:"forbidden",message:"没有团队工作记忆权限。"});
    }
    return service.workingMemory(actor,scope,actor.timezone,q);
  });

  // A member may see the available choices without reading owner-only settings.
  app.get("/api/ai/chat-capabilities", { preHandler: authenticate }, async (request) => {
    const provider = await configuration.resolveEffective(request.auth!.organizationId);
    return { efforts: provider ? chatEfforts(provider) : [] };
  });
  // Short leases renew authentication and current scope on reconnect. Provider
  // credentials and raw provider chunks always stay inside the worker.
  app.get("/api/ai/jobs/:id/stream", {preHandler: authenticate}, async (request,reply)=>{
    const {id}=z.object({id:z.uuid()}).parse(request.params);
    const actor=request.auth!;
    const first = await service.preview(actor,id);
    if (!first) return reply.code(404).send({message:"会话不可用"});
    const deltas = (request.query as {format?:string}).format === "delta";
    async function* events(current: NonNullable<typeof first>) {
      let previous: NonNullable<typeof first>|undefined;
      const until = Date.now()+12000;
      yield "retry: 350\n\n";
      while (!reply.raw.destroyed && Date.now()<until) {
        if (previous?.status !== current.status || previous?.attempt !== current.attempt || previous?.text !== current.text) {
          // Reconnecting clients get a full snapshot. Only send a suffix if
          // the same attempt grew monotonically, never across a retry.
          const base = previous?.text;
          const payload = deltas && base && current.text?.startsWith(base) &&
            previous?.attempt === current.attempt && current.status === "running"
            ? {status:current.status,attempt:current.attempt,offset:base.length,delta:current.text.slice(base.length)}
            : current;
          yield "data: "+JSON.stringify(payload)+"\n\n";
        }
        if (current.status !== "queued" && current.status !== "running") return;
        previous = current;
        await sleep(current.status === "queued" ? 460 : 180);
        if (reply.raw.destroyed) return;
        const next = await service.preview(actor,id);
        if (!next) return;
        current = next;
      }
    }
    return reply.header("Content-Type","text/event-stream; charset=utf-8")
      .header("Cache-Control","private, no-store, no-transform").header("X-Accel-Buffering","no")
      .send(Readable.from(events(first)));
  });
  app.get(
    "/api/ai/reports",
    { preHandler: authenticate },
    async (request) => {
      const q=z.object({conversation:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),scope:z.enum(["self","team"]).optional(),offset:z.coerce.number().int().nonnegative().default(0)}).parse(request.query);
      return {items:await service.list(request.auth!,q.conversation,q.scope,q.offset)};
    },
  );
  app.get(
    "/api/ai/reports/:reportId",
    { preHandler: authenticate },
    async (request, reply) => {
      const { reportId } = reportParams.parse(request.params);
      const result = await service.detail(request.auth!, reportId);
      return result ?? reply.code(404).send({
        error: "report_not_found",
        message: "报告不存在。",
      });
    },
  );
  app.post(
    "/api/ai/reports",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const input = requestSchema.parse(request.body);
      if (
        input.scope === "team" &&
        (!request.auth ||
          !isAuthorized(request.auth.grants, "ai.team_analysis", {
            scopeKind: "organization",
          }))
      ) {
        return reply.code(403).send({
          error: "forbidden",
          message: "当前账号没有组织级团队 AI 分析权限。",
        });
      }
      if (
        input.taskType === "salary_explanation" &&
        (input.scope !== "self" ||
          !request.auth ||
          !isAuthorized(request.auth.grants, "payroll.view_own", {
            scopeKind: "self",
            scopeId: request.auth.membershipId,
          }))
      ) {
        return reply.code(403).send({
          error: "payroll_ai_forbidden",
          message: "薪资解释只支持本人范围，并要求查看本人薪资权限。",
        });
      }
      try {
        const job = await service.requestReport(request.auth!, {
          taskType: input.taskType,
          scope: input.scope,
          from: new Date(input.from),
          to: new Date(input.to),
          question: input.question,
          conversationId: input.conversationId,
          effort: input.effort,
          pageContext: input.pageContext,
        });
        return reply.code(202).send({ job });
      } catch (error) {
        if (error instanceof AiProviderResponseError) {
          return reply.code(400).send({ error: "ai_effort_unsupported", message: error.message });
        }
        if (error instanceof AiUnavailableError) {
          return reply.code(503).send({
            error: "ai_unavailable",
            message: error.message,
          });
        }
        if (error instanceof AiQuotaExceededError) {
          return reply.code(429).send({
            error: "ai_quota_exceeded",
            message: error.message,
          });
        }
        if (error instanceof AiPayrollAccessError) {
          return reply.code(403).send({
            error: "payroll_ai_forbidden",
            message: error.message,
          });
        }
        throw error;
      }
    },
  );
  app.post(
    "/api/ai/jobs/:jobId/cancel",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const { jobId } = jobParams.parse(request.params);
      try {
        const job = await service.cancel(request.auth!, jobId);
        return job
          ? { job }
          : reply.code(404).send({ error: "ai_job_not_found", message: "任务不存在。" });
      } catch (error) {
        if (error instanceof AiJobConflictError) {
          return reply.code(409).send({ error: "ai_job_conflict", message: error.message });
        }
        throw error;
      }
    },
  );
  app.post(
    "/api/ai/jobs/:jobId/retry",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const { jobId } = jobParams.parse(request.params);
      try {
        const job = await service.retry(request.auth!, jobId);
        return job
          ? reply.code(202).send({ job })
          : reply.code(404).send({ error: "ai_job_not_found", message: "任务不存在。" });
      } catch (error) {
        if (error instanceof AiQuotaExceededError) {
          return reply.code(429).send({ error: "ai_quota_exceeded", message: error.message });
        }
        if (error instanceof AiUnavailableError) {
          return reply.code(503).send({ error: "ai_unavailable", message: error.message });
        }
        if (error instanceof AiJobConflictError) {
          return reply.code(409).send({ error: "ai_job_conflict", message: error.message });
        }
        throw error;
      }
    },
  );
  app.get(
    "/api/ai/settings",
    { preHandler: authenticate },
    async (request, reply) => {
      try {
        return await configuration.getSettings(request.auth!);
      } catch (error) {
        return sendConfigurationError(error, reply);
      }
    },
  );
  app.put(
    "/api/ai/settings",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const input = updateSettingsSchema.parse(request.body);
      try {
        await configuration.assertOwner(request.auth!);
        await authService.verifySensitiveAction(
          request.auth!,
          input.password,
          input.totpCode,
        );
        return await configuration.updateSettings(request.auth!, input);
      } catch (error) {
        return sendConfigurationError(error, reply);
      }
    },
  );
  app.get(
    "/api/ai/settings/checks",
    { preHandler: authenticate },
    async (request, reply) => {
      try {
        return { items: await configuration.listProviderChecks(request.auth!) };
      } catch (error) {
        return sendConfigurationError(error, reply);
      }
    },
  );
  app.post(
    "/api/ai/settings/check",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const input = checkSettingsSchema.parse(request.body);
      try {
        await configuration.assertOwner(request.auth!);
        await authService.verifySensitiveAction(
          request.auth!,
          input.password,
          input.totpCode,
        );
        return { check: await configuration.checkProvider(request.auth!) };
      } catch (error) {
        return sendConfigurationError(error, reply);
      }
    },
  );
}
