import { useQuery } from "@tanstack/react-query";
import { api } from "./api.js";
export const duration = (n: number) =>
  [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map((v) => String(v).padStart(2, "0")).join(":");
export type Topic = {
  id: string;
  title: string;
  key: string;
  pinnedAt: string | null;
  archivedAt: string | null;
  updatedAt: string;
};
export function useTopics(scope: string, search = "", offset = 0) {
  return useQuery({
    queryKey: ["ai-topics", scope, search, offset],
    queryFn: () =>
      api<{ items: Topic[]; more: boolean }>(
        "/api/ai/conversations?" + new URLSearchParams({ scope, q: search, offset: String(offset) }),
      ),
  });
}

export function submissionLabel(round?: number | null, origin?: string | null, previousReason?: string | null) {
  if (!round) return "历史提交";
  if (round === 1) return "首次提交";
  const label = origin === "restored" ? "撤销退回后复核"
    : origin === "amendment" || (!origin && previousReason) ? "退回后补交"
    : origin === "resubmission" ? "撤回后重提" : "修订后重审";
  return label + " · 第 " + round + " 轮";
}

export function processingLabel(state: string | null | undefined, eligible?: string | null,
  retry?: string | null, incident?: boolean, now = Date.now()) {
  if (incident && state === "manual") return "服务异常 · 无需补交";
  if (state === "running") return "AI 正在核验";
  if (state !== "queued") return state === "manual" ? "待人工复核" : "";
  if (retry) return "等待自动重试";
  if (eligible && Date.parse(eligible) > now) return "人工优先 · 还剩 " +
    Math.ceil((Date.parse(eligible) - now) / 60000) + " 分钟";
  return "已到期 · 排队中";
}
