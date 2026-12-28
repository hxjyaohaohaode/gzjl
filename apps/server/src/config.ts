import { z } from "zod";
import { aiProtocolSchema } from "@workbench/shared";

const booleanString = z.stringbool();

const serverConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3_000),
  WEB_ORIGIN: z.url().default("http://localhost:5173"),
  PUBLIC_APP_URL: z.url().default("http://localhost:5173"),
  // The `@workbench/server` start script runs from apps/server. The built PWA
  // package is its sibling, so this is intentionally package-relative.
  WEB_DIST_DIR: z.string().min(1).default("../web/dist"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  SESSION_SECRET: z.string().min(32),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(2_592_000),
  PASSWORD_RESET_TTL_SECONDS: z.coerce.number().int().min(300).max(86_400).default(3_600),
  /**
   * A verification link proves control of a newly bound email address or
   * phone number. Keep this separate from password-reset lifetime so a short
   * recovery policy does not make normal contact binding needlessly fragile.
   */
  CREDENTIAL_VERIFICATION_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .max(7 * 86_400)
    .default(86_400),
  SETUP_TOKEN: z.string().min(32).optional(),
  DATABASE_URL: z.url(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  DATABASE_SSL: booleanString.default(false),
  AI_ENABLED: booleanString.default(false),
  AI_API_KEY: z.string().min(1).optional(),
  AI_API_BASE_URL: z.url().optional(),
  AI_MODEL: z.string().min(1).optional(),
  AI_API_PROTOCOL: aiProtocolSchema.optional(),
  ZHIPU_API_KEY: z.string().min(1).optional(),
  ZHIPU_API_BASE_URL: z.url().optional(),
  ZHIPU_MODEL: z.string().min(1).optional(),
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(300_000).default(60_000),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().pipe(z.int32().min(128)).optional(),
  AI_MAX_RETRIES: z.coerce.number().int().min(1).max(5).default(2),
  /**
   * Dedicated envelope key for organization-owned AI keys. This must be the
   * same value on the web/API service and the background worker; it is never
   * returned by an API or written to the database.
   */
  AI_CONFIG_ENCRYPTION_KEY: z.string().min(32).optional(),
  S3_ENDPOINT: z.url().optional(),
  /**
   * Exact origin used by the browser's pre-signed direct PUT requests. It is
   * separate from an SDK endpoint because virtual-hosted S3 URLs can use a
   * bucket subdomain that differs from the signing endpoint.
   */
  S3_BROWSER_ORIGIN: z.url().optional(),
  S3_REGION: z.string().min(1).default("auto"),
  S3_BUCKET: z.string().min(1).optional(),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  S3_FORCE_PATH_STYLE: booleanString.default(false),
  // A dedicated private, disk-backed directory enables same-origin resumable uploads.
  ATTACHMENT_RELAY_DIRECTORY: z.string().min(1).optional(),
  S3_UPLOAD_INTEGRITY_MODE: z
    .enum(["provider_checksum", "download_sha256"])
    .default("download_sha256"),
  SIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3_600).default(900),
  // Single-part presigned S3 PUT supports up to 5 GiB. Deployments may set a
  // lower organization-wide ceiling for cost and device constraints; the
  // default is deliberately practical for document, image, audio and short
  // video evidence while attachment count itself is not capped.
  ATTACHMENT_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .max(5 * 1024 * 1024 * 1024)
    .default(100 * 1024 * 1024),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  SMTP_SECURE: booleanString.default(false),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_FROM: z.email().optional(),
  SMS_PROVIDER: z.enum(["disabled", "twilio", "aliyun"]).default("disabled"),
  ALIYUN_SMS_ACCESS_KEY_ID: z.string().trim().min(10).optional(),
  ALIYUN_SMS_ACCESS_KEY_SECRET: z.string().min(16).optional(),
  ALIYUN_SMS_SIGN_NAME: z.string().trim().min(2).max(40).optional(),
  TWILIO_ACCOUNT_SID: z.string().min(1).optional(),
  TWILIO_AUTH_TOKEN: z.string().min(1).optional(),
  TWILIO_FROM: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(),
  VAPID_PUBLIC_KEY: z
    .string()
    .regex(/^[A-Za-z0-9_-]{80,100}$/)
    .optional(),
  PUSH_SUBSCRIPTION_ENCRYPTION_KEY: z.string().min(32).optional(),
}).superRefine((value, context) => {
  if (value.VAPID_PUBLIC_KEY && !value.PUSH_SUBSCRIPTION_ENCRYPTION_KEY) {
    context.addIssue({
      code: "custom",
      path: ["VAPID_PUBLIC_KEY"],
      message:
        "配置 VAPID_PUBLIC_KEY 时必须同时配置 PUSH_SUBSCRIPTION_ENCRYPTION_KEY。",
    });
  }
  if (value.NODE_ENV !== "production") return;

  const assertPublicHttps = (
    key: "WEB_ORIGIN" | "PUBLIC_APP_URL" | "ZHIPU_API_BASE_URL" | "AI_API_BASE_URL",
  ) => {
    if (!value[key]) return;
    const url = new URL(value[key]);
    if (url.protocol !== "https:" || url.username || url.password) {
      context.addIssue({
        code: "custom",
        path: [key],
        message: `${key} 在生产环境必须是不含账号信息的 HTTPS 地址。`,
      });
    }
  };
  assertPublicHttps("WEB_ORIGIN");
  assertPublicHttps("PUBLIC_APP_URL");
  assertPublicHttps("ZHIPU_API_BASE_URL");
  assertPublicHttps("AI_API_BASE_URL");
  if (value.S3_BROWSER_ORIGIN) {
    const url = new URL(value.S3_BROWSER_ORIGIN);
    if (url.protocol !== "https:" || url.username || url.password) {
      context.addIssue({
        code: "custom",
        path: ["S3_BROWSER_ORIGIN"],
        message:
          "S3_BROWSER_ORIGIN 在生产环境必须是不含账号信息的 HTTPS origin。",
      });
    }
    if (url.pathname !== "/" || url.search || url.hash) {
      context.addIssue({
        code: "custom",
        path: ["S3_BROWSER_ORIGIN"],
        message:
          "S3_BROWSER_ORIGIN 必须只包含预签名直传地址的 origin，不能包含路径、查询参数或 fragment。",
      });
    }
  }

  // This deployment serves the PWA and API together. Keeping the trusted
  // CORS/WebSocket origin identical to the URL placed in invitations and
  // password-reset messages prevents a mixed-origin deployment from silently
  // breaking strict cookies or weakening socket-origin verification.
  if (
    new URL(value.WEB_ORIGIN).origin !== new URL(value.PUBLIC_APP_URL).origin
  ) {
    context.addIssue({
      code: "custom",
      path: ["PUBLIC_APP_URL"],
      message:
        "生产环境的 PUBLIC_APP_URL 必须与 WEB_ORIGIN 使用同一 origin。",
    });
  }
});

export type ServerConfig = z.infer<typeof serverConfigSchema>;

export function loadServerConfig(
  environment: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  return serverConfigSchema.parse(environment);
}
