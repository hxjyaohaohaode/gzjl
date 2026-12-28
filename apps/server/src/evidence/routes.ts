import type { FastifyInstance, FastifyReply, preHandlerHookHandler } from "fastify";
import { libraryQuery } from "./library.js";
import { InvalidPart, UploadBusy } from "./upload-stage.js";
import { Readable } from "node:stream";
import { z } from "zod";

import {
  EvidenceForbiddenError,
  EvidenceNotFoundError,
  EvidenceValidationError,
  type EvidenceService,
} from "./service.js";

const sessionParams = z.object({ sessionId: z.uuid() });
const attachmentParams = z.object({ attachmentId: z.uuid() });
const uploadVersionParams = attachmentParams.extend({ version: z.coerce.number().int().positive() });
const attachmentOpenQuery = z.object({
  mode: z.enum(["preview", "download"]).default("preview"),
});
const visibility = z.enum(["private", "management_only", "project_visible"]);
const fileInput = z.object({
  originalName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(255),
  // The effective size limit comes from ATTACHMENT_MAX_BYTES in the service
  // so the browser can receive one configuration-consistent error. This is a
  // broad transport guard only; a direct signed S3 PUT cannot exceed 5 GiB.
  sizeBytes: z.number().int().positive().max(5 * 1024 * 1024 * 1024),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .transform((value) => value.toLowerCase()),
  visibility: visibility.default("management_only"),
  note: z.string().trim().max(2_000).optional(),
});
const replacementInput = fileInput.extend({
  reason: z.string().trim().min(1).max(1_000),
});
const deleteInput = z.object({
  reason: z.string().trim().min(1).max(1_000),
});
const updateInput = z
  .object({
    expectedVersion: z.number().int().positive(),
    visibility: visibility.optional(),
    note: z.string().trim().max(2_000).nullable().optional(),
    externalUrl: z.url().max(2_048).optional(),
    textContent: z.string().trim().min(1).max(20_000).optional(),
  })
  .refine(
    ({ visibility: nextVisibility, note, externalUrl, textContent }) =>
      nextVisibility !== undefined ||
      note !== undefined ||
      externalUrl !== undefined ||
      textContent !== undefined,
    { message: "至少需要修改一个证据字段。" },
  );
const referenceInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("url"),
    externalUrl: z.url().max(2_048),
    visibility: visibility.default("management_only"),
    note: z.string().trim().max(2_000).optional(),
  }),
  z.object({
    kind: z.literal("text"),
    textContent: z.string().trim().min(1).max(20_000),
    visibility: visibility.default("management_only"),
    note: z.string().trim().max(2_000).optional(),
  }),
]);

function mapEvidenceError(error: unknown, reply: FastifyReply) {
  if (error instanceof UploadBusy) {
    return reply.header("retry-after", "3").code(503).send({ error: "upload_busy", message: "上传通道繁忙，已保留进度，请稍后继续。" });
  }
  if (error instanceof InvalidPart) {
    return reply.code(409).send({ error: "invalid_part", message: error.message });
  }
  if (error instanceof EvidenceNotFoundError) {
    return reply.code(404).send({ error: "evidence_not_found", message: error.message });
  }
  if (error instanceof EvidenceForbiddenError) {
    return reply.code(403).send({ error: "forbidden", message: error.message });
  }
  if (error instanceof EvidenceValidationError) {
    return reply.code(409).send({ error: "invalid_evidence", message: error.message });
  }
  throw error;
}

export async function registerEvidenceRoutes(
  app: FastifyInstance,
  service: EvidenceService,
  authenticate: preHandlerHookHandler,
) {
  app.get("/api/evidence/library", { preHandler: authenticate }, async (request,reply)=>{
    reply.header("cache-control","private, no-store");
    return service.library(request.auth!,libraryQuery.parse(request.query));
  });
  app.get("/api/evidence/library/:attachmentId", { preHandler: authenticate }, async (request,reply)=>{
    reply.header("cache-control","private, no-store");
    try {
      const {attachmentId}=attachmentParams.parse(request.params);
      const {version}=z.object({version:z.coerce.number().int().positive()}).parse(request.query);
      return await service.libraryItem(request.auth!,attachmentId,version);
    } catch(error){return mapEvidenceError(error,reply);}
  });
  await app.register(async (uploads) => {
    uploads.addContentTypeParser("application/octet-stream", (_request, stream, done) => done(null, stream));
    if (service.stage) {
      const stage = service.stage;
      await stage.clean();
      const cleanup = setInterval(() => {
        void stage.clean().catch(() => app.log.warn("Could not clear expired upload parts"));
      }, 30 * 60_000);
      cleanup.unref();
      uploads.addHook("onClose", async () => { clearInterval(cleanup); });
      const parts = "/api/attachments/:attachmentId/versions/:version/parts";
      uploads.get(parts, { preHandler: authenticate }, async (request, reply) => {
        try {
          const { attachmentId, version } = uploadVersionParams.parse(request.params);
          reply.header("cache-control", "no-store");
          return await service.stagedUpload(request.auth!, attachmentId, version, { type: "progress" });
        } catch (error) { return mapEvidenceError(error, reply); }
      });
      uploads.put(parts + "/:offset", { onRequest: [app.csrfProtection, authenticate] }, async (request, reply) => {
        if (!(request.body instanceof Readable)) return reply.code(415).send({ error: "invalid_upload_type" });
        try {
          const { attachmentId, version, offset } = uploadVersionParams.extend({
            offset: z.coerce.number().int().nonnegative(),
          }).parse(request.params);
          return await service.stagedUpload(request.auth!, attachmentId, version, { type: "append", offset, body: request.body });
        } catch (error) { return mapEvidenceError(error, reply); }
      });
      uploads.post(parts + "/publish", { preHandler: [app.csrfProtection, authenticate] }, async (request, reply) => {
        try {
          const { attachmentId, version } = uploadVersionParams.parse(request.params);
          return await service.stagedUpload(request.auth!, attachmentId, version, { type: "publish" });
        } catch (error) { return mapEvidenceError(error, reply); }
      });
    }
    uploads.put("/api/attachments/:attachmentId/versions/:version/upload", {
      onRequest: [app.csrfProtection, authenticate],
    }, async (request, reply) => {
      if (!(request.body instanceof Readable)) {
        return reply.code(415).send({ error: "invalid_upload_type", message: "请按二进制文件上传。" });
      }
      try {
        const { attachmentId, version } = uploadVersionParams.parse(request.params);
        await service.relayFileUpload(request.auth!, attachmentId, version, request.headers["content-length"], request.body);
        return reply.code(204).send();
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    });
  });
  app.get(
    "/api/evidence/capabilities",
    { preHandler: authenticate },
    async () => service.capabilities(),
  );
  for (const resource of ["work-sessions", "reimbursements"]) {
  app.post(
    `/api/${resource}/:sessionId/attachments/upload-intent`,
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      try {
        const { sessionId } = sessionParams.parse(request.params);
        return reply.code(201).send(
          await service.initiateFile(request.auth!, sessionId, fileInput.parse(request.body)),
        );
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  }
  app.post(
    "/api/attachments/:attachmentId/complete",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      try {
        const { attachmentId } = attachmentParams.parse(request.params);
        return await service.completeFile(request.auth!, attachmentId);
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  app.post(
    "/api/attachments/:attachmentId/upload-url",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      try {
        const { attachmentId } = attachmentParams.parse(request.params);
        return reply.code(201).send(
          await service.renewFileUploadUrl(request.auth!, attachmentId),
        );
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  app.post(
    "/api/attachments/:attachmentId/replacement-intent",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      try {
        const { attachmentId } = attachmentParams.parse(request.params);
        return reply.code(201).send(
          await service.initiateReplacement(request.auth!, attachmentId, replacementInput.parse(request.body)),
        );
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  for (const resource of ["work-sessions", "reimbursements"]) {
  app.post(
    `/api/${resource}/:sessionId/attachments/reference`,
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      try {
        const { sessionId } = sessionParams.parse(request.params);
        return reply.code(201).send(
          await service.createReference(request.auth!, sessionId, referenceInput.parse(request.body)),
        );
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  }
  app.patch(
    "/api/attachments/:attachmentId",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      try {
        const { attachmentId } = attachmentParams.parse(request.params);
        return {
          attachment: await service.update(
            request.auth!,
            attachmentId,
            updateInput.parse(request.body),
          ),
        };
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  for (const resource of ["work-sessions", "reimbursements"]) {
  app.get(
    `/api/${resource}/:sessionId/attachments`,
    { preHandler: authenticate },
    async (request, reply) => {
      try {
        const { sessionId } = sessionParams.parse(request.params);
        return { items: await service.listForSession(request.auth!, sessionId) };
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  }
  app.get(
    "/api/attachments/:attachmentId/download",
    { preHandler: authenticate },
    async (request, reply) => {
      try {
        const { attachmentId } = attachmentParams.parse(request.params);
        return await service.download(request.auth!, attachmentId);
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  app.get("/api/attachments/:attachmentId/content", { preHandler: authenticate }, async (request, reply) => {
    try {
      const { attachmentId } = attachmentParams.parse(request.params);
      reply.header("cache-control", "private, no-store");
      return await service.textContent(request.auth!, attachmentId);
    } catch (error) { return mapEvidenceError(error, reply); }
  });

  app.get(
    "/api/attachments/:attachmentId/open",
    { preHandler: authenticate },
    async (request, reply) => {
      try {
        const { attachmentId } = attachmentParams.parse(request.params);
        const { mode } = attachmentOpenQuery.parse(request.query);
        const access = await service.access(request.auth!, attachmentId, mode);
        reply.header("cache-control", "private, no-store");
        return reply.redirect(access.url);
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  app.get(
    "/api/attachments/:attachmentId/versions",
    { preHandler: authenticate },
    async (request, reply) => {
      try {
        const { attachmentId } = attachmentParams.parse(request.params);
        return { items: await service.listVersions(request.auth!, attachmentId) };
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );

  app.delete(
    "/api/attachments/:attachmentId",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      try {
        const { attachmentId } = attachmentParams.parse(request.params);
        return await service.remove(request.auth!, attachmentId, deleteInput.parse(request.body).reason);
      } catch (error) {
        return mapEvidenceError(error, reply);
      }
    },
  );
}
