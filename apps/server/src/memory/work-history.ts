import { calculateWorkDuration, historyWindowDays, reviewTime, type WorkSample } from "@workbench/shared";

// An observation, never an employee rating. No raw files, model responses,
// private contact info or previous model verdicts become training examples.
export interface HistoryRow extends WorkSample {
  membershipId: string;
  name: string;
  role: string | null;
  version: number;
  approvalStatus: string;
  projectId: string | null;
  project: string | null;
  nodeId: string | null;
  node: string | null;
  type: string | null;
  content: string;
  result: string;
  blockers: string;
  nextStep: string;
  correction?: "reversed" | "resubmitted" | "restored";
}
export interface Focus {
  text: string;
  nodeId?: string | null;
  projectId?: string | null;
}
const dayMs = 86_400_000;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const filler = new Set(
  "返修 修正 回归 重做 重构 复测 迭代 退回 故障 维护 完毕 反馈 状态 验证 一下 检查 执行 已经 正在 完成 调整 修复 进行 项目 内容 优化 今天 功能 一轮 记录 排查 进展 操作 是否 每天 按照 重点 次数 文件 目前 你们 大家 之后 帮忙 隔离 最后 第一 第二 项目 模式 最近 月份 后来 结果 工作量 事项 开始 结束 具体 开发 问题 修改 处理 改动 模块 工作 对应 继续 更新 重新 页面 方案 提交 支持 实现 完善 以及 主要 相关 新增 添加 目前 需要 可以 部分 一些 后续 测试 原来 再次 现在 准备 通过 之前 解决 这个 我们 上线 其他 本次 一个 学习 情况 设计".split(
    " ",
  ),
);
const repair = /返修|修复|修正|回归|重做|重构|复测|迭代|退回|再改|重新|故障|排查|维护|fix\b|bug\b|hotfix/i;

export function excerpt(value: string | null, length = 84): string {
  if (!value) return "";
  const safe = value
    .normalize("NFKC")
    .replace(
      /(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{8,}|[\w.+-]+@[\w.-]+\.\w+|https?:\/\/\S+|\b1\d{10}\b|(?:bearer|token|password|密码|密钥)\s*[:=： ]\s*\S+/gi,
      " ",
    )
    .replace(/\[source:[^\]]*\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(safe).slice(0, length).join("");
}

function terms(value: string) {
  const tokens = new Set<string>();
  const phrases = new Set<string>();
  let previous = "";
  const parts = [...segmenter.segment(value.toLowerCase())];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    let word = part.segment;
    // ICU splits some common technical names (e.g. 网关) into single Han
    // characters. Keep the contiguous run so a module remains searchable.
    if (/^\p{Script=Han}$/u.test(word)) {
      while (i + 1 < parts.length && /^\p{Script=Han}$/u.test(parts[i + 1]!.segment) && word.length < 8)
        word += parts[++i]!.segment;
    }
    if (!part.isWordLike || word.length < 2 || word.length > 22 || filler.has(word) || /^\d+$/.test(word)) {
      previous = "";
      continue;
    }
    tokens.add(word);
    // Keep exact adjacent phrases alongside single terms. Do not invent a
    // module by joining words separated by punctuation or a verb.
    if (previous && (previous + word).length <= 12) phrases.add(previous + word);
    previous = word;
    if (tokens.size >= 42) break;
  }
  return new Set([...phrases, ...tokens]);
}

// Only resolve an explicit follow-up against the preceding human turn in this
// conversation. Model prose never becomes a search term, let alone evidence.
export function memoryQuestion(text: string, history: readonly { question: string }[]) {
  const current = text.trim();
  if (!/这(个|次|项|块|一块|些|里|部分)|那(个|次|项|块|一块|些|里|部分)|上面|上次|刚才|前面|前述|该模块|上一轮|继续说|接着说|^那|^它/.test(current))
    return current;
  const prior = history.at(-1)?.question;
  return prior ? [current, excerpt(prior, 140)].join(" ") : current;
}

function monthFocus(text: string, today: string) {
  const date = new Date(today + "T00:00:00Z");
  date.setUTCDate(1);
  if (/上个?月|上一个月/.test(text)) date.setUTCMonth(date.getUTCMonth() - 1);
  else if (!/本月|这个?月/.test(text)) {
    const month = /(?:^|[^0-9])(?:(20\d{2})年)?(1[0-2]|0?[1-9])月/.exec(text);
    if (!month) return;
    const m = Number(month[2]) - 1;
    date.setUTCFullYear(month[1] ? Number(month[1]) : date.getUTCFullYear() - Number(m > date.getUTCMonth()), m);
  }
  return date.toISOString().slice(0,7);
}

function quantile(list: number[], ratio: number) {
  if (!list.length) return null;
  const sorted = list.slice().sort((a, b) => a - b);
  const i = ratio * (sorted.length - 1);
  return Math.round(sorted[Math.floor(i)]! + (i % 1) * (sorted[Math.ceil(i)]! - sorted[Math.floor(i)]!));
}
function group<T>(items: T[], key: (item: T) => string) {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const bucket = map.get(k);
    if (bucket) bucket.push(item);
    else map.set(k, [item]);
  }
  return map;
}
function top(counts: Map<string, number>, n: number) {
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([name, count]) => ({ name, count }));
}

function trustworthy(row: HistoryRow, through: Date) {
  if (
    !["approved", "locked"].includes(row.approvalStatus) ||
    row.endAt > through ||
    row.startAt.getTime() < +through - historyWindowDays * dayMs ||
    row.netSeconds <= 0 ||
    row.endAt.getTime() - row.startAt.getTime() > 2 * dayMs
  )
    return false;
  try {
    return calculateWorkDuration(row, row.breaks).netSeconds === row.netSeconds;
  } catch {
    return false;
  }
}

export function buildWorkHistory(rows: HistoryRow[], zone: string, through: Date, focus?: Focus) {
  const date = new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" });
  const day = (value: Date | number) => date.format(value);
  const query = excerpt(focus?.text ?? "", 400);
  const preferredMonth = monthFocus(query, day(through));
  const target = terms(query);
  const accepted = rows
    .filter((r) => trustworthy(r, through))
    .sort((a, b) => +b.startAt - +a.startAt || a.id.localeCompare(b.id));
  const unique = new Set<string>();
  const facts = accepted.flatMap((r) => {
    const key = [r.membershipId, +r.startAt, +r.endAt].join("/");
    if (unique.has(key)) return [];
    unique.add(key);
    const text = excerpt([r.node, r.content, r.result].join(" "), 360);
    const labels = terms(text);
    const matched = [...labels].filter((t) => target.has(t));
    const sameNode = !!focus?.nodeId && focus.nodeId === r.nodeId;
    const sameProject = !!focus?.projectId && focus.projectId === r.projectId;
    const inMonth = preferredMonth && day(r.startAt).startsWith(preferredMonth);
    const otherProject = !!focus?.projectId && !!r.projectId && !sameProject;
    const score = (sameNode ? 18 : 0) + (sameProject ? 2 : 0) + (inMonth ? 12 : 0) +
      Math.min(matched.length, 5) * 2;
    const matchesModule = sameNode || (!otherProject && matched.length > 0);
    const ref = {
      id: r.id,
      version: r.version,
      date: day(r.startAt),
      project: excerpt(r.project, 40),
      node: excerpt(r.node, 48),
      type: excerpt(r.type, 26),
      content: excerpt(r.content),
      result: excerpt(r.result, 72),
      blockers: excerpt(r.blockers, 44),
      nextStep: excerpt(r.nextStep, 44),
      correction: r.correction,
    };
    return [{ r, ref, labels, matched, score, sameNode, matchesModule }];
  });
  type Entry = (typeof facts)[number];
  const topics = (entries: Entry[], limit: number) => {
    const counts = new Map<string, number>();
    for (const v of entries) {
      const primary = [v.ref.project, v.ref.node].filter(Boolean).join(" / ");
      if (primary) counts.set(primary, (counts.get(primary) ?? 0) + 1);
      else for (const t of v.labels) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    const result: { name: string; count: number }[] = [];
    for (const topic of top(counts, limit * 8)) {
      if (result.some((t) => t.name.includes(topic.name) || topic.name.includes(t.name))) continue;
      result.push(topic);
      if (result.length === limit) break;
    }
    return result;
  };
  const months = (entries: Entry[]) =>
    [...group(entries, (v) => v.ref.date.slice(0, 7))].map(([month, period]) => ({
      month,
      records: period.length,
      members: new Set(period.map((v) => v.r.membershipId)).size,
      topics: topics(period, 3),
      example: period[0]!.ref,
    }));
  const people = [...group(facts, (v) => v.r.membershipId)].map(([id, entries]) => {
    const latest = entries[0]!;
    const recent = entries.filter((v) => +v.r.startAt >= +through - 28 * dayMs);
    const prior = entries.slice(recent.length);
    const sessions = entries.map((v) => v.r);
    // Use the same local-midnight split, pause subtraction and interval union
    // as the review engine. Neither duplicate uploads nor overlaps add hours.
    const days = reviewTime(sessions, zone).days;
    const hours = Array<number>(24).fill(0);
    const weekdays = Array.from({ length: 7 }, (_, index) => {
      const active = days.filter((d) => (new Date(d.date).getUTCDay() + 6) % 7 === index);
      return {
        active: active.length,
        medianSeconds: quantile(
          active.map((d) => d.seconds),
          0.5,
        ),
      };
    });
    for (const item of sessions) {
      const h = Number(clock.format(item.startAt));
      hours[h] = hours[h]! + 1;
    }
    const profile = (list: HistoryRow[]) => {
      const durations = list.map((v) => v.netSeconds);
      const active = new Set(list.map((v) => day(v.startAt))).size;
      return {
        records: list.length,
        startDays: active,
        sufficient: list.length >= 20 && active >= 10,
        medianSeconds: quantile(durations, 0.5),
        lowerSeconds: quantile(durations, 0.25),
        upperSeconds: quantile(durations, 0.75),
        overnight: list.filter((v) => day(v.startAt) !== day(+v.endAt - 1)).length,
        lagSeconds: quantile(
          list.flatMap((v) =>
            v.submittedAt && v.submittedAt >= v.endAt ? [Math.round((+v.submittedAt - +v.endAt) / 1000)] : [],
          ),
          0.5,
        ),
      };
    };
    const related = entries
      .filter((v) => v.matchesModule)
      .sort((a, b) => b.score - a.score || +b.r.startAt - +a.r.startAt);
    // A calendar month is not a rolling 28-day window. Include examples
    // from both iterations and keep the most relevant one as the lead.
    const lead = related[0];
    const differentMonth = related.find((v) => v.ref.date.slice(0,7) !== lead?.ref.date.slice(0,7));
    const earlier = related.find((v) => +v.r.endAt < +through - 28 * dayMs);
    const earliest = related.reduce<Entry | undefined>((oldest, v) =>
      !oldest || v.r.startAt < oldest.r.startAt ? v : oldest, undefined);
    const matches = [...new Set([lead, differentMonth, earlier, earliest, ...related])]
      .filter((v): v is Entry => !!v)
      .slice(0, 4)
      .map((v) => ({ ...v.ref, match: v.sameNode ? "node" : "keywords", words: v.matched.slice(0, 5) }));
    // Count only actual structured node links as returns to a module. Names
    // and keywords alone can match unrelated work by different projects.
    const nodeEntries = focus?.nodeId ? entries.filter(v => v.sameNode) : [];
    const nodeHistory = nodeEntries.length ? {
      records: nodeEntries.length,
      first: nodeEntries.at(-1)!.ref.date,
      last: nodeEntries[0]!.ref.date,
      interveningNodes: new Set(entries.filter(v => v.r.nodeId && !v.sameNode &&
        v.r.startAt > nodeEntries[0]!.r.startAt).map(v => v.r.nodeId)).size,
    } : undefined;
    const corrections = entries.filter((v) => v.r.correction);
    const lastNode = entries.find((v) => v.r.nodeId)?.r.nodeId;
    return {
      id,
      name: latest.r.name,
      role: excerpt(latest.r.role, 40),
      from: entries.at(-1)!.ref.date,
      to: latest.ref.date,
      usual: profile(sessions),
      recent: profile(recent.map((v) => v.r)),
      daily: {
        active: days.length,
        medianSeconds: quantile(
          days.map((d) => d.seconds),
          0.5,
        ),
        medianRecords: quantile(
          days.map((d) => d.records),
          0.5,
        ),
        overlapDays: days.filter((d) => d.overlap > 0).length,
      },
      startsByHour: hours,
      weekdays,
      locked: sessions.filter((v) => v.approvalStatus === "locked").length,
      recentTopics: topics(recent, 5),
      earlierTopics: topics(prior, 5),
      months: months(entries),
      latest: latest.ref,
      related: matches,
      changedNode: !!(lastNode && focus?.nodeId && focus.nodeId !== lastNode),
      nodeHistory,
      possibleRework: repair.test(focus?.text ?? "") && related.some(v =>
        v.sameNode || v.matched.length >= 2 || v.matched.some(t => t.length >= 3)),
      corrections: corrections.slice(0, 3).map((v) => v.ref),
      correctionCount: corrections.length,
    };
  });
  return {
    windowDays: historyWindowDays,
    through: day(through),
    zone,
    records: facts.length,
    excluded: rows.length - facts.length,
    months: months(facts),
    people,
  };
}
export type WorkHistory = ReturnType<typeof buildWorkHistory>;
