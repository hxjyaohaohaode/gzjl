import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { aiEffortSchema, type AiEffort } from "@workbench/shared";
import { api } from "./api.js";

export function useChatEffort(conversation: string, enabled: boolean) {
  const capabilities = useQuery({
    queryKey: ["ai-chat-capabilities"],
    queryFn: () => api<{ efforts: AiEffort[] }>("/api/ai/chat-capabilities"),
    enabled,
  });
  const [choices, setChoices] = useState<Record<string, AiEffort | undefined>>({});
  const levels = aiEffortSchema.array().safeParse(capabilities.data?.efforts).data ?? [];
  const current = choices[conversation];
  const effort = current && levels.includes(current) ? current : undefined;
  return { levels, effort, select: (value: AiEffort | undefined) => setChoices(previous => ({ ...previous, [conversation]: value })) };
}
