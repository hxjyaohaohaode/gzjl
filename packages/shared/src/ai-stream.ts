import type { AiProtocol } from "./ai-provider.js";

/** Parse SSE records, including CRLF and UTF-8 characters split between packets.
 * No provider-specific reasoning, tools or error payloads are sent to the UI. */
export async function readCompletionStream(
  response: Response,
  protocol: AiProtocol,
  publish: (accumulated: string) => Promise<void>,
  outputBudget = 0,
) {
  // SSE overhead is often hundreds of bytes per generated token. Keep an
  // independent bound on the answer and any individual event as well.
  const limit = Math.max(16_777_216, Math.min(536_870_912, outputBudget * 1024));
  const reader = response.body?.getReader();
  if (!reader) throw new SyntaxError("empty stream");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "",
    accumulated = "",
    id: string | undefined,
    stop: string | undefined;
  let input: number | undefined, output: number | undefined;
  const usageDetails: Record<string, unknown> = {};
  let ended = false,
    bytes = 0,
    finalResponse: unknown;
  async function consume(record: string) {
    const data = record
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) return;
    if (data === "[DONE]") {
      ended = true;
      return;
    }
    const event = JSON.parse(data);
    if (event.error || event.type === "error" || event.type === "response.failed")
      throw new SyntaxError("stream error");
    let delta: unknown;
    if (protocol === "openai_compatible") {
      const choice = event.choices?.find((item: { index?: number }) => (item.index ?? 0) === 0);
      id ??= event.id;
      delta = choice?.delta?.content;
      stop ??= choice?.finish_reason;
      // Some compatible gateways stream provisional zeroes before the
      // final usage frame. The final totals supersede earlier snapshots.
      if (event.usage) {
        input = event.usage.prompt_tokens ?? input;
        output = event.usage.completion_tokens ?? output;
        for (const key of ["completion_tokens_details", "prompt_tokens_details", "prompt_cache_hit_tokens", "reasoning_tokens"])
          if (event.usage[key] != null) usageDetails[key] = event.usage[key];
      }
    } else if (protocol === "anthropic") {
      if (event.type === "message_start") {
        id = event.message?.id;
        input = event.message?.usage?.input_tokens;
      }
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta") delta = event.delta.text;
      if (event.type === "message_delta") {
        stop = event.delta?.stop_reason;
        output = event.usage?.output_tokens;
      }
      if (event.type === "message_stop") ended = true;
    } else {
      if (event.type === "response.output_text.delta") delta = event.delta;
      if (event.type === "response.completed" || event.type === "response.incomplete") {
        finalResponse = event.response;
        ended = true;
      }
    }
    if (typeof delta === "string" && delta) {
      if (accumulated.length + delta.length > 16_777_216) throw new SyntaxError("oversized answer");
      accumulated += delta;
      await publish(accumulated);
    }
  }
  try {
    while (!ended) {
      const chunk = await reader.read();
      bytes += chunk.value?.byteLength ?? 0;
      if (bytes > limit) throw new SyntaxError("oversized stream");
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      const records = pending.split(/\r?\n\r?\n/);
      pending = records.pop()!;
      if (pending.length > 16_777_216) throw new SyntaxError("oversized event");
      for (const record of records) if (!ended) await consume(record);
      if (chunk.done) {
        if (!ended && pending.trim()) await consume(pending);
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (protocol === "responses" && finalResponse) return finalResponse;
  if (!ended || !stop) throw new SyntaxError("truncated stream");
  if (protocol === "anthropic") {
    if (!["end_turn", "stop_sequence", "max_tokens"].includes(stop)) throw new SyntaxError("unusable answer");
    return {
      id,
      stop_reason: stop,
      content: [{ type: "text", text: accumulated }],
      usage: { input_tokens: input, output_tokens: output },
    };
  }
  if (protocol !== "openai_compatible" || !["stop", "length"].includes(stop))
    throw new SyntaxError("unusable answer");
  return {
    id,
    choices: [{ finish_reason: stop, message: { content: accumulated } }],
    usage: { ...usageDetails, prompt_tokens: input, completion_tokens: output },
  };
}
