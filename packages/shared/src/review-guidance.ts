/** Only use this gate to withhold an automatic approval. Poor lexical
 * alignment, short claims and busy days are not judgements about a person. */
export const normalizeReviewText = (v: string) =>
  v
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /https?:\/\/\S+|\[已隐去\]|今天|进行|工作|处理|提交|完成|正常|通过|相关|已经|内容|结果|测试|成功|支持|解决|验证|项目|任务/giu,
      "",
    )
    .replace(/[^\p{L}\p{N}]/gu, "");

export function contentGaps(content: string, result: string, netSeconds: number) {
  const task = normalizeReviewText(content),
    outcome = normalizeReviewText(result);
  const gaps: string[] = [];
  if (
    task.length < 5 ||
    new Set(task).size < 4 ||
    /^(?:无|暂无|ok|无事|正常|略|一样|同上|test|其他|日常|待补)+$/i.test(task)
  )
    gaps.push("工作内容缺少可识别的对象和操作，请说明具体改动或排查范围");
  if (result.trim() && (outcome.length < 4 || new Set(outcome).size < 3 || task === outcome))
    gaps.push("结果缺少可核对的变化，请写实际产出、未完成原因或验证结果");
  if (netSeconds >= 3 * 3600 && task.length + outcome.length < 18)
    gaps.push("申报时段较长，请说明各阶段、休息和对应产出");
  if (/(\S{2,6})\1{3,}/u.test(task + outcome)) gaps.push("填写有连续重复片段，请核对原始内容");
  return gaps;
}

export type ReviewIntake = {
  contentReview: boolean;
  delayMinutes: number | null;
  requireResult: boolean;
  continuousHours: number;
  external: boolean;
};

// Synchronous local suggestions only. Never send an unfinished draft to a
// model or contact any site from the editor.
export function workDraftHints(
  draft: { content: string; result: string },
  evidence: { text: string; url: string; files: unknown[] },
  net: number,
  hasBreak: boolean,
  existing: boolean,
  intake?: ReviewIntake,
  step: "details" | "materials" | "both" = "both",
) {
  const hints: string[] = [];
  if (!draft.content.trim()) return hints;
  if (step !== "materials") {
    if (draft.content.trim().length >= 5 || draft.result.trim())
      hints.push(...contentGaps(draft.content, draft.result, net));
    if (!draft.result.trim())
      hints.push(
        intake?.requireResult
          ? "本次审核需要工作结果，请写明实际进展或尚未完成的部分。"
          : "可补充实际进展、已排除的原因或下一步，方便核对。",
      );
    if (net >= (intake?.continuousHours ?? 6) * 3600 && !hasBreak)
      hints.push("本段未记休息，请核对是否有遗漏。跨午夜本身不影响审核。");
  }
  if (step !== "details") {
    const raw = [draft.content, draft.result, evidence.text, evidence.url].join("\n");
    const url = /https?:\/\/[^\s]+/i.test(raw);
    if (!existing && !evidence.text.trim() && !evidence.url.trim() && !evidence.files.length) {
      if (!intake?.contentReview) hints.push("请附一项审核人可见的文字、链接或文件。");
      else if (!url) hints.push("可以只提交工作说明，缺少独立依据时将转人工核对。");
    }
    if (intake?.contentReview && url && !intake.external)
      hints.push("当前规则未授权读取外链，可附可共享的原件或摘录。");
    if (intake?.external && /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?(?:\s|$)/i.test(raw))
      hints.push("仓库首页无法定位改动，请提供本次的分支、提交或合并请求链接。");
    if (intake?.external && /https:\/\/docs\.qq\.com\//i.test(raw))
      hints.push("请确认腾讯文档已向审核账号开放阅读。多工作表请分享对应子表。");
    if (
      /上线|发布成功/.test(draft.result) &&
      /本地|测试环境/.test(evidence.text) &&
      !/上线|生产/.test(evidence.text)
    )
      hints.unshift("当前文字只能定位测试环境，请补充发布依据或核对实际进展。");
  }
  return hints;
}
