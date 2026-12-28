import { z } from "zod";

const singleReturn = z
  .object({
    focusOnly: z.literal(true),
    scope: z.literal("self"),
    sources: z.tuple([z.object({ entityId: z.uuid(), entityType: z.enum(["work_session", "reimbursement"]) })]),
    pageContext: z.object({
      entityId: z.uuid(),
      review: z.object({ state: z.literal("returned"), reason: z.string().trim().min(1).max(4000) }),
    }),
  })
  .refine((data) => data.sources[0].entityId === data.pageContext.entityId);

function verifiedTarget(type: string, summary: unknown) {
  if (type !== "assistant_chat") return;
  const parsed = singleReturn.safeParse(summary);
  return parsed.success ? parsed.data : undefined;
}

export function returnCitationHint(type: string, summary: unknown): string {
  const item = verifiedTarget(type, summary);
  if (!item) return "";
  return (
    "本次只涉及一份退回单。按提问者要求的段数作答，原意见和补正步骤放在 summary 内。示例必须使用中性的“核对对象【待本人填】，实际状态【待本人填】，依据【待本人填】”。不能假设哪一项已通过、未通过或待确认，不能默认任何数量。每段原意见及事实后直接使用 [source:" +
    item.pageContext.entityId +
    "]，无需添加重复的 highlights，三个附加数组可留空。"
  );
}

export function originalReturn(type: string, summary: unknown) {
  const item = verifiedTarget(type, summary);
  if (!item) return;
  const reason = item.pageContext.review.reason.replace(/\[source:/gi, "［来源标记已忽略］");
  const advice =
    item.sources[0].entityType === "work_session"
      ? "打开这条工时，按原意见补充实际进展，确认时段与休息时间后重新提交。填写示例：核对对象【待本人填】，实际结果【待本人填】，证据位置【待本人填】。"
      : "打开原报销单，对照票据逐项核对日期、金额、币种与明细，补齐缺少的凭证后重新提交。";
  return {
    title: "退回原意见与补正入口",
    summary:
      "本次回答未能通过校验，以下只显示原单意见和操作提示。\n\n原意见：" +
      reason +
      " [source:" +
      item.pageContext.entityId +
      "]\n\n" +
      advice +
      "如果原意见有误，可在原单申请复核。",
    highlights: [],
    risks: [],
    suggestions: [],
  };
}

// Do not pre-select outcomes in a copyable correction example. A template
// anchored to the original reason is safe even if the generated draft is not.
export function unsafeExample(text: string) {
  return /【[^】]{0,24}(?:填|类别|项目|状态|结果)[^】]*】[^，。；\n]{0,12}(?:已通过|未通过|通过了|已批准|已上线|已报销|已支付)/u.test(
    text,
  );
}

// Rebuild from authorized, version-matched meeting facts only. A missing
// citation never becomes a citation on unverified model prose.
const calendarSnapshot = z.object({
  scope: z.literal("self"),
  sources: z.array(z.object({ entityId: z.uuid(), entityType: z.string(), entityVersion: z.string().optional() })),
  calendar: z.object({
    at: z.string().max(80),
    zone: z.string().max(90),
    meetings: z.array(
      z.object({
        id: z.uuid(),
        version: z.number().int().positive(),
        title: z.string(),
        assigned: z.array(z.string()),
        start: z.string(),
        end: z.string(),
        today: z.boolean(),
        phase: z.enum(["past", "upcoming", "ongoing"]),
        conflict: z.boolean(),
      }),
    ),
  }),
});
function calendarFacts(type: string, summary: unknown) {
  if (type !== "assistant_chat") return;
  const snapshot = calendarSnapshot.safeParse(summary);
  if (!snapshot.success) return;
  const { calendar, sources } = snapshot.data;
  const meetings = calendar.meetings.filter((m) =>
    sources.some(
      (s) => s.entityType === "assistant_meeting" && s.entityId === m.id && s.entityVersion === String(m.version),
    ),
  );
  if (meetings.length) return { calendar, meetings };
}

export function calendarHint(type: string, summary: unknown) {
  const facts = calendarFacts(type, summary);
  if (!facts) return "";
  return (
    "本轮日历按 calendar.at 的组织本地时间判断。today 表示当天，past 仅表示排期已过，不代表任务完成。" +
    "只将 assigned 作为本人明确分工，空档 options 属于建议。先回答问题，区分已有安排和下一步建议。" +
    "仅在 summary 写完整答复，highlights、risks、suggestions 全部用 []。summary 中每段具体事实都要附来源，不能只在附加数组列来源。" +
    "日历中前几条会议依次可用以下对应标记，只引用实际用到的会议，其他任务按各自 sources 引用。" +
    facts.meetings
      .slice(0, 5)
      .map((m) => "[source:" + m.id + "]")
      .join(" ")
  );
}

export function verifiedReply(type: string, summary: unknown) {
  const original = originalReturn(type, summary);
  if (original) return original;
  const facts = calendarFacts(type, summary);
  if (!facts) return;
  const clean = (s: string) =>
    s
      .replace(/\[(?:source|来源)[^\]]*\]/gi, "")
      .replace(/[\r\n]+/g, " ")
      .slice(0, 300);
  const selected = facts.meetings.filter((m) => m.today);
  const rows = (selected.length ? selected : facts.meetings).slice(0, 5).map((m) => {
    const phase = { past: "排期已过", upcoming: "尚未开始", ongoing: "排期内" }[m.phase];
    return (
      clean(m.start) +
      " 至 " +
      clean(m.end) +
      " · " +
      clean(m.title) +
      "（" +
      phase +
      "）" +
      (m.conflict ? "，与计划冲突" : "") +
      (m.assigned.length ? "\n纪要分工：" + m.assigned.map(clean).join("、") : "") +
      " [source:" +
      m.id +
      "]"
    );
  });
  return {
    title: "日历原始安排",
    summary:
      "生成的分析未通过来源校验。以下仅列出日历中可核对的" +
      (selected.length ? "今日" : "相关") +
      "安排，最多五项。\n\n" +
      rows.join("\n\n") +
      "\n\n建议先确认分工与时间冲突，再决定是否加入计划。没有自动改动日历。",
    highlights: [],
    risks: [],
    suggestions: [],
  };
}
