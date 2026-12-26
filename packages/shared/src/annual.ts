import { voiceFor, type Voice } from "./annual-voices.js";
import { calculateProjectProgressSummary, type ProjectProgressNode } from "./project-progress.js";
import { getCalendarAlmanac } from "./calendar-almanac.js";
export { getCalendarAlmanac, type CalendarAlmanacDay } from "./calendar-almanac.js";
type Me = { user: { membershipId: string; displayName: string } };
// The only edition in this module uses the Beijing calendar (UTC + 8).
function toZonedInputValue(date: Date, zone: string) {
  if (zone !== "Asia/Shanghai") throw new RangeError("Invalid annual calendar");
  return new Date(date.getTime() + 28800000).toISOString().slice(0, 19);
}

type Daily = { date: string; seconds: number };
export interface Summary {
  range: { timezone: string };
  totals: { sessionCount: number; totalSeconds: number };
  bySource?: { source: string; seconds: number; count: number }[];
  byHour: { hour: number; seconds: number }[];
  byDay: Daily[];
  byApproval: { status: string; count: number; seconds: number }[];
  byMember: { membershipId: string; seconds: number }[];
  byProject: {
    projectId: string | null;
    projectName: string;
    seconds: number;
  }[];
  byWorkType: {
    workTypeId: string | null;
    workTypeName: string;
    seconds: number;
  }[];
}
export type Session = {
  id: string;
  membershipId: string;
  recordKind: string;
  startAt: string;
  endAt: string;
  result: string;
  content: string;
  netSeconds: number;
  periodNetSeconds?: number;
  projectLinks?: {
    projectNodeId: string;
    projectId: string;
    projectNodeTitle: string;
    reportedProgress?: number | string | null;
  }[];
};
export type ProjectTree = {
  nodes: (Omit<ProjectProgressNode, "progress" | "weight"> & {
    title: string;
    branchId: string;
    progress: string;
    weight: string;
    deletedAt?: string | null;
  })[];
  branches: {
    id: string;
    archivedAt?: string | null;
    deletedAt?: string | null;
  }[];
  nodeAssignees: { nodeId: string; membershipId: string }[];
};
export type PayView = {
  settled: { currency: string; amount: string }[];
  support: string[];
  expenses?: number;
};
export type Usage = { joinedAt: string | null; days: number; reviews: number };
export type YearInput = {
  usage?: Usage;
  me: Me;
  year: number;
  org: boolean;
  cutoff: string;
  summary: Summary;
  work?: Session[];
  peers?: Daily[];
  tree?: ProjectTree;
  pay?: PayView;
};

const themes = [
  [
    /剪辑|拍摄|视频脚本|分镜|配音|视频|后期制作/,
    "影像制作",
    "留住一刻",
    "镜头前的几秒，背后是你花过的时间。谢谢你。",
    "下次片尾，也给自己留个名字吧。",
  ],
  [
    /核算|核对.{0,5}(账|款|流水|费用|金额)|对账|财务|报销|薪酬|发票/,
    "财务核对",
    "一笔一笔",
    "谢谢你，愿意把这些数一笔一笔看过去。",
    "愿你也有不必掐着时间算的好日子。",
  ],
  [
    /采访|撰稿|文案|推文|审稿|编辑|校对|选题/,
    "内容创作",
    "字里行间",
    "谢谢你在字句上花的心思。",
    "愿有一天，你也能听到读者的回音。",
  ],
  [
    /招聘|面试|入职|人才|简历/,
    "人才与招聘",
    "遇见伙伴",
    "谢谢你把时间留给了一个个还不熟悉的人。",
    "愿新的一年，也有人认真听你说。",
  ],
  [
    /数据分析|建模|统计|清洗|标注|数据治理|报表/,
    "数据分析",
    "寻到线索",
    "谢谢你耐心地从数字里找线索。",
    "愿那些想弄明白的问题，慢慢有了答案。",
  ],
  [
    /运营|社群|活动策划|推广|投放|直播/,
    "运营",
    "有人在场",
    "大家看到的是热闹。谢谢你花时间做准备。",
    "下一次，也留一点时间给自己去玩。",
  ],
  [
    /压力测试|压测|回归测试|复测|测试用例|性能测试|压力检测/,
    "测试",
    "再试一次",
    "谢谢你替大家多试了一次。",
    "愿你每次点下运行，都能看到期待的结果。",
  ],
  [
    /修复|调试|排查|故障|缺陷|bug/i,
    "排查与修复",
    "找到答案",
    "排查问题常常比修好它还费劲，辛苦了。",
    "愿难题都有解，也愿你给自己留点空闲。",
  ],
  [
    /设计|交互|原型|界面|排版|视觉/,
    "设计",
    "再看一眼",
    "为一个小细节反复琢磨，辛苦了。",
    "希望明年，有人告诉你，这里用起来真顺手。",
  ],
  [
    /课程|教案|题库|课件|辅导|讲解|教学/,
    "教学",
    "一起学会",
    "谢谢你把自己懂的，变成别人也能学会的。",
    "明年，想和你一起听听学员们的新发现。",
  ],
  [
    /客服|答疑|反馈|咨询|工单/,
    "用户支持",
    "有人回应",
    "谢谢你，愿意听完问题，再认真给个答复。",
    "愿你也总能在需要的时候，得到回应。",
  ],
  [
    /知识库|文档|手册|撰写|整理资料/,
    "资料整理",
    "有据可查",
    "谢谢你把经验留下，给后来的人少绕一点路。",
    "明年，愿你也能从伙伴那里得到好用的答案。",
  ],
  [
    /前端|后端|接口|开发|部署|构建|编码|代码|编程|脚本/,
    "开发",
    "动手实现",
    "谢谢你把大家讨论过的想法，一步步做了出来。",
    "愿我们一起做的东西，真的能帮到用它的人。",
  ],
  [
    /对接|协调|沟通|分工|评审|排期|会议/,
    "协作",
    "一起商量",
    "谢谢你花时间，让大家知道下一步往哪儿走。",
    "愿下一次说好一起做的事，也能一起庆祝。",
  ],
  [
    /学习|练习|复习|培训|调研|研究|阅读/,
    "学习与研究",
    "好奇到底",
    "谢谢你把时间留给了一个个想弄明白的问题。",
    "明年，带上新问题，我们一起学、一起进步。",
  ],
] as const;
const keyOf = (s: Session) => themes.find(([rx]) => rx.test(s.content ?? ""));
const seenDates = new Map<string, string>();
export function occasion(key: string) {
  if (seenDates.has(key)) return seenDates.get(key)!;
  const a = getCalendarAlmanac(new Date(key + "T12:00:00"));
  const label =
    a.festivals[0] ||
    a.solarTerm ||
    (a.officialSchedule?.status === "off" ? a.officialSchedule.name + "假期" : "");
  seenDates.set(key, label);
  return label;
}
function clean(raw: string, max: number) {
  const s = (raw || "").replace(/\s+/g, " ").trim();
  if (/密码|密钥|账号|令牌|身份证|口令|[<>@]|https?:|www\.|[0-9]{7}|[a-z0-9_-]{23,}/i.test(s)) return "";
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : s;
}
function projectView(tree: ProjectTree | undefined, id: string) {
  if (!tree) return null;
  const active = new Set(tree.branches.filter((b) => !b.deletedAt && !b.archivedAt).map((b) => b.id));
  const nodes = tree.nodes.filter((n) => !n.deletedAt && active.has(n.branchId));
  if (!nodes.length) return null;
  const ids = new Set(nodes.map((n) => n.id)),
    links = tree.nodeAssignees.filter((a) => ids.has(a.nodeId));
  const children = new Map<string, number>();
  for (const { parentId } of nodes) {
    if (parentId) children.set(parentId, (children.get(parentId) ?? 0) + 1);
  }
  const progress = calculateProjectProgressSummary(
    nodes.map((n) => ({
      ...n,
      weight: Math.max(0, Number(n.weight) || 0),
      progress: Math.min(100, Math.max(0, Number(n.progress) || 0)),
    })),
  );
  const stages = nodes
    .filter((n) => n.type === "phase" && n.parentId && n.status !== "cancelled")
    .map((n) => ({
      label: clean(n.title, 12),
      value: Math.max(0, Math.min(100, Number(n.progress) || 0)),
      count: children.get(n.id) ?? 0,
    }))
    .filter((n) => n.label)
    .sort((a, b) => b.value - a.value);
  return {
    people: new Set(links.map((a) => a.membershipId)).size,
    mine: new Set(links.filter((a) => a.membershipId === id).map((a) => a.nodeId)).size,
    total: nodes.length,
    done: nodes.filter((n) => n.status === "completed").length,
    progress: Math.round(progress.executionProgress),
    stages,
  };
}
export function makeYear(input: YearInput) {
  const { me, year, summary: s, org, cutoff } = input;
  const id = me.user.membershipId,
    zone = s.range.timezone;
  if (!org && s.byMember.some((m) => m.membershipId !== id)) throw Error("个人记录范围不符");
  const days = s.byDay
    .filter((d) => d.seconds > 0 && d.date.startsWith(year + "-") && d.date <= cutoff)
    .sort((a, b) => a.date.localeCompare(b.date));
  const dates = new Map(days.map((d) => [d.date, d.seconds]));
  const timer = s.bySource?.find((row) => row.source === "timer" && row.count > 0 && row.seconds > 0);
  const joined = input.usage?.joinedAt,
    join =
      joined && Number.isFinite(Date.parse(joined))
        ? toZonedInputValue(new Date(joined), zone).slice(0, 10)
        : null;
  const joinedOn = join && join.startsWith(year + "-") && join <= cutoff ? join : null;
  const usage = {
    joinedOn,
    activityDays: input.usage?.days || 0,
    reviews: input.usage?.reviews || 0,
    timerSeconds: timer?.seconds || 0,
    timerCount: timer?.count || 0,
  };
  const hour = Array.from({ length: 24 }, (_, h) => s.byHour.find((i) => i.hour === h)?.seconds || 0);
  const focus = hour.indexOf(Math.max(...hour));
  const week = Array<number>(7).fill(0),
    months = new Map<string, number>(),
    peers = new Map(input.peers?.map((d) => [d.date, d.seconds]));
  let weekend = 0,
    overlap = 0;
  const calendar = days.map((d) => {
    const month = d.date.slice(5, 7),
      day = (new Date(d.date + "T12:00:00Z").getUTCDay() + 6) % 7;
    week[day] = (week[day] || 0) + d.seconds;
    if (day >= 5) weekend += d.seconds;
    months.set(month, (months.get(month) || 0) + d.seconds);
    const together = !org && (peers.get(d.date) ?? 0) > d.seconds;
    if (together) overlap++;
    return { ...d, together };
  });
  const monthsList = Array.from(months, ([month, seconds]) => ({
    month,
    seconds,
  }));
  const peakMonth = [...monthsList].sort((a, b) => b.seconds - a.seconds)[0];
  const rawSessions = org
    ? []
    : (input.work ?? []).filter(
        (r) => r.recordKind === "fact" && r.membershipId === id && r.netSeconds > 0,
      );
  // Compare only two distinct days for the very same node. Never infer a contribution
  // from a project's current snapshot or credit a team's whole gain to one member.
  const reports = new Map<string, { date: string; value: number; title: string }[]>();
  const sessions = rawSessions
    .map((r) => ({ r, start: Date.parse(r.startAt), end: Date.parse(r.endAt) }))
    .filter(
      ({ r, start, end }) =>
        end > start && (r.periodNetSeconds == null || r.periodNetSeconds === r.netSeconds),
    )
    .sort((a, b) => a.start - b.start)
    .map(({ r, start, end }) => {
      const a = toZonedInputValue(new Date(start), zone),
        b = toZonedInputValue(new Date(end), zone);
      const date = a.slice(0, 10);
      // Partial sessions can contribute aggregate seconds, but never a whole
      // narrative or node progress from outside the report's date range.
      const endsAtBoundary = b === year + 1 + "-01-01T00:00:00" && end % 1000 === 0;
      if (!dates.has(date) || (b.slice(0, 10) > cutoff && !endsAtBoundary)) return null;
      const label = occasion(date);
      for (const link of r.projectLinks ?? []) {
        const value = Number(link.reportedProgress),
          title = clean(link.projectNodeTitle, 18);
        if (
          !link.projectNodeId ||
          !title ||
          link.reportedProgress == null ||
          link.reportedProgress === "" ||
          !Number.isFinite(value) ||
          value < 0 ||
          value > 100
        )
          continue;
        const list = reports.get(link.projectNodeId) ?? [];
        if (list.at(-1)?.date === date) list.pop();
        list.push({ date, title, value });
        reports.set(link.projectNodeId, list);
      }
      const detail = clean(r.content, 36),
        topic = detail ? keyOf(r) : undefined,
        result = clean(r.result, 14);
      const score =
        (topic ? 4 : 0) +
        (result ? 2 : 0) +
        (label ? 3 : 0) +
        (detail ? 1 : 0) +
        Math.min(1, r.netSeconds / 28800);
      return {
        date,
        label,
        topic,
        detail,
        result,
        score,
        start: a.slice(11, 16),
        end: b.slice(11, 16),
        endDate: b.slice(0, 10),
        next: b.slice(0, 10) !== date,
        seconds: r.netSeconds,
      };
    })
    .filter((r) => r !== null)
    .filter((r) => r.detail)
    .sort((a, b) => b.score - a.score || b.date.localeCompare(a.date));
  // The wheel shows only one sanitized entry per date, along with the
  // duration of all work on that Beijing day. No other member's notes.
  const highlights = new Map<string, string>();
  for (const row of sessions) {
    if (!highlights.has(row.date)) highlights.set(row.date, row.detail);
  }
  const advance = [...reports.values()]
    .flatMap((list) => {
      const a = list[0]!,
        b = list.at(-1)!;
      return b.date > a.date && b.value > a.value
        ? [
            {
              name: b.title,
              start: a.date,
              end: b.date,
              from: a.value,
              to: b.value,
              delta: b.value - a.value,
            },
          ]
        : [];
    })
    .sort((a, b) => b.delta - a.delta)[0];
  const gain = advance
    ? {
        name: advance.name,
        start: advance.start,
        end: advance.end,
        from: advance.from,
        to: advance.to,
      }
    : undefined;
  // Give the final letter a different concrete memory from the calendar.
  const special = sessions[0];
  const closing =
    sessions
      .filter((row) => row.detail !== special?.detail)
      .sort((a, b) => b.date.localeCompare(a.date))[0] ?? special;
  const moment = special
    ? {
        date: special.date,
        label: special.label,
        start: special.start,
        end: special.end,
        next: special.next,
        endDate: special.endDate,
        seconds: special.seconds,
        detail: special.detail,
        result: special.result,
        kind: special.topic?.[1] || "",
      }
    : [...days].sort(
        (a, b) => Number(!!occasion(b.date)) - Number(!!occasion(a.date)) || b.seconds - a.seconds,
      )[0];
  const unique = new Set<string>();
  const picks = sessions
    .filter((r) => !unique.has(r.date) && unique.add(r.date))
    .slice(0, 3)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((r) => ({
      date: r.date,
      text: r.detail,
      label: r.topic?.[1] || r.result || "工作记录",
    }));
  const theme = themes
    .map((t) => ({ t, n: sessions.filter((r) => r.topic === t).length }))
    .sort((a, b) => b.n - a.n)[0];
  const take = theme?.n ? theme.t : undefined;
  const projects = s.byProject
    .filter((i) => i.projectId && i.seconds > 0)
    .sort((a, b) => b.seconds - a.seconds);
  const project = projects[0];
  const portfolio = projects
    .slice(0, 3)
    .map((p) => ({ name: clean(p.projectName, 20), seconds: p.seconds }))
    .filter((p) => p.name);
  const view = project ? projectView(input.tree, id) : null;
  const status = (k: string) => s.byApproval.find((a) => a.status === k);
  const locked = status("locked"),
    approved = status("approved"),
    n = s.totals.sessionCount,
    countDays = days.length;
  const topType = s.byWorkType
    .filter((i) => i.workTypeId && i.seconds > 0)
    .sort((a, b) => b.seconds - a.seconds)[0];
  const first = days[0],
    last = days.at(-1);
  const isRest = countDays === 0 || !n;
  const hasHour = hour.some(Boolean);
  const hasApproval = !!(locked?.count || approved?.count || status("pending_review")?.count);
  const pay = org ? undefined : input.pay;
  const hasBenefits = !!(pay?.expenses || pay?.settled.length || pay?.support.length);
  const hasPay = !!(hasBenefits || locked?.seconds || approved?.seconds);
  const hasTeam = org ? s.byMember.filter((m) => m.seconds > 0).length > 1 : !!(overlap || view?.mine);
  const hasProject = !!gain || !!project || picks.length > 1 || !!topType;
  const resumed = monthsList.some(
    (m, i) => i > 0 && Number(m.month) > Number(monthsList[i - 1]!.month) + 1,
  );
  const night = hour.reduce((a, v, i) => a + (i >= 22 || i < 6 ? v : 0), 0);
  const isNight = countDays >= 3 && night >= s.totals.totalSeconds * 0.3 && (focus >= 22 || focus < 6);
  const key: Voice = isRest
    ? "quiet"
    : org
      ? "team"
      : n === 1
        ? "first"
        : gain
          ? "progress"
          : isNight
            ? "night"
            : resumed
              ? "return"
              : take?.[1] === "学习与研究"
                ? "learn"
                : overlap && overlap >= 0.65 * countDays
                  ? "peers"
                  : "regular";
  const voice = voiceFor(
    key,
    {
      quiet: usage.reviews ? 2 : hasBenefits ? 0 : undefined,
      first: !special ? 0 : special.next ? 2 : undefined,
      return: monthsList.length > 3 ? 2 : special?.result ? 1 : undefined,
      progress: gain?.to === 100 ? 1 : reports.size > 2 ? 2 : undefined,
      night: focus < 6 ? 2 : special?.next ? 0 : undefined,
      learn: (theme?.n || 0) > 10 ? 0 : special?.result ? 1 : undefined,
      peers: overlap === countDays ? 1 : overlap < 3 ? 2 : undefined,
      team: usage.reviews > 0 ? 2 : s.byMember.length < 2 ? 0 : undefined,
      regular: special?.label ? 1 : picks.length > 2 ? 2 : undefined,
    }[key],
  );

  const substantialProject = !!project && project.seconds >= s.totals.totalSeconds * 0.5;
  const story = isRest
    ? hasBenefits
      ? [1, 8, 10]
      : [1, 10]
    : org
      ? [1, 2, 7, 5, 3, 4, 6, 8, 9, 10]
      : gain
        ? [1, 5, 2, 3, 4, 7, 6, 8, 9, 10]
        : countDays <= 3
          ? [1, 4, 5, 6, 8, 10]
          : key === "return"
            ? [1, 2, 5, 4, 3, 7, 6, 8, 9, 10]
            : key === "learn"
              ? [1, 4, 5, 2, 3, 7, 8, 9, 10]
              : key === "night"
                ? [1, 2, 3, 4, 5, 7, 6, 8, 9, 10]
                : special?.label
                  ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
                  : overlap >= countDays * 0.65
                    ? [1, 7, 5, 2, 3, 4, 6, 8, 9, 10]
                    : substantialProject
                      ? [1, 5, 4, 2, 3, 7, 6, 8, 9, 10]
                      : [1, 2, 4, 3, 5, 7, 6, 8, 9, 10];
  const show = story
    .flatMap((k) => (k === 10 && story.includes(9) ? [10, 11] : k === 10 ? [11] : [k]))
    .filter(
      (k) =>
        k === 1 ||
        k === 10 ||
        k === 11 ||
        k === 9 ||
        k === 2 ||
        (k === 3 && hasHour && countDays > 1) ||
        (k === 4 && moment) ||
        (k === 5 && hasProject) ||
        (k === 6 && hasApproval) ||
        (k === 7 && hasTeam) ||
        (k === 8 && hasPay),
    );
  return {
    usage,
    firstNote: first ? highlights.get(first.date) : undefined,
    closing: closing ? { date: closing.date, detail: closing.detail, result: closing.result } : undefined,
    voice,
    gain,
    portfolio,
    night,
    year,
    cutoff,
    role: org ? "团队" : "个人",
    name: Array.from(me.user.displayName.trim()).slice(0, 32).join("") || "伙伴",
    org,
    show,
    rest: isRest,
    first: first?.date,
    last: last?.date,
    days: countDays,
    count: n,
    total: s.totals.totalSeconds,
    dailyAverage: countDays ? Math.round(s.totals.totalSeconds / countDays) : 0,
    averageSession: n ? Math.round(s.totals.totalSeconds / n) : 0,
    calendar: calendar.map((day) => ({
      ...day,
      label: occasion(day.date),
      detail: org ? undefined : highlights.get(day.date),
    })),
    week,
    hour,
    focus,
    months: monthsList,
    peakMonth: peakMonth?.month,
    weekend,
    overlap,
    memberCount: s.byMember.filter((m) => m.seconds > 0).length,
    locked: locked?.count || 0,
    approved: approved?.count || 0,
    lockedSec: locked?.seconds || 0,
    okSec: approved?.seconds || 0,
    pending: status("pending_review")?.count || 0,
    returned: status("returned")?.count || 0,
    unsubmitted: status("not_requested")?.count || 0,
    moment: moment ? { ...moment, label: occasion(moment.date) } : null,
    picks,
    project: project
      ? {
          name: clean(project.projectName, 26) || "参与的项目",
          seconds: project.seconds,
          ...view,
        }
      : null,
    workType: topType ? clean(topType.workTypeName, 17) : "",
    pay,
    motif: org
      ? [
          view?.people ? "一起往前" : "感谢有你",
          "谢谢每一位愿意抽出时间，和大家一起做事的人。",
          "新的一年，我们继续互相搭把手。",
        ]
      : gain
        ? ["一步一步", voice.reply, voice.wish]
        : key === "learn"
          ? ["学有所得", voice.reply, voice.wish]
          : take
            ? [take[2], take[3], take[4]]
            : overlap
              ? ["一路同行", "很高兴，这一年有些日子能和你一起度过。", "愿忙碌的日子里，总有人和你商量。"]
              : ["认真生活", "谢谢你愿意把这段时间留给我们。", "愿你工作有收获，也有空做喜欢的事。"],
    subject: take?.[1],
    matches: theme?.n ?? 0,
  };
}
export type YearView = ReturnType<typeof makeYear>;
