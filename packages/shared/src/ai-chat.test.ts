import { expect,it } from "vitest";
import { chatMode, chatProvider, chatWindow } from "./ai-chat.js";
import { aiGenerationOptionsSchema } from "./ai-provider.js";

const provider = {baseUrl:"https://provider.example/v1",apiKey:"test-only",model:"deepseek-v4.1-flash-1214",maxOutputTokens:262144,
  generationOptions:aiGenerationOptionsSchema.parse({extraBody:{thinking:{type:"enabled"},reasoning_effort:"max"}})};
it("keeps the full context available without using the same thinking settings for every chat",()=>{
  expect(chatWindow(provider.model,2_000_000)).toBe(1_000_000);
  expect(chatWindow(provider.model,50000)).toBe(50000);
  const basic=chatProvider(provider,undefined,chatMode("下一步做什么？"));
  expect(basic.generationOptions.extraBody).toEqual({thinking:{type:"disabled"}});
  expect(basic.maxOutputTokens).toBe(8192);
  expect(chatProvider(provider,undefined,chatMode("我的工作时间合理吗")).generationOptions.extraBody.reasoning_effort).toBe("high");
  expect(chatProvider(provider,"max","brief").generationOptions.extraBody.reasoning_effort).toBe("max");
  expect(chatProvider(provider,undefined,chatMode("逐条对比这半年所有工时"))).toBe(provider);
  expect(provider.generationOptions.extraBody).toEqual({thinking:{type:"enabled"},reasoning_effort:"max"});
  expect(chatProvider({...provider,model:"unknown"},undefined,"brief").generationOptions.extraBody).toEqual(provider.generationOptions.extraBody);
});
