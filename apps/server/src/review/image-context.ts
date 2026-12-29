import type { Reading } from "./evidence.js";

// These labels describe limitations of the OCR channel, not new evidence.
// Never join fragments into a quote or infer an actual click from its name.
export function imageContext(r: Reading) {
  if (r.source !== "附件正文或识别结果") return;
  const rows = r.parts.filter(p => p.at.startsWith("截图 · 第 ") && p.score !== undefined);
  if (!rows.length || rows.length !== r.parts.length) return;
  const pieces = rows.map(p => p.text.normalize("NFKC").replace(/\s+/g, ""));
  const text = pieces.join("").slice(0, 16000);
  const han = text.replace(/[a-z]{3,}/gi, "");
  const group = /\(\d{1,5}\)/.test(text.slice(0, 48)) || /群公告|群聊|群通知|聊天记录|群成员|群消息/.test(han);
  const address = /大家|各位|同学|同事|伙伴|辛苦|记得|朋友们|早上好|晚上好/.test(han);
  const guidance = /通知|提醒|请|开启|可以|反馈|使用|提交|注意|记得|验证|安排/.test(han);
  const announcement = (group && (address || guidance)) || (address && guidance && /群|大家|各位/.test(han));
  const short = pieces.filter(t => t.length <= 3 || /^[a-z]+$/i.test(t)).length;
  const fragmented = rows.length >= 12 && short * 2 >= rows.length;
  const readable = rows.filter(p => (p.score ?? 0) >= 0.85 && /[\p{L}\p{N}]{4}/u.test(p.text)).length;
  if (!fragmented && !announcement) return;
  return {
    announcement, fragmented, readable,
    limit: announcement
      ? "可见群聊或面向他人的通知措辞。可核对沟通内容，提到菜单或步骤并不能证明实际操作、保存、上线或送达。"
      : "文字被分割为短片段。仅引用读得清的内容，不推断画面布局、操作是否执行或执行结果。",
  };
}

export function communicationOnly(r: Reading, content: string, outcome: string) {
  const context = imageContext(r);
  if (!context) return false;
  if (context.fragmented && context.readable < 2) return true;
  if (!context.announcement) return false;
  // A communication may be the deliverable itself. It cannot independently
  // verify an additional implementation claim.
  return !/沟通|通知|发布公告|发群|同步给|说明会|培训|答疑|协调|交流|告知/.test(content) ||
    /实现|部署|代码|开发|修复|联调|上线|接入|验收|测试通过|保存成功|发送成功|收到邮件|已送达/.test(content + outcome);
}
