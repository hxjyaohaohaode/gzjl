import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  attachmentLinks,
  attachmentVersions,
  attachments,
  auditLogs,
  orgMemberships,
  outboxEvents,
  workSessionProjectLinks,
  workSessions,
  reimbursementRequests,
} from "@workbench/db/schema";
import { hasPermission } from "@workbench/shared";

import type { AuthContext } from "../auth/service.js";
import type { ServerConfig } from "../config.js";
import { createS3CompatibleClient } from "../storage/s3-compatible-client.js";
import { partBytes, UploadStage } from "./upload-stage.js";

export type EvidenceVisibility = "private" | "management_only" | "project_visible";
type Attachment = typeof attachments.$inferSelect;

const genericBinaryMimeType = "application/octet-stream";

/**
 * Browsers often omit a MIME type for source code, uncommon office files, and
 * specialized evidence. Store such files as opaque binary instead of
 * mislabeling them as text/plain or rejecting them solely for being uncommon.
 * The declared MIME type is still retained as metadata for people and future
 * tooling, but downloads are always forced to binary attachments.
 */
function normalizeMimeType(value: string): string {
  const normalized = value.trim().split(";", 1)[0]?.toLowerCase();
  if (
    !normalized ||
    !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(normalized)
  ) {
    return genericBinaryMimeType;
  }
  return normalized;
}

export class EvidenceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceValidationError";
  }
}

export class EvidenceForbiddenError extends Error {
  constructor(message = "当前账号无权访问该证据。") {
    super(message);
    this.name = "EvidenceForbiddenError";
  }
}

export class EvidenceNotFoundError extends Error {
  constructor(message = "证据不存在。") {
    super(message);
    this.name = "EvidenceNotFoundError";
  }
}

interface ObjectStoreConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  uploadIntegrityMode: "provider_checksum" | "download_sha256";
  signedUrlTtlSeconds: number;
  relayDirectory?: string | undefined;
}

class ObjectStore {
  readonly client: S3Client;

  constructor(readonly config: ObjectStoreConfig) {
    this.client = createS3CompatibleClient({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  private putCommand(
    objectKey: string,
    declaredMimeType: string,
    sizeBytes: number,
    sha256Hex: string,
    body?: Readable,
  ) {
    return new PutObjectCommand({
      Bucket: this.config.bucket,
      Key: objectKey,
      // Never allow an uploaded file to acquire an executable/renderable
      // response type simply because its browser-provided MIME says HTML,
      // SVG, JavaScript, or another active format. The original type remains
      // available in authenticated metadata, while the object is opaque.
      ContentType: genericBinaryMimeType,
      ContentLength: sizeBytes,
      ...(this.config.uploadIntegrityMode === "provider_checksum"
        ? { ChecksumSHA256: Buffer.from(sha256Hex, "hex").toString("base64") } : {}),
      Metadata: { sha256: sha256Hex, "declared-mime": declaredMimeType },
      ...(body ? { Body: body } : {}),
    });
  }

  async createUploadUrl(objectKey: string, declaredMimeType: string, sizeBytes: number, sha256Hex: string) {
    const command = this.putCommand(objectKey, declaredMimeType, sizeBytes, sha256Hex);
    const checksum = command.input.ChecksumSHA256;
    const requiredHeaders = {
      "content-type": genericBinaryMimeType,
      "x-amz-meta-sha256": sha256Hex,
      "x-amz-meta-declared-mime": declaredMimeType,
      ...(checksum ? { "x-amz-checksum-sha256": checksum } : {}),
    };
    return {
      uploadUrl: await getSignedUrl(this.client, command, {
        expiresIn: this.config.signedUrlTtlSeconds,
        // B2 receives the metadata as HTTP headers. The presigner otherwise
        // hoists them into the query while the browser also sends them as headers.
        unhoistableHeaders: new Set(Object.keys(requiredHeaders)),
        signableHeaders: new Set(["content-type"]),
      }),
      requiredHeaders,
      supportsRelay: true,
      ...(this.config.relayDirectory ? { relayPartBytes: partBytes } : {}),
      expiresInSeconds: this.config.signedUrlTtlSeconds,
    };
  }

  async receiveUpload(objectKey: string, mimeType: string, sizeBytes: number, sha256: string, body: Readable) {
    // Validate before replacing any bytes in storage. A late retry of the
    // same version can therefore only write identical content.
    const directory = await mkdtemp(join(this.config.relayDirectory ?? tmpdir(), "workbench-evidence-"));
    const path = join(directory, "body");
    try {
      const hash = createHash("sha256");
      let received = 0;
      await pipeline(body, async function* (chunks) {
        for await (const chunk of chunks) {
          received += chunk.length;
          if (received > sizeBytes) throw new EvidenceValidationError("上传文件超过登记大小。");
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(path, { flags: "wx", mode: 0o600 }));
      if (received !== sizeBytes || hash.digest("hex") !== sha256) {
        throw new EvidenceValidationError("上传文件与登记的大小或 SHA-256 不一致，请重新选择原文件。");
      }
      await this.putFile(objectKey, mimeType, sizeBytes, sha256, path);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async putFile(objectKey: string, mimeType: string, sizeBytes: number, sha256: string, path: string) {
    const file = createReadStream(path);
    try {
      await this.client.send(this.putCommand(objectKey, mimeType, sizeBytes, sha256, file),
        { abortSignal: AbortSignal.timeout(25 * 60_000) });
    } finally {
      file.destroy();
    }
  }

  async verify(objectKey: string, sizeBytes: number, sha256Hex: string): Promise<void> {
    const result = await this.client.send(
      new HeadObjectCommand({
        Bucket: this.config.bucket, Key: objectKey,
        ...(this.config.uploadIntegrityMode === "provider_checksum" ? { ChecksumMode: "ENABLED" } : {}),
      }),
    );
    if (result.ContentLength !== sizeBytes) {
      throw new EvidenceValidationError("上传文件大小与登记信息不一致。");
    }
    if (result.Metadata?.sha256 !== sha256Hex) {
      throw new EvidenceValidationError("对象存储中的 SHA-256 元数据与登记信息不一致。");
    }
    if (this.config.uploadIntegrityMode === "provider_checksum") {
      const expectedChecksum = Buffer.from(sha256Hex, "hex").toString("base64");
      if (result.ChecksumSHA256 !== expectedChecksum) {
        throw new EvidenceValidationError("对象存储未返回匹配的 SHA-256 校验值，文件已隔离。");
      }
      return;
    }

    // Some S3-compatible providers (including Backblaze B2) implement the
    // common object operations but do not advertise x-amz-checksum-sha256 on
    // presigned PUT/HEAD. Stream the just-uploaded object through the API and
    // compare its actual bytes with the browser's digest instead of weakening
    // verification to metadata-only trust.
    const downloaded = await this.client.send(
      new GetObjectCommand({ Bucket: this.config.bucket, Key: objectKey }),
    );
    if (!downloaded.Body) {
      throw new EvidenceValidationError("对象存储未返回可校验的文件内容。");
    }
    const bodyStream = downloaded.Body as unknown as AsyncIterable<Uint8Array>;
    if (typeof bodyStream[Symbol.asyncIterator] !== "function") {
      throw new EvidenceValidationError("对象存储返回的文件内容无法进行流式校验。");
    }
    const hash = createHash("sha256");
    for await (const chunk of bodyStream) hash.update(chunk);
    if (hash.digest("hex") !== sha256Hex) {
      throw new EvidenceValidationError("对象存储中的文件内容与登记的 SHA-256 不一致。");
    }
  }

  async createAccessUrl(
    objectKey: string,
    originalName: string | null,
    declaredMimeType: string | null,
    mode: "preview" | "download",
  ) {
    // Downloads only need a short capability. Keep them at five minutes or
    // less even if a deployment chooses a longer upload retry window.
    const expiresInSeconds = Math.min(this.config.signedUrlTtlSeconds, 5 * 60);
    const previewType = previewMimeType(declaredMimeType, originalName);
    const preview = mode === "preview" && previewType !== null;
    const fileName = safeName(originalName ?? "evidence");
    const asciiName = fileName.replace(/[^a-zA-Z0-9._-]+/g, "_");
    // HTTP header values cannot contain raw Chinese/Unicode. Keep an ASCII
    // fallback and an RFC 5987 UTF-8 filename for international file names.
    const encodedName = encodeURIComponent(fileName).replace(/[!'()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    return {
      url: await getSignedUrl(
        this.client,
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: objectKey,
          // Preview only passive formats and keep them on the isolated object
          // storage origin. Active or unknown formats remain forced downloads.
          ResponseContentDisposition: `${preview ? "inline" : "attachment"}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
          ResponseContentType: previewType ?? genericBinaryMimeType,
        }),
        { expiresIn: expiresInSeconds },
      ),
      expiresInSeconds,
      previewable: previewType !== null,
      disposition: preview ? "inline" : "attachment",
    };
  }

  async readText(objectKey: string) {
    const limit = 128 * 1024;
    const object = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: objectKey, Range: `bytes=0-${limit}` }));
    if (!object.Body) throw new EvidenceValidationError("无法读取文件内容。");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of object.Body as unknown as AsyncIterable<Uint8Array>) {
      const part = Buffer.from(chunk);
      chunks.push(part.subarray(0, Math.max(0, limit + 1 - size)));
      size += part.length;
      if (size > limit) break;
    }
    const bytes = Buffer.concat(chunks);
    return { text: bytes.subarray(0, limit).toString("utf8"), truncated: size > limit };
  }
}

export function previewMimeType(
  declaredMimeType: string | null,
  originalName: string | null,
): string | null {
  const mimeType = normalizeMimeType(declaredMimeType ?? "");
  if (mimeType === "application/pdf" || mimeType === "application/json") return mimeType;
  if (mimeType === "text/plain" || mimeType === "text/markdown" || mimeType === "text/csv") {
    return mimeType;
  }
  if (
    mimeType.startsWith("image/") &&
    mimeType !== "image/svg+xml"
  ) {
    return mimeType;
  }
  if (mimeType.startsWith("audio/") || mimeType.startsWith("video/")) return mimeType;

  // Several browsers report an empty type for README, log and Markdown files.
  // A conservative extension fallback makes these common evidence formats
  // readable without ever treating HTML, SVG or scripts as inline content.
  const name = (originalName ?? "").trim().toLowerCase();
  if (name === "readme" || name === "license" || /\.(txt|md|markdown|log)$/u.test(name)) {
    return "text/plain";
  }
  if (/\.csv$/u.test(name)) return "text/csv";
  if (/\.json$/u.test(name)) return "application/json";
  if (/\.pdf$/u.test(name)) return "application/pdf";
  return null;
}

function safeName(name: string): string {
  return (
    Array.from(name
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}._-]+/gu, "-")
      .replace(/^-+|-+$/g, ""))
      .slice(0, 120).join("") || "evidence"
  );
}

export class EvidenceService {
  private readonly store: ObjectStore | null;
  private readonly storageUnavailableReason: string | null;
  readonly stage: UploadStage | null;

  constructor(
    private readonly db: Database,
    private readonly config: ServerConfig,
  ) {
    this.stage = config.ATTACHMENT_RELAY_DIRECTORY ? new UploadStage(config.ATTACHMENT_RELAY_DIRECTORY) : null;
    const missingCredentialVariables = [
      ["S3_BUCKET", config.S3_BUCKET],
      ["S3_ACCESS_KEY_ID", config.S3_ACCESS_KEY_ID],
      ["S3_SECRET_ACCESS_KEY", config.S3_SECRET_ACCESS_KEY],
    ]
      .filter(([, value]) => !value)
      .map(([name]) => name);
    const hasStorageCredentials = missingCredentialVariables.length === 0;
    // The PWA uploads direct to a pre-signed storage URL. Production CSP must
    // know the exact public origin in advance; without it a partly configured
    // bucket would look available in the UI but the browser would block PUT.
    const hasBrowserUploadOrigin =
      config.NODE_ENV !== "production" || Boolean(config.S3_BROWSER_ORIGIN);
    const configured = hasStorageCredentials && hasBrowserUploadOrigin;
    this.storageUnavailableReason = !hasStorageCredentials
      ? `对象存储凭据尚未完整配置（缺少 ${missingCredentialVariables.join("、")}）。`
      : !hasBrowserUploadOrigin
        ? "对象存储浏览器直传 origin 尚未配置。"
        : null;
    this.store = configured
      ? new ObjectStore({
          ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
          region: config.S3_REGION,
          bucket: config.S3_BUCKET!,
          accessKeyId: config.S3_ACCESS_KEY_ID!,
          secretAccessKey: config.S3_SECRET_ACCESS_KEY!,
          forcePathStyle: config.S3_FORCE_PATH_STYLE,
          uploadIntegrityMode: config.S3_UPLOAD_INTEGRITY_MODE,
          signedUrlTtlSeconds: config.SIGNED_URL_TTL_SECONDS,
          relayDirectory: config.ATTACHMENT_RELAY_DIRECTORY,
        })
      : null;
  }

  capabilities() {
    return {
      fileUploads: {
        available: Boolean(this.store),
        maxBytes: this.config.ATTACHMENT_MAX_BYTES,
        ...(this.store
          ? {}
          : { unavailableReason: this.storageUnavailableReason ?? "文件对象存储不可用。" }),
        // File bytes are deliberately stored and downloaded as opaque binary;
        // legitimate work artefacts therefore do not need to match a brittle
        // front-end MIME whitelist.
        acceptsArbitraryFormats: true,
      },
      references: { url: true, text: true },
    };
  }

  private canManage(actor: AuthContext): boolean {
    return hasPermission(actor.grants, "evidence.view_management", {
      scopeKind: "organization",
    });
  }

  private async session(actor: AuthContext, sessionId: string) {
    const [session] = await this.db
      .select()
      .from(workSessions)
      .where(
        and(
          eq(workSessions.id, sessionId),
          eq(workSessions.organizationId, actor.organizationId),
          eq(workSessions.recordKind, "fact"),
          isNull(workSessions.deletedAt),
        ),
      )
      .limit(1);
    if (session) return { ...session, entityType: "work_session" as const };
    const [claim] = await this.db.select().from(reimbursementRequests).where(and(
      eq(reimbursementRequests.id, sessionId), eq(reimbursementRequests.organizationId, actor.organizationId),
    )).limit(1);
    if (!claim) throw new EvidenceNotFoundError("关联记录不存在。");
    return { id: claim.id, membershipId: claim.membershipId, approvalStatus: claim.status,
      entityType: "reimbursement" as const };
  }

  private async assertReimbursementEditable(actor: AuthContext, id: string) {
    const container = await this.session(actor, id);
    if (container.entityType === "reimbursement" && (container.membershipId !== actor.membershipId || container.approvalStatus !== "draft"))
      throw new EvidenceForbiddenError("报销凭证仅允许申请人在草稿阶段修改；提交后凭证冻结。");
  }

  private async canViewProjectEvidence(actor: AuthContext, sessionId: string): Promise<boolean> {
    if (
      hasPermission(actor.grants, "work.view_project_public", {
        scopeKind: "organization",
      })
    ) {
      return true;
    }
    const links = await this.db
      .select({ projectId: workSessionProjectLinks.projectId })
      .from(workSessionProjectLinks)
      .where(eq(workSessionProjectLinks.workSessionId, sessionId));
    return links.some(({ projectId }) =>
      hasPermission(actor.grants, "work.view_project_public", {
        scopeKind: "project",
        scopeId: projectId,
      }),
    );
  }

  private async canReviewSession(
    actor: AuthContext,
    sessionId: string,
    membershipId: string,
  ): Promise<boolean> {
    const grants = actor.grants.filter((grant) => grant.permission === "work.review");
    if (grants.some((grant) => grant.scopeKind === "organization")) return true;
    const orgUnitGrants = grants.filter(
      (grant) => grant.scopeKind === "org_unit" && grant.scopeId,
    );
    if (orgUnitGrants.length) {
      const [membership] = await this.db
        .select({ orgUnitId: orgMemberships.orgUnitId })
        .from(orgMemberships)
        .where(eq(orgMemberships.id, membershipId))
        .limit(1);
      if (
        membership?.orgUnitId &&
        orgUnitGrants.some((grant) => grant.scopeId === membership.orgUnitId)
      ) {
        return true;
      }
    }
    const projectIds = grants
      .filter((grant) => grant.scopeKind === "project" && grant.scopeId)
      .map((grant) => grant.scopeId!);
    if (!projectIds.length) return false;
    const links = await this.db
      .select({ projectId: workSessionProjectLinks.projectId })
      .from(workSessionProjectLinks)
      .where(eq(workSessionProjectLinks.workSessionId, sessionId));
    return links.some((link) => projectIds.includes(link.projectId));
  }

  private async assertVisible(actor: AuthContext, attachment: Attachment, sessionId: string) {
    const session = await this.session(actor, sessionId);
    if (session.membershipId === actor.membershipId) return;
    if (session.entityType === "reimbursement") {
      if (attachment.visibility !== "private" && session.approvalStatus !== "draft" &&
          hasPermission(actor.grants, "payroll.settle", { scopeKind: "organization" })) return;
      throw new EvidenceForbiddenError();
    }
    if (
      attachment.visibility !== "private" &&
      ["pending_review", "approved", "returned", "locked"].includes(session.approvalStatus) &&
      (await this.canReviewSession(actor, sessionId, session.membershipId))
    ) {
      return;
    }
    if (attachment.visibility === "management_only" && this.canManage(actor)) return;
    if (
      attachment.visibility === "project_visible" &&
      (await this.canViewProjectEvidence(actor, sessionId))
    ) {
      return;
    }
    throw new EvidenceForbiddenError();
  }

  async initiateFile(
    actor: AuthContext,
    sessionId: string,
    input: {
      originalName: string;
      mimeType: string;
      sizeBytes: number;
      sha256: string;
      visibility: EvidenceVisibility;
      note?: string | undefined;
    },
  ) {
    if (!this.store) {
      throw new EvidenceValidationError("对象存储尚未配置，暂时不能上传文件证据。");
    }
    const session = await this.session(actor, sessionId);
    await this.assertReimbursementEditable(actor, sessionId);
    if (session.membershipId !== actor.membershipId && !this.canManage(actor)) {
      throw new EvidenceForbiddenError("只能为自己的工时记录上传证据。");
    }
    if (input.sizeBytes > this.config.ATTACHMENT_MAX_BYTES) {
      throw new EvidenceValidationError(
        `文件不能超过 ${Math.floor(this.config.ATTACHMENT_MAX_BYTES / 1024 / 1024)} MB。`,
      );
    }
    const mimeType = normalizeMimeType(input.mimeType);
    const objectKey = `${actor.organizationId}/${actor.membershipId}/${randomUUID()}/${safeName(input.originalName)}`;
    const attachment = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(attachments)
        .values({
          organizationId: actor.organizationId,
          uploadedBy: actor.membershipId,
          kind: "file",
          objectKey,
          originalName: input.originalName,
          mimeType,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
          visibility: input.visibility,
          note: input.note,
          metadata: {
            declaredMimeType: mimeType,
            storageContentType: genericBinaryMimeType,
          },
        })
        .returning();
      if (!created) throw new EvidenceValidationError("无法创建上传任务。");
      await tx.insert(attachmentLinks).values({
        attachmentId: created.id,
        entityType: session.entityType,
        entityId: sessionId,
        createdBy: actor.membershipId,
      });
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "evidence.upload_initiated",
        entityType: "attachment",
        entityId: created.id,
        after: {
          sessionId,
          originalName: input.originalName,
          mimeType,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
          visibility: input.visibility,
        },
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "evidence.changed",
        entityType: session.entityType,
        entityId: sessionId,
        entityVersion: created.version,
        payload: { change: "upload_initiated" },
      });
      return created;
    });
    return {
      attachment,
      ...(await this.store.createUploadUrl(
        objectKey,
        mimeType,
        input.sizeBytes,
        input.sha256,
      )),
    };
  }

  async initiateReplacement(
    actor: AuthContext,
    attachmentId: string,
    input: {
      originalName: string;
      mimeType: string;
      sizeBytes: number;
      sha256: string;
      note?: string | undefined;
      reason: string;
    },
  ) {
    if (!this.store) throw new EvidenceValidationError("对象存储尚未配置，暂时不能替换文件证据。");
    if (input.sizeBytes > this.config.ATTACHMENT_MAX_BYTES) {
      throw new EvidenceValidationError(`文件不能超过 ${Math.floor(this.config.ATTACHMENT_MAX_BYTES / 1024 / 1024)} MB。`);
    }
    const mimeType = normalizeMimeType(input.mimeType);
    const row = await this.linkedAttachment(actor, attachmentId);
    await this.assertReimbursementEditable(actor, row.link.entityId);
    if (row.attachment.kind !== "file") throw new EvidenceValidationError("只有文件证据可以替换；链接和文本请新增一条证据。");
    if (row.attachment.uploadedBy !== actor.membershipId && !this.canManage(actor)) throw new EvidenceForbiddenError();
    const objectKey = `${actor.organizationId}/${actor.membershipId}/${randomUUID()}/${safeName(input.originalName)}`;
    const attachment = await this.db.transaction(async (tx) => {
      await tx.insert(attachmentVersions).values({
        attachmentId: row.attachment.id,
        version: row.attachment.version,
        snapshot: row.attachment,
        objectKey: row.attachment.objectKey,
        sha256: row.attachment.sha256,
        replacedBy: actor.membershipId,
        reason: input.reason,
      });
      const [updated] = await tx.update(attachments).set({
        status: "pending_upload",
        originalName: input.originalName,
        objectKey,
        mimeType,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
        note: input.note ?? row.attachment.note,
        metadata: {
          declaredMimeType: mimeType,
          storageContentType: genericBinaryMimeType,
        },
        uploadedBy: actor.membershipId,
        version: row.attachment.version + 1,
        updatedAt: new Date(),
      }).where(and(eq(attachments.id, attachmentId), eq(attachments.version, row.attachment.version))).returning();
      if (!updated) throw new EvidenceValidationError("证据刚刚被其他操作更新，请刷新后重试。");
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "evidence.replacement_initiated",
        entityType: "attachment",
        entityId: attachmentId,
        before: { version: row.attachment.version, sha256: row.attachment.sha256, objectKey: row.attachment.objectKey },
        after: { version: updated.version, sha256: input.sha256, sizeBytes: input.sizeBytes, reason: input.reason },
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "evidence.changed",
        entityType: row.link.entityType,
        entityId: row.link.entityId,
        entityVersion: updated.version,
        payload: { change: "replacement_initiated" },
      });
      return updated;
    });
    if (!attachment) throw new EvidenceValidationError("无法创建证据替换任务。");
    return { attachment, ...(await this.store.createUploadUrl(objectKey, mimeType, input.sizeBytes, input.sha256)) };
  }

  private async pendingFileUpload(actor: AuthContext, attachmentId: string) {
    const row = await this.linkedAttachment(actor, attachmentId);
    await this.assertReimbursementEditable(actor, row.link.entityId);
    if (row.attachment.uploadedBy !== actor.membershipId && !this.canManage(actor)) {
      throw new EvidenceForbiddenError();
    }
    const attachment = row.attachment;
    if (
      attachment.kind !== "file" ||
      !attachment.objectKey ||
      attachment.sizeBytes === null ||
      !attachment.sha256 ||
      !attachment.mimeType
    ) {
      throw new EvidenceValidationError("该证据没有可继续的文件上传任务。");
    }
    if (attachment.status === "available") {
      throw new EvidenceValidationError("该文件已经完成并通过完整性校验，无需重新上传。");
    }
    if (attachment.status === "quarantined") {
      throw new EvidenceValidationError("该文件未通过完整性校验，请使用“替换”重新提交并说明原因。");
    }
    if (attachment.status !== "pending_upload" && attachment.status !== "upload_failed") {
      throw new EvidenceValidationError("该文件当前不能继续上传。");
    }
    return {
      attachment,
      objectKey: attachment.objectKey,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256,
    };
  }

  async stagedUpload(actor: AuthContext, id: string, version: number,
    action: { type: "progress" } | { type: "append"; offset: number; body: Readable } | { type: "publish" }) {
    if (!this.stage || !this.store) throw new EvidenceValidationError("分段上传暂不可用。");
    const { attachment, objectKey, sizeBytes, sha256, mimeType } = await this.pendingFileUpload(actor, id);
    if (attachment.version !== version || attachment.status !== "pending_upload" || sizeBytes > this.config.ATTACHMENT_MAX_BYTES) {
      throw new EvidenceValidationError("上传任务已变化，请刷新后重试。");
    }
    if (action.type === "progress") return { offset: await this.stage.offset(objectKey) };
    if (action.type === "append") return { offset: await this.stage.append(objectKey, sizeBytes, action.offset, action.body) };
    const store = this.store;
    const uploaded = await this.stage.publish(objectKey, sizeBytes, sha256,
      (path) => store.putFile(objectKey, mimeType, sizeBytes, sha256, path));
    if (!uploaded) await store.verify(objectKey, sizeBytes, sha256);
    return { offset: sizeBytes };
  }

  async relayFileUpload(actor: AuthContext, attachmentId: string, version: number, contentLength: string | undefined, body: Readable) {
    if (!this.store) throw new EvidenceValidationError("对象存储尚未配置。");
    const { attachment, objectKey, mimeType, sizeBytes, sha256 } = await this.pendingFileUpload(actor, attachmentId);
    if (attachment.version !== version || attachment.status !== "pending_upload") {
      throw new EvidenceValidationError("上传任务已变化，请刷新后重试。");
    }
    if (sizeBytes > this.config.ATTACHMENT_MAX_BYTES || (contentLength !== undefined && Number(contentLength) !== sizeBytes)) {
      throw new EvidenceValidationError("上传文件大小与登记信息不一致或超过单件上限。");
    }
    await this.store.receiveUpload(objectKey, mimeType, sizeBytes, sha256, body);
  }

  async renewFileUploadUrl(actor: AuthContext, attachmentId: string) {
    if (!this.store) {
      throw new EvidenceValidationError("对象存储尚未配置，暂时不能继续上传文件证据。");
    }
    const { attachment } = await this.pendingFileUpload(actor, attachmentId);
    const [updated] = await this.db
      .update(attachments)
      .set({ status: "pending_upload", updatedAt: new Date() })
      .where(and(eq(attachments.id, attachmentId), eq(attachments.version, attachment.version), eq(attachments.status, attachment.status), isNull(attachments.deletedAt)))
      .returning();
    if (!updated) throw new EvidenceValidationError("文件状态已变化，请刷新证据列表后重试。");
    await this.db.insert(auditLogs).values({
      organizationId: actor.organizationId,
      actorMembershipId: actor.membershipId,
      action: "evidence.upload_url_renewed",
      entityType: "attachment",
      entityId: attachmentId,
      after: { version: updated.version, sha256: updated.sha256 },
    });
    return {
      attachment: updated,
      ...(await this.store.createUploadUrl(
        updated.objectKey!,
        updated.mimeType!,
        updated.sizeBytes!,
        updated.sha256!,
      )),
    };
  }

  private async linkedAttachment(actor: AuthContext, attachmentId: string) {
    const [row] = await this.db
      .select({ attachment: attachments, link: attachmentLinks })
      .from(attachments)
      .innerJoin(attachmentLinks, eq(attachmentLinks.attachmentId, attachments.id))
      .where(
        and(
          eq(attachments.id, attachmentId),
          eq(attachments.organizationId, actor.organizationId),
          inArray(attachmentLinks.entityType, ["work_session", "reimbursement"]),
          isNull(attachments.deletedAt),
        ),
      )
      .limit(1);
    if (!row) throw new EvidenceNotFoundError();
    return row;
  }

  async completeFile(actor: AuthContext, attachmentId: string) {
    if (!this.store) throw new EvidenceValidationError("对象存储尚未配置。");
    const row = await this.linkedAttachment(actor, attachmentId);
    await this.assertReimbursementEditable(actor, row.link.entityId);
    if (row.attachment.uploadedBy !== actor.membershipId && !this.canManage(actor)) {
      throw new EvidenceForbiddenError();
    }
    const attachment = row.attachment;
    if (
      attachment.kind !== "file" ||
      !attachment.objectKey ||
      attachment.sizeBytes === null ||
      !attachment.sha256
    ) {
      throw new EvidenceValidationError("该证据不是待完成的文件上传。");
    }
    if (attachment.status === "available") return { attachment };
    if (attachment.status !== "pending_upload") {
      throw new EvidenceValidationError("文件尚未通过核验，不能完成提交；请重新选择文件或替换此证据。");
    }
    try {
      await this.store.verify(attachment.objectKey, attachment.sizeBytes, attachment.sha256);
    } catch (error) {
      // A verified checksum/size mismatch is a genuine integrity failure and
      // must be quarantined. A transient S3 failure (including an object that
      // has not become visible yet) is not evidence corruption: retain
      // pending_upload so the browser can retry completion or renew its
      // signed URL safely.
      if (error instanceof EvidenceValidationError) {
        await this.db
          .update(attachments)
          .set({ status: "quarantined", updatedAt: new Date() })
          .where(and(eq(attachments.id, attachmentId), eq(attachments.version, attachment.version), eq(attachments.status, "pending_upload"), isNull(attachments.deletedAt)));
      }
      throw error;
    }
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(attachments)
        .set({ status: "available", updatedAt: new Date() })
        .where(and(eq(attachments.id, attachmentId), eq(attachments.version, attachment.version), eq(attachments.status, "pending_upload"), isNull(attachments.deletedAt)))
        .returning();
      if (!updated) {
        // Another device may have completed the same upload during verification.
        // Return its committed status instead of our stale pending snapshot, and
        // do not emit another completion audit/event for that upload.
        const [latest] = await tx.select().from(attachments).where(and(eq(attachments.id, attachmentId), eq(attachments.organizationId, actor.organizationId), isNull(attachments.deletedAt))).limit(1);
        if (!latest || latest.version !== attachment.version || latest.status !== "available") {
          throw new EvidenceValidationError("文件核验状态已变化，请刷新证据列表后重试。");
        }
        return { attachment: latest };
      }
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "evidence.upload_completed",
        entityType: "attachment",
        entityId: attachmentId,
        after: { sha256: attachment.sha256, sizeBytes: attachment.sizeBytes },
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "evidence.changed",
        entityType: row.link.entityType,
        entityId: row.link.entityId,
        entityVersion: updated.version,
        payload: { change: "upload_completed" },
      });
      return { attachment: updated };
    });
  }

  async createReference(
    actor: AuthContext,
    sessionId: string,
    input: {
      kind: "url" | "text";
      externalUrl?: string | undefined;
      textContent?: string | undefined;
      visibility: EvidenceVisibility;
      note?: string | undefined;
    },
  ) {
    const session = await this.session(actor, sessionId);
    await this.assertReimbursementEditable(actor, sessionId);
    if (session.membershipId !== actor.membershipId && !this.canManage(actor)) {
      throw new EvidenceForbiddenError("只能为自己的工时记录添加证据。");
    }
    const attachment = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(attachments)
        .values({
          organizationId: actor.organizationId,
          uploadedBy: actor.membershipId,
          kind: input.kind,
          status: "available",
          externalUrl: input.externalUrl,
          textContent: input.textContent,
          visibility: input.visibility,
          note: input.note,
        })
        .returning();
      if (!created) throw new EvidenceValidationError("无法创建证据。");
      await tx.insert(attachmentLinks).values({
        attachmentId: created.id,
        entityType: session.entityType,
        entityId: sessionId,
        createdBy: actor.membershipId,
      });
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "evidence.reference_created",
        entityType: "attachment",
        entityId: created.id,
        after: { sessionId, kind: input.kind, visibility: input.visibility },
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "evidence.changed",
        entityType: session.entityType,
        entityId: sessionId,
        entityVersion: created.version,
        payload: { change: "reference_created" },
      });
      return created;
    });
    return { attachment };
  }

  async listForSession(actor: AuthContext, sessionId: string) {
    await this.session(actor, sessionId);
    const rows = await this.db
      .select({ attachment: attachments })
      .from(attachmentLinks)
      .innerJoin(attachments, eq(attachments.id, attachmentLinks.attachmentId))
      .where(
        and(
          inArray(attachmentLinks.entityType, ["work_session", "reimbursement"]),
          eq(attachmentLinks.entityId, sessionId),
          eq(attachments.organizationId, actor.organizationId),
          isNull(attachments.deletedAt),
        ),
      );
    const visible: Attachment[] = [];
    for (const row of rows) {
      try {
        await this.assertVisible(actor, row.attachment, sessionId);
        visible.push(row.attachment);
      } catch (error) {
        if (!(error instanceof EvidenceForbiddenError)) throw error;
      }
    }
    return visible.map((attachment) => ({
      id: attachment.id,
      organizationId: attachment.organizationId,
      uploadedBy: attachment.uploadedBy,
      kind: attachment.kind,
      status: attachment.status,
      originalName: attachment.originalName,
      externalUrl: attachment.externalUrl,
      ...(attachment.kind === "text" ? { textContent: attachment.textContent } : {}),
      mimeType: attachment.mimeType,
      previewMimeType: previewMimeType(attachment.mimeType, attachment.originalName),
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256,
      visibility: attachment.visibility,
      note: attachment.note,
      metadata: attachment.metadata,
      version: attachment.version,
      uploadedAt: attachment.uploadedAt,
      createdAt: attachment.createdAt,
      updatedAt: attachment.updatedAt,
    }));
  }

  async download(actor: AuthContext, attachmentId: string) {
    return this.access(actor, attachmentId, "download");
  }

  async textContent(actor: AuthContext, attachmentId: string) {
    const row = await this.linkedAttachment(actor, attachmentId);
    await this.assertVisible(actor, row.attachment, row.link.entityId);
    const type = previewMimeType(row.attachment.mimeType, row.attachment.originalName);
    if (row.attachment.status !== "available" || !row.attachment.objectKey || !this.store ||
        !type || !["text/plain", "text/markdown", "text/csv", "application/json"].includes(type))
      throw new EvidenceValidationError("该文件不能作为纯文本预览。");
    return this.store.readText(row.attachment.objectKey);
  }

  async access(
    actor: AuthContext,
    attachmentId: string,
    mode: "preview" | "download",
  ) {
    const row = await this.linkedAttachment(actor, attachmentId);
    await this.assertVisible(actor, row.attachment, row.link.entityId);
    if (row.attachment.status !== "available") {
      throw new EvidenceValidationError("文件尚未通过完整性校验。");
    }
    if (
      row.attachment.kind !== "file" ||
      !row.attachment.objectKey ||
      !this.store
    ) {
      throw new EvidenceValidationError("该证据没有可下载文件。");
    }
    return {
      ...(await this.store.createAccessUrl(
        row.attachment.objectKey,
        row.attachment.originalName,
        row.attachment.mimeType,
        mode,
      )),
      sha256: row.attachment.sha256,
      originalName: row.attachment.originalName,
    };
  }

  async listVersions(actor: AuthContext, attachmentId: string) {
    const row = await this.linkedAttachment(actor, attachmentId);
    await this.assertVisible(actor, row.attachment, row.link.entityId);
    return this.db.select({
      version: attachmentVersions.version,
      sha256: attachmentVersions.sha256,
      reason: attachmentVersions.reason,
      replacedBy: attachmentVersions.replacedBy,
      createdAt: attachmentVersions.createdAt,
    }).from(attachmentVersions).where(eq(attachmentVersions.attachmentId, attachmentId)).orderBy(attachmentVersions.version);
  }

  async update(
    actor: AuthContext,
    attachmentId: string,
    input: {
      expectedVersion: number;
      visibility?: EvidenceVisibility | undefined;
      note?: string | null | undefined;
      externalUrl?: string | undefined;
      textContent?: string | undefined;
    },
  ) {
    const row = await this.linkedAttachment(actor, attachmentId);
    await this.assertReimbursementEditable(actor, row.link.entityId);
    if (
      row.attachment.uploadedBy !== actor.membershipId &&
      !this.canManage(actor)
    ) {
      throw new EvidenceForbiddenError();
    }
    if (row.attachment.version !== input.expectedVersion) {
      throw new EvidenceValidationError(
        "证据刚刚被其他设备更新，请刷新后重新编辑。",
      );
    }
    if (input.externalUrl !== undefined && row.attachment.kind !== "url") {
      throw new EvidenceValidationError("只有链接证据可以修改链接地址。");
    }
    if (input.textContent !== undefined && row.attachment.kind !== "text") {
      throw new EvidenceValidationError("只有文字证据可以修改文字内容。");
    }
    return this.db.transaction(async (tx) => {
      await tx.insert(attachmentVersions).values({
        attachmentId,
        version: row.attachment.version,
        snapshot: row.attachment,
        objectKey: row.attachment.objectKey,
        sha256: row.attachment.sha256,
        replacedBy: actor.membershipId,
        reason: "在工作记录编辑器中修改证据信息",
      });
      const [updated] = await tx
        .update(attachments)
        .set({
          visibility: input.visibility,
          note:
            input.note === undefined
              ? undefined
              : input.note?.trim() || null,
          externalUrl:
            input.externalUrl === undefined
              ? undefined
              : input.externalUrl.trim(),
          textContent:
            input.textContent === undefined
              ? undefined
              : input.textContent.trim(),
          version: row.attachment.version + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(attachments.id, attachmentId),
            eq(attachments.version, input.expectedVersion),
            isNull(attachments.deletedAt),
          ),
        )
        .returning();
      if (!updated) {
        throw new EvidenceValidationError(
          "证据刚刚被其他设备更新，请刷新后重新编辑。",
        );
      }
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "evidence.updated",
        entityType: "attachment",
        entityId: attachmentId,
        before: {
          version: row.attachment.version,
          visibility: row.attachment.visibility,
          note: row.attachment.note,
        },
        after: {
          version: updated.version,
          visibility: updated.visibility,
          note: updated.note,
        },
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "evidence.changed",
        entityType: row.link.entityType,
        entityId: row.link.entityId,
        entityVersion: updated.version,
        payload: { change: "updated", attachmentId },
      });
      return updated;
    });
  }

  async remove(actor: AuthContext, attachmentId: string, reason: string) {
    const row = await this.linkedAttachment(actor, attachmentId);
    await this.assertReimbursementEditable(actor, row.link.entityId);
    if (row.attachment.uploadedBy !== actor.membershipId && !this.canManage(actor)) throw new EvidenceForbiddenError();
    await this.db.transaction(async (tx) => {
      const [removed] = await tx.update(attachments).set({
        status: "deleted",
        deletedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(eq(attachments.id, attachmentId), isNull(attachments.deletedAt))).returning();
      if (!removed) throw new EvidenceNotFoundError();
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "evidence.deleted",
        entityType: "attachment",
        entityId: attachmentId,
        before: { version: row.attachment.version, sha256: row.attachment.sha256 },
        reason,
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "evidence.changed",
        entityType: row.link.entityType,
        entityId: row.link.entityId,
        entityVersion: removed.version,
        payload: { change: "deleted" },
      });
    });
    return { deleted: true };
  }
}
