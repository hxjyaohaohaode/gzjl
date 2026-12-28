// Explicit, opt-in synthetic provider contract test. No database, email or real materials.
import { aiGenerationOptionsSchema, requestAiChatCompletion } from "@workbench/shared";
import { reviewInstruction, validateReading } from "../src/review/engine.js";
const id = "fc362319-a609-4762-b20e-31c93c7438e4";
const claim = "复测搜索表单，空输入提示已正常显示。";
const materials = [
  {
    id,
    source: "虚构测试文件",
    version: 1,
    weak: false,
    fingerprint: "synthetic",
    parts: [{ at: "p1", text: "搜索表单回归通过。空输入提示已正常显示。" }],
  },
];
if (!process.env.AI_API_KEY) throw new Error("需要隔离的测试凭据");
const result = await requestAiChatCompletion(
  {
    apiKey: process.env.AI_API_KEY,
    model: "deepseek-v4-flash",
    generationOptions: aiGenerationOptionsSchema.parse({
      requestTimeoutMs: 60000,
      responseFormat: "json_object",
      maxAttempts: 1,
    }),
    baseUrl: "https://api.aa.com.cn/api/v1",
    maxOutputTokens: 1400,
  },
  [
    { role: "system", content: reviewInstruction },
    { role: "user", content: JSON.stringify({ claim, materials, requireResult: true, facts: { seconds: 900 } }) },
  ],
);
const verified = validateReading(result.content, materials, claim);
console.log({ decision: verified.decision, verified: verified.checks.length, usage: result.usage });
