import { createHash, createHmac, randomUUID } from "node:crypto";
import type { ServerConfig } from "../config.js";

const endpoint = "dypnsapi.aliyuncs.com";
const algorithm = "ACS3-HMAC-SHA256";
const digest = (data: string) => createHash("sha256").update(data).digest("hex");

export function hasSmsRecovery(config: ServerConfig): boolean {
  return Boolean(config.SMS_PROVIDER === "aliyun" && config.ALIYUN_SMS_ACCESS_KEY_ID &&
    config.ALIYUN_SMS_ACCESS_KEY_SECRET && config.ALIYUN_SMS_SIGN_NAME);
}

// PNVS accepts a pre-generated code. Keep the proof, expiry and attempt counter
// in our existing atomic recovery transaction. Never place the code in a URL.
export async function sendAliyunResetCode(
  config: ServerConfig, identifier: string, code: string, expiresAt: Date,
) {
  const ttl = Math.ceil((expiresAt.getTime() - Date.now()) / 1000);
  if (!hasSmsRecovery(config) || !/^\+861[3-9]\d{9}$/.test(identifier) ||
    !/^\d{6}$/.test(code) || ttl < 1 || ttl > 600) throw new Error("Invalid SMS recovery request");
  const body = new URLSearchParams({
    PhoneNumber: identifier.slice(3), CountryCode: "86",
    SignName: config.ALIYUN_SMS_SIGN_NAME!, TemplateCode: "100003",
    TemplateParam: JSON.stringify({ code, min: String(Math.ceil(ttl / 60)) }),
    ValidTime: String(ttl), Interval: "60", ReturnVerifyCode: "false", AutoRetry: "0",
  }).toString();
  const payload = digest(body);
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    host: endpoint,
    "x-acs-action": "SendSmsVerifyCode",
    "x-acs-content-sha256": payload,
    "x-acs-date": new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    "x-acs-signature-nonce": randomUUID(),
    "x-acs-version": "2017-05-25",
  };
  const signed = Object.keys(headers).join(";");
  const lines = Object.entries(headers).map(([k, v]) => k + ":" + v + "\n").join("");
  const canonical = ["POST", "/", "", lines, signed, payload].join("\n");
  const signature = createHmac("sha256", config.ALIYUN_SMS_ACCESS_KEY_SECRET!)
    .update(algorithm + "\n" + digest(canonical)).digest("hex");
  const authorization = algorithm + " Credential=" + config.ALIYUN_SMS_ACCESS_KEY_ID +
    ",SignedHeaders=" + signed + ",Signature=" + signature;
  const response = await fetch("https://" + endpoint + "/", {
    method: "POST", redirect: "error", headers: { ...headers, authorization }, body,
    signal: AbortSignal.timeout(8000),
  });
  const result = await response.json() as { Code?: string; Success?: boolean };
  if (!response.ok || result.Code !== "OK" || result.Success === false) {
    throw new Error("SMS delivery not accepted");
  }
}
