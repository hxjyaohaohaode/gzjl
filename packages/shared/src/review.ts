import { calculateWorkDuration, type TimeInterval } from "./work-time.js";
import { zonedCalendarTime } from "./submission-policy.js";
import { z } from "zod";

export const companyRepository = z
  .object({
    project: z.uuid(),
    installation: z.string().regex(/^[1-9]\d{0,15}$/),
    repo: z
      .string()
      .regex(/^[\w-]{1,100}\/[\w.-]{1,100}$/)
      .refine((name) => ![".", ".."].includes(name.split("/")[1]!)),
    repositoryId: z.int().positive().optional(),
    accounts: z
      .record(
        z.uuid(),
        z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/),
      )
      .default({}),
    accountIds: z.record(z.uuid(), z.int().positive()).optional(),
  })
  .strict();
export type CompanyRepository = z.infer<typeof companyRepository>;

export const reviewPolicySchema = z.object({
  mode: z.enum(["off", "shadow", "active"]).default("off"),
  delayMinutes: z.int().min(1).max(10080).default(15),
  amendmentHours: z.int().min(1).max(720).default(48),
  pauseOnAppeal: z.boolean().default(true),
  remindBeforeMinutes: z.int().min(0).max(10080).default(120),
  digestMinutes: z.int().min(1).max(1440).default(15),
  retrySeconds: z.string().max(192).regex(/^[1-9]\d{0,5}(,[1-9]\d{0,5}){0,15}$/)
    .refine(s => s.split(",").map(Number).every((n, i, a) => n >= 10 && n <= 604800 && (!i || n >= a[i-1]!)),
      "每次间隔 10 秒到 7 天，后一次不短于前一次").default("30,60,300,900,3600,10800,21600,43200"),
  invalidWaitMinutes: z.int().min(1).max(10080).default(5),
  configWaitMinutes: z.int().min(1).max(10080).default(15),
  budgetWaitMinutes: z.int().min(1).max(10080).default(30),
  alertAfter: z.int().min(1).max(100).default(3),
  leaseMinutes: z.int().min(2).max(60).default(5),
  checkpointHours: z.int().min(1).max(168).default(24),
  maxReturnRounds: z.int().min(1).max(5).default(2),
  workReviewMinutes: z.int().min(1).max(1440).default(180),
  maxQuoteAgeDays: z.int().min(0).max(14).default(7),
  adjacentMinutes: z.int().min(0).max(120).default(5),
  batchMinutes: z.int().min(1).max(120).default(1),
  batchCount: z.int().min(2).max(200).default(4),
  highStreak: z.int().min(2).max(14).default(3),
  highWeek: z.int().min(1).max(7).default(5),
  highFortnight: z.int().min(1).max(14).default(9),
  approve: z.boolean().default(false),
  returnMissing: z.boolean().default(false),
  requireResult: z.boolean().default(false),
  external: z.boolean().default(false),
  githubBindings: z.array(companyRepository).max(100).nullable().default(null),
  approvedHosts: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .max(253)
        .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i)
        .refine((host) => host !== "github.com" && !host.endsWith(".github.com")),
    )
    .max(128)
    .default([]),
  expense: z.boolean().default(false),
  returnOverclaim: z.boolean().default(false),
  expenseLimit: z
    .string()
    .regex(/^\d{1,8}(\.\d{1,2})?$/)
    .default("0"),
  expenseCategory: z.string().trim().max(48).default(""),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default("CNY"),
  periodId: z.uuid().nullable().default(null),
  projectId: z.uuid().nullable().default(null),
  rollout: z.number().int().min(0).max(100).default(5),
  continuousHours: z.number().int().min(1).max(16).default(6),
  dailyHours: z.number().int().min(1).max(24).default(13),
  monthlyTokens: z.number().int().min(0).max(1_000_000_000).default(3_000_000),
  dailyCalls: z.number().int().min(0).max(10000).default(256),
  contextTokens: z.number().int().min(4096).max(2000000).default(131072),
  secondModel: z.string().trim().max(128).default(""),
  emails: z.boolean().default(true),
  planning: z.boolean().default(true),
  holdExport: z.boolean().default(false),
});
export type ReviewPolicy = z.infer<typeof reviewPolicySchema>;
export type WorkSample = TimeInterval & {
  id: string;
  breaks: TimeInterval[];
  netSeconds: number;
  // A submitted but disputed session still contributes to overlap checks,
  // never to the person's normal history.
  approvalStatus?: string;
  submittedAt?: Date | null;
};
const dayMs = 86400000;
type Span = [number, number];
function merge(input: Span[]) {
  const out: Span[] = [];
  for (const [a, b] of [...input].sort((x, y) => x[0] - y[0])) {
    const prev = out.at(-1);
    if (prev && prev[1] >= a) prev[1] = Math.max(b, prev[1]);
    else out.push([a, b]);
  }
  return out;
}
export const historyWindowDays = 180;
export function acceptedForHistory(row: Pick<WorkSample, "approvalStatus">) {
  return row.approvalStatus === undefined || row.approvalStatus === "approved" || row.approvalStatus === "locked";
}
function stats(values: number[]) {
  const v = [...values].sort((a, b) => a - b),
    n = v.length;
  return {
    count: n,
    mean: n ? Math.round(v.reduce((s, a) => s + a, 0) / n) : null,
    median: n ? (v[Math.floor((n - 1) / 2)]! + v[Math.floor(n / 2)]!) / 2 : null,
    p90: n ? v[Math.ceil(n * 0.9) - 1]! : null,
  };
}
export function reviewTime(
  records: WorkSample[],
  zone: string,
  targetId?: string,
  policy = reviewPolicySchema.parse({}),
  range?: TimeInterval,
) {
  const local = new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const day = (n: number) => local.format(n);
  const target = records.find((r) => r.id === targetId);
  const pivot = target ? Date.parse(day(+target.startAt)) : Infinity;
  const last = target ? Date.parse(day(+target.endAt - 1)) : Infinity;
  const spans: Span[] = [],
    byDay = new Map<string, { parts: Span[]; ids: Set<string> }>();
  const usualDays = new Map<string, { parts: Span[]; ids: Set<string> }>();
  const discrepancies: string[] = [];
  const targetParts: Span[] = [], otherParts: Span[] = [];
  const bounds = new Map<string, number>();
  for (const row of records) {
    const valid = calculateWorkDuration(row, row.breaks).netSeconds === row.netSeconds;
    if (!valid) discrepancies.push(row.id);
    const historical =
      target &&
      valid &&
      acceptedForHistory(row) &&
      +row.endAt <= +target.startAt;
    let cursor = +row.startAt;
    for (const pause of [...row.breaks]
      .sort((x, y) => +x.startAt - +y.startAt)
      .concat({ startAt: row.endAt, endAt: row.endAt })) {
      let a = Math.max(cursor, range ? +range.startAt : -Infinity);
      const b = Math.min(+pause.startAt, range ? +range.endAt : Infinity);
      if (b > a) {
        spans.push([a, b]);
        if (target) (row.id === target.id ? targetParts : otherParts).push([a, b]);
      }
      while (a < b) {
        const key = day(a),
          date = new Date(key);
        if (!bounds.has(key))
          bounds.set(
            key,
            +zonedCalendarTime(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate() + 1, 0, 0, zone),
          );
        const end = Math.min(b, bounds.get(key)!);
        if (end <= a) throw new Error("当地日期边界无效");
        const d = byDay.get(key) ?? { parts: [], ids: new Set<string>() };
        d.parts.push([a, end]);
        d.ids.add(row.id);
        byDay.set(key, d);
        if (historical) {
          const past = usualDays.get(key) ?? { parts: [], ids: new Set<string>() };
          past.parts.push([a, end]);
          past.ids.add(row.id);
          usualDays.set(key, past);
        }
        a = end;
      }
      cursor = +pause.endAt;
    }
  }
  const duration = (parts: Span[]) => Math.floor(parts.reduce((s, [a, b]) => s + b - a, 0) / 1000);
  const days = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, d]) => {
      const union = merge(d.parts),
        declared = duration(d.parts),
        seconds = duration(union);
      return {
        date,
        seconds,
        declared,
        overlap: declared - seconds,
        segments: union.length,
        records: d.ids.size,
        high: seconds >= policy.dailyHours * 3600,
      };
    });
  // Return only the overlap of THIS record with the union of its neighbours.
  // Another employee record's break, a triple overlap or a separate collision
  // earlier in the day must not inflate a correction.
  const overlaps: { start: string; end: string; seconds: number }[] = [];
  const others = merge(otherParts);
  let cursor = 0;
  for (const [a, b] of merge(targetParts)) {
    while (cursor < others.length && others[cursor]![1] <= a) cursor++;
    for (let i = cursor; i < others.length && others[i]![0] < b; i++) {
      const from = Math.max(a, others[i]![0]), to = Math.min(b, others[i]![1]);
      if (to > from) overlaps.push({ start: new Date(from).toISOString(), end: new Date(to).toISOString(),
        seconds: Math.floor((to - from) / 1000) });
    }
  }
  const timeline = merge(spans),
    highDays = days.filter((d) => d.high).map((d) => Date.parse(d.date));
  const relevant = (a: number, b: number) => !target || (b > +target.startAt && a < +target.endAt);
  let continuous = 0,
    rolling = 0,
    endIdx = 0,
    sum = 0;
  // A maximum of a sliding union occurs at an interval boundary. Two cursors avoid a quadratic scan.
  for (let i = 0; i < timeline.length; i++) {
    const [a, b] = timeline[i]!;
    if (relevant(a, b)) continuous = Math.max(continuous, b - a);
    const end = a + dayMs;
    while (endIdx < timeline.length && timeline[endIdx]![0] < end) {
      const [s, e] = timeline[endIdx++]!;
      sum += e - s;
    }
    if (relevant(a, end)) rolling = Math.max(rolling, sum - Math.max(0, timeline[endIdx - 1]![1] - end));
    sum -= b - a;
  }
  const near = days.filter((d) => !target || (Date.parse(d.date) >= pivot && Date.parse(d.date) <= last));
  const cluster = (count: number, width: number) =>
    highDays.some((a, i) => {
      const b = highDays[i + count - 1];
      return b !== undefined && b - a < width * dayMs && (!target || (a <= last && b >= pivot));
    });
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" });
  const commonHours = (values: Date[]) => {
    const frequencies = Array<number>(24).fill(0);
    for (const value of values) {
      const h = Number(hour.format(value));
      frequencies[h] = frequencies[h]! + 1;
    }
    const windows = frequencies.map((_, h) => ({
      startHour: h,
      endHour: (h + 3) % 24,
      count: frequencies[h]! + frequencies[(h + 1) % 24]! + frequencies[(h + 2) % 24]!,
    }));
    const best = windows.sort(
      (a, b) => b.count - a.count || frequencies[b.startHour]! - frequencies[a.startHour]!,
    )[0]!;
    return values.length >= 20 && best.count >= values.length / 3 ? best : null;
  };
  const prior = [...usualDays].map(([date, d]) => ({
    date,
    records: d.ids.size,
    seconds: duration(merge(d.parts)),
  }));
  const bad = new Set(discrepancies);
  const baseline = (n: number) => {
    const before = records.filter(
      (r) =>
        acceptedForHistory(r) &&
        !bad.has(r.id) &&
        +r.endAt <= +(target?.startAt ?? 0) &&
        Date.parse(day(+r.startAt)) >= pivot - n * dayMs &&
        Date.parse(day(+r.startAt)) < pivot,
    );
    const daily = prior.filter((d) => Date.parse(d.date) >= pivot - n * dayMs && Date.parse(d.date) < pivot);
    return {
      days: stats(daily.map((d) => d.seconds)),
      submissions: stats(daily.map((d) => d.records)),
      sessions: stats(before.map((r) => r.netSeconds)),
      overnight: before.filter((r) => day(+r.startAt) !== day(+r.endAt - 1)).length,
      withBreaks: before.filter((r) => r.breaks.length).length,
      starts: daily.length >= 10 ? commonHours(before.map((r) => r.startAt)) : null,
      ends: daily.length >= 10 ? commonHours(before.map((r) => r.endAt)) : null,
      lag: stats(before.flatMap((r) => (r.submittedAt ? [Math.round((+r.submittedAt - +r.endAt) / 1000)] : []))),
      adequate: daily.length >= 10 && before.length >= 20,
    };
  };
  const history = target ? { recent: baseline(28), quarter: baseline(90), longTerm: baseline(historyWindowDays) } : null;
  const personal = history?.recent.adequate ? history.recent : history?.quarter.adequate ? history.quarter : history?.longTerm.adequate ? history.longTerm : null;
  const lagSeconds = target?.submittedAt ? Math.round((+target.submittedAt - +target.endAt) / 1000) : null;
  const flags = [
    // A mistake on an unrelated historical day cannot taint every later application.
    records.some(r => bad.has(r.id) && (!target || (day(+r.startAt) <= day(+target.endAt - 1) &&
      day(+r.endAt - 1) >= day(+target.startAt)))) ? "时长与休息算式不符" : null,
    (target ? overlaps.length : near.some(d => d.overlap)) ? "存在重复覆盖" : null,
    continuous >= policy.continuousHours * 3600000 ? "较长连续时段，未记空档" : null,
    near.some((d) => d.high) ? "自然日累计较长" : null,
    rolling >= policy.dailyHours * 3600000 ? "滚动 24 小时累计较长" : null,
    cluster(policy.highStreak, policy.highStreak) ? (policy.highStreak === 3 ? "连续三天高负荷" : "连续 " + policy.highStreak + " 天高负荷") : null,
    cluster(policy.highWeek, 7) ? (policy.highWeek === 5 ? "七天内五天高负荷" : "七天内 " + policy.highWeek + " 天高负荷") : null,
    cluster(policy.highFortnight, 14) ? (policy.highFortnight === 9 ? "十四天内九天高负荷" : "十四天内 " + policy.highFortnight + " 天高负荷") : null,
    personal && near.some((d) => d.records > Math.max(4, personal.submissions.p90! * 2))
      ? "当日记录频次明显高于本人常态"
      : null,
    lagSeconds !== null &&
    personal &&
    personal.lag.count >= 10 &&
    lagSeconds > Math.max(86400, 3 * personal.lag.p90!)
      ? "补填间隔明显高于本人常态"
      : null,
    target && personal && target.netSeconds > 1.5 * personal.sessions.p90! ? "高于本人近期常见时长" : null,
  ].filter((x): x is string => !!x);
  return {
    days: near,
    overlaps,
    recentLoad: target ? [7, 14].map(width => {
      const period = days.filter(d => Date.parse(d.date) <= last && Date.parse(d.date) > last - width * dayMs);
      return { width, highDays: period.filter(d => d.high).length, days: period.length,
        netSeconds: period.reduce((sum, d) => sum + d.seconds, 0) };
    }) : [],
    breakSeconds: target ? Math.max(0, Math.floor((+target.endAt - +target.startAt) / 1000) - target.netSeconds) : 0,
    history,
    lagSeconds,
    overnight: !!target && last > pivot,
    baselineDays: history?.recent.adequate ? 28 : history?.quarter.adequate ? 90 : history?.longTerm.adequate ? historyWindowDays : null,
    flags,
    coverage: records.length,
    continuous: Math.floor(continuous / 1000),
    rolling: Math.floor(rolling / 1000),
    discrepancies,
  };
}

export const referenceCurrencies = [
  "CNY", "USD", "EUR", "HKD", "JPY", "KRW", "GBP", "SGD", "AUD", "CAD", "CHF", "NZD",
  "THB", "MYR", "PHP", "IDR", "INR", "MXN", "BRL", "CZK", "DKK", "HUF", "NOK", "PLN",
  "RON", "SEK", "TRY", "ISK", "ZAR", "ILS",
] as const;
export function currencyDigits(code: string) {
  return ["JPY", "KRW", "ISK", "VND", "CLP", "XAF", "XOF", "XPF", "UGX", "RWF", "PYG", "KMF", "GNF", "DJF", "BIF", "VUV"].includes(code)
    ? 0 : ["KWD", "BHD", "JOD", "IQD", "OMR", "LYD", "TND"].includes(code) ? 3 : 2;
}
export function validCurrencyAmount(value: string, currency: string) {
  if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(value)) return false;
  return !/[1-9]/.test((value.split(".")[1] ?? "").slice(currencyDigits(currency)));
}

export function exactAmount(s: string) {
  if (!/^\d{1,14}(\.\d{1,6})?$/.test(s)) throw new Error("金额精度无效");
  const [whole, part = ""] = s.split(".");
  return BigInt(whole!) * 1000000n + BigInt(part.padEnd(6, "0"));
}
export function expenseCheck(total: string, refund: string, allocated: string, requested: string) {
  const balance = exactAmount(total) - exactAmount(refund) - exactAmount(allocated),
    diff = exactAmount(requested) - balance;
  const format = (n: bigint) =>
    (n < 0 ? "-" : "") +
    (n < 0 ? -n : n)
      .toString()
      .padStart(7, "0")
      .replace(/(\d{6})$/, ".$1")
      .replace(/(\.\d{2}\d*?)0+$/, "$1");
  return { balance: format(balance), difference: format(diff), matches: diff === 0n && balance > 0n };
}

export const reviewTemplates = {
  work_return: ["工时待补充", "请按原单标记补充对应材料或说明，保留已填内容。也可以直接申请人工复核。"],
  work_pass: ["工时复审已通过", "补正要求已解除，无需再次提交。"],
  restored: ["退回已撤销", "原单已恢复待审核，暂时无需补交。"],
  again: ["复审仍需补充", "请核对原单标出的新差异，已有材料可继续使用。"],
  expense_return: ["报销凭证待核对", "请核对凭证与申请，补充原件或说明退款和分摊。"],
  expense_amount: [
    "报销金额待核对",
    "申请额与凭证口径待确认。请核对含税合计、退款、已分摊金额和币种，按原件修正后重提。",
  ],
  expense_receipt: ["报销原件待补充", "凭证信息不完整或无法辨认。请提供显示票号、开票日期和合计的清晰原件。"],
  work_task: ["工作内容待说明", "请在原单指出你具体负责的一项操作和实际结果。如果这次只负责沟通或排查，写明已确认的反馈或定位到的问题即可。"],
  work_placement: ["请核对工作结果归属", "请对照两条原单的「工作内容」和「工作结果」。若填反，请将本段进展写回对应原单。若工作跨时段延续，说明衔接点即可。已有材料无需重传。"],
  work_process: ["工作过程待说明", "已记录本次产出。请在原单举一个关键步骤，写明遇到的情况、采取的操作和观察到的结果。无需逐分钟填写，也无需为通过审核改短真实工时。"],
  work_time: ["工时时段待确认", "请核对起止时间、跨日归属和休息区间。若时间准确，请说明实际过程并申请复核。"],
  work_proof: [
    "工作证据待补充",
    "现有材料不足以核对本次产出。请补充可访问的版本链接、对应文件或关键页码，无需重复上传可用材料。",
  ],
  expense_pass: ["报销复审已通过", "已计入指定薪资周期，审批结果不代表到账。"],
  corrected: ["审批结果更正", "原退回已改为通过，请忽略之前的补正提醒。"],
  due: ["补正即将截止", "请在原单查看截止时间，仍有疑问可申请复核。"],
  meeting: ["会议改期影响计划", "请查看冲突时段和备选安排。原计划尚未改动。"],
  summary: ["会前待办提醒", "会议将在两小时内开始。请打开日历，核对纪要中分配给你的事项和时间安排。"],
  missing_result: ["缺少工作结果", "请写明实际进展、排查过程或尚未完成的部分，再从原单提交。"],
} as const;
export type ReviewNotice = keyof typeof reviewTemplates;
type DigestEntry = { copy?: { title: string; body: string }; type: ReviewNotice; path: string; due?: Date | null };

/** Classify into fixed guidance. Never forward the original comment, file name,
 * private URL, work content or financial amount to an email client. */
export function noticeCategory(type: ReviewNotice, reason: string): ReviewNotice {
  // A finding can mention a verified time range while asking for evidence.
  // Prefer the selected gap over incidental words in the explanation. Also
  // repair the delivery category of older notices still in the outbox.
  const structured = /^需补正\s*·\s*(交付依据|工时与过程|工作内容|工作结果)[。；\s]/u.exec(reason.trim());
  if (structured && (type === "work_return" || type === "again" || type === "work_time" || type === "work_proof")) {
    if (structured[1] === "工作结果") return "work_placement";
    if (structured[1] === "交付依据") return "work_proof";
    return structured[1] === "工时与过程" ? "work_process" : "work_task";
  }
  if (type === "work_return" || type === "again") {
    if (/时段|重叠|休息|起止|时长/.test(reason)) return "work_time";
    if (/证据|链接|权限|截图|文件|材料/.test(reason)) return "work_proof";
  }
  if (type === "expense_return") {
    if (/金额|合计|币种|分摊|退款/.test(reason)) return "expense_amount";
    if (/原件|票号|发票|清晰|模糊/.test(reason)) return "expense_receipt";
  }
  return type;
}

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export function reviewDigest(entries: DigestEntry[], origin: string, zone = "Asia/Shanghai") {
  const application = new URL(origin);
  const format = new Intl.DateTimeFormat("zh-CN", {
    timeZone: zone,
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const items = entries.map((entry) => {
    const url = new URL(entry.path, application.origin);
    if (
      url.origin !== application.origin ||
      url.username ||
      url.password ||
      !/^https?:$/.test(application.protocol) ||
      !entry.path.startsWith("/") ||
      entry.path.startsWith("//")
    )
      throw new Error("通知地址越界");
    const [title, next] = entry.copy
      ? ([entry.copy.title, entry.copy.body] as const)
      : reviewTemplates[entry.type];
    const done = ["work_pass", "expense_pass", "corrected", "restored"].includes(entry.type);
    const due =
      !done && entry.due
        ? (entry.type === "summary" ? "会议开始 " : "补正至 ") + format.format(entry.due) + "（" + zone + "）"
        : "";
    return { title, next, due, done, url: url.href };
  });
  const pending = items.filter((i) => !i.done).length;
  const heading = pending ? "有 " + pending + " 项需要你查看" : "复核结果已更新";
  const footer = "请在工作台核对最新状态。已处理的事项无需重复操作，可在通知设置中调整邮件偏好。";
  const subject = "【时序工作台】" + items.length + " 项工作进展 · " + (items[0]?.title ?? "摘要");
  const text = [
    heading,
    ...items.map((i, n) => [String(n + 1) + ". " + i.title, i.next, i.due, i.url].filter(Boolean).join("\n")),
    footer,
  ].join("\n\n");
  const rows = items
    .map((i) =>
      [
        '<tr><td style="padding:20px 0;border-top:1px solid #dce4ec">',
        '<div style="font-size:16px;font-weight:600;color:' +
          (i.done ? "#087461" : "#1a3554") +
          '">' +
          escapeHtml(i.title) +
          "</div>",
        '<p style="font-size:14px;line-height:1.7;margin:7px 0;color:#40566a;white-space:pre-line">' +
          escapeHtml(i.next) +
          "</p>",
        i.due ? '<div style="font-size:13px;margin:6px 0;color:#92400e">' + escapeHtml(i.due) + "</div>" : "",
        '<a style="font-size:14px;color:#125ab9" href="' +
          escapeHtml(i.url) +
          '">' +
          (i.done ? "查看最新结果" : i.url.endsWith("/calendar") ? "查看日历" : "打开原单处理") +
          " →</a></td></tr>",
      ].join(""),
    )
    .join("");
  const html =
    '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width"><body style="margin:0;background:#f3f6fa;color:#16293e;font-family:Arial,sans-serif">' +
    '<div style="max-width:560px;margin:18px auto;background:white;padding:24px;border-radius:16px"><div style="color:#125ab9;font-size:13px">时序 · 工作智能</div><h1 style="margin:12px 0 20px;font-size:21px">' +
    heading +
    '</h1><table role="presentation" width="100%" cellpadding="0" cellspacing="0">' +
    rows +
    '</table><div style="font-size:12px;line-height:1.6;color:#5d7086">' +
    footer +
    "</div></div></body></html>";
  return { subject, text, html };
}
