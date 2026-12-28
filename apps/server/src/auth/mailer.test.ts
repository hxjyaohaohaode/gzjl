import { describe, expect, it, vi } from "vitest";

import type { ServerConfig } from "../config.js";
import { AuthDeliveryUnavailableError, AuthMailer } from "./mailer.js";

const baseConfig: ServerConfig = {
  NODE_ENV: "test",
  HOST: "127.0.0.1",
  PORT: 3_000,
  WEB_ORIGIN: "http://localhost:5173",
  PUBLIC_APP_URL: "http://localhost:5173",
  WEB_DIST_DIR: "apps/web/dist",
  LOG_LEVEL: "silent",
  SESSION_SECRET: "test-secret-that-is-at-least-thirty-two-bytes",
  SESSION_TTL_SECONDS: 2_592_000,
  PASSWORD_RESET_TTL_SECONDS: 3_600,
  CREDENTIAL_VERIFICATION_TTL_SECONDS: 86_400,
  DATABASE_URL: "postgresql://test:test@localhost:5432/test",
  DATABASE_POOL_MAX: 1,
  DATABASE_SSL: false,
  AI_ENABLED: false,
  ZHIPU_API_BASE_URL: "https://open.bigmodel.cn/api/paas/v4",
  ZHIPU_MODEL: "glm-4.7-flash",
  AI_REQUEST_TIMEOUT_MS: 60_000,
  AI_MAX_RETRIES: 2,
  S3_REGION: "auto",
  S3_FORCE_PATH_STYLE: false,
  S3_UPLOAD_INTEGRITY_MODE: "download_sha256",
  SIGNED_URL_TTL_SECONDS: 900,
  ATTACHMENT_MAX_BYTES: 20 * 1024 * 1024,
  SMTP_PORT: 587,
  SMTP_SECURE: false,
  SMS_PROVIDER: "disabled",
};

describe("credential-delivery configuration", () => {
  it("builds manual invitation and reset capabilities with tokens in URL fragments", () => {
    const mailer = new AuthMailer({
      ...baseConfig,
      PUBLIC_APP_URL: "https://work.example.test/base-path/",
    });

    for (const url of [
      mailer.invitationUrl("manual-invite-token"),
      mailer.passwordResetUrl("manual-reset-token"),
    ]) {
      const parsed = new URL(url);
      expect(parsed.search).toBe("");
      expect(parsed.hash).toMatch(/^#token=/);
      expect(parsed.hash).not.toContain("?");
    }
    expect(new URL(mailer.invitationUrl("manual-invite-token")).pathname).toBe(
      "/invite",
    );
    expect(
      new URL(mailer.passwordResetUrl("manual-reset-token")).pathname,
    ).toBe("/reset-password");
  });

  it("rejects an absent channel before an invitation creates a pending account", () => {
    const mailer = new AuthMailer(baseConfig);

    expect(() => mailer.assertDeliveryConfigured("email")).toThrow(
      AuthDeliveryUnavailableError,
    );
    expect(() => mailer.assertDeliveryConfigured("phone")).toThrow(
      AuthDeliveryUnavailableError,
    );
    expect(mailer.isDeliveryConfigured("email")).toBe(false);
    expect(mailer.isDeliveryConfigured("phone")).toBe(false);
  });

  it("accepts complete SMTP or Twilio configuration but rejects half SMTP credentials", () => {
    expect(
      () =>
        new AuthMailer({
          ...baseConfig,
          SMTP_HOST: "smtp.example.test",
          SMTP_FROM: "noreply@example.test",
        }).assertDeliveryConfigured("email"),
    ).not.toThrow();
    expect(
      () =>
        new AuthMailer({
          ...baseConfig,
          SMTP_HOST: "smtp.example.test",
          SMTP_FROM: "noreply@example.test",
          SMTP_USER: "only-a-user",
        }).assertDeliveryConfigured("email"),
    ).toThrow(AuthDeliveryUnavailableError);
    expect(
      () =>
        new AuthMailer({
          ...baseConfig,
          SMS_PROVIDER: "twilio",
          TWILIO_ACCOUNT_SID: "test-account",
          TWILIO_AUTH_TOKEN: "test-token",
          TWILIO_FROM: "+8613812345678",
        }).assertDeliveryConfigured("phone"),
    ).not.toThrow();
    expect(
      new AuthMailer({
        ...baseConfig,
        SMTP_HOST: "smtp.example.test",
        SMTP_FROM: "noreply@example.test",
      }).isDeliveryConfigured("email"),
    ).toBe(true);
  });
});

it("uses the scoped Aliyun PNVS reset template, rejects provider failures and never sends a link through PNVS", async () => {
  const mailer = new AuthMailer({ ...baseConfig, SMS_PROVIDER: "aliyun", ALIYUN_SMS_ACCESS_KEY_ID: "test-id-only",
    ALIYUN_SMS_ACCESS_KEY_SECRET: "fictional-secret-only", ALIYUN_SMS_SIGN_NAME: "测试签名" });
  expect(mailer.canSendRecoveryCode("phone")).toBe(true);
  expect(mailer.isDeliveryConfigured("phone")).toBe(false);
  const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ Code: "OK", Success: true }))
    .mockResolvedValueOnce(Response.json({ Code: "Denied", Success: false }));
  vi.stubGlobal("fetch", mock);
  try {
    const request = { identifier: "+8613812345678", code: "005678", expiresAt: new Date(Date.now() + 300000) };
    await mailer.sendPasswordResetCode(request);
    const [url, options] = mock.mock.calls[0]!;
    expect(url).toBe("https://dypnsapi.aliyuncs.com/");
    const body = new URLSearchParams(String(options?.body));
    expect(body.get("TemplateCode")).toBe("100003");
    expect(body.get("PhoneNumber")).toBe("13812345678");
    expect(JSON.parse(body.get("TemplateParam")!)).toEqual({ code: request.code, min: "5" });
    expect(new Headers(options?.headers).get("authorization")).toMatch(/^ACS3-HMAC-SHA256 /);
    await expect(mailer.sendPasswordResetCode(request)).rejects.toThrow("SMS delivery not accepted");
  } finally { vi.unstubAllGlobals(); }
});
