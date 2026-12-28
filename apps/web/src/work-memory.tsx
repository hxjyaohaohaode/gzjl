import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api, type Me } from "./api.js";
import { ErrorMessage, LoadingBlock } from "./workspace-primitives.js";

interface Anchor {
  id: string;
  version: number;
  date: string;
  project: string;
  node: string;
  content: string;
  result: string;
  nextStep: string;
  blockers: string;
  type: string;
  correction?: "reversed" | "restored" | "resubmitted";
}
type Topics = { name: string; count: number }[];
type Month = { month: string; records: number; members: number; topics: Topics; example: Anchor };
type Shift = {
  sufficient: boolean;
  records: number;
  medianSeconds: number | null;
  lowerSeconds: number | null;
  upperSeconds: number | null;
  overnight: number;
  lagSeconds: number | null;
};
type Person = {
  id: string;
  name: string;
  role: string;
  from: string;
  to: string;
  latest: Anchor;
  usual: Shift;
  recent: Shift;
  locked: number;
  startsByHour: number[];
  weekdays: { active: number; medianSeconds: number | null }[];
  recentTopics: Topics;
  earlierTopics: Topics;
  months: Month[];
  corrections: Anchor[];
  correctionCount: number;
  related: Anchor[];
  daily: { active: number; medianSeconds: number; medianRecords: number; overlapDays: number };
};
type Assignment = {
  nodeId: string;
  node: string;
  projectId: string;
  project: string;
  member: string;
  name: string;
  responsible: boolean;
  status: string;
  projectStatus: string;
  assignedAt: string;
  dueAt: string | null;
  lastChange: string | null;
};
const statusLabel: Record<string, string> = {
  in_progress: "进行中",
  in_review: "待检查",
  not_started: "未开始",
  blocked: "有阻塞",
};
function Assignments({ items, team, zone }: { items: Assignment[]; team: boolean; zone: string }) {
  const [expanded, show] = useState(false);
  if (!items.length) return null;
  return (
    <section className="ws-assignments">
      <h3>当前项目指派 · {items.length}</h3>
      {(expanded ? items : items.slice(0, 4)).map((v) => (
        <Link key={v.member + v.nodeId} to={"/projects/" + v.projectId + "?node=" + v.nodeId}>
          <span>
            {team ? v.name + " · " : ""}
            {v.responsible ? "负责" : "协作"}
          </span>
          <strong>
            {v.project} / {v.node}
          </strong>
          <span>
            {v.projectStatus === "paused" ? "项目已暂停" : (statusLabel[v.status] ?? "尚未完成")}
            {v.dueAt ? " · 截止 " + new Date(v.dueAt).toLocaleDateString("zh-CN", { timeZone: zone }) : ""}
          </span>
        </Link>
      ))}
      {items.length > 4 && (
        <button type="button" onClick={() => show(!expanded)}>
          {expanded ? "收起" : "查看全部指派"}
        </button>
      )}
    </section>
  );
}
type Memory = {
  assignments: Assignment[];
  records: number;
  excluded: number;
  windowDays: number;
  through: string;
  zone: string;
  months: Month[];
  people: Person[];
};
const corrections = { reversed: "退回后改判通过", restored: "撤销退回", resubmitted: "补正后通过" };
function duration(seconds: number | null) {
  if (seconds === null) return "暂无";
  const minutes = Math.round(seconds / 60);
  return minutes === 0
    ? "不足 1 分钟"
    : (minutes >= 60 ? Math.floor(minutes / 60) + " 小时 " : "") +
        (minutes % 60 ? (minutes % 60) + " 分钟" : "");
}
const topics = (list: Topics) => list.map((v) => v.name).join("、") || "暂无";
const path = (row: Anchor) => `/work?record=${row.id}&version=${row.version}`;

function Example({ row }: { row: Anchor }) {
  return (
    <div className="ws-ref">
      <span>{[row.date, row.project, row.node, row.type].filter(Boolean).join(" · ")}</span>
      <Link to={path(row)}>{row.content || row.result || "查看原记录"}</Link>
      {row.result && row.content && row.result !== row.content && <p>{row.result}</p>}
      {row.correction && <span>{corrections[row.correction]}</span>}
    </div>
  );
}

function Timeline({ months, team }: { months: Month[]; team: boolean }) {
  const peak = Math.max(...months.map((m) => m.records), 1);
  return (
    <section className="ws-timeline">
      <h3>{team ? "团队工作变化" : "每月工作线索"}</h3>
      {months.map((m) => (
        <section key={m.month} className="ws-month">
          <div>
            <time>{m.month}</time>
            <span>
              {m.records} 条{team ? " · " + m.members + " 人" : ""}
            </span>
            <div className="ws-meter" aria-hidden="true">
              <i style={{ width: (100 * m.records) / peak + "%" }} />
            </div>
          </div>
          <div>
            <strong>{topics(m.topics)}</strong>
            <Link to={path(m.example)}>
              {m.example.date.slice(5)} · {m.example.content || m.example.result || "查看原记录"}
            </Link>
          </div>
        </section>
      ))}
    </section>
  );
}
function Rhythm({ person }: { person: Person }) {
  const { usual, recent, daily, startsByHour } = person;
  const peak = Math.max(...startsByHour, 1);
  const guide = usual.sufficient ? "本人的记录分布" : "数据还少，暂不推断固定习惯";
  return (
    <section className="ws-rhythm">
      <h3>开始工作的时间</h3>
      <div
        className="ws-hour-bars"
        role="img"
        aria-label={
          "各小时开始的工时笔数，" +
          startsByHour
            .map((n, h) => (n ? h + " 时 " + n + " 笔" : ""))
            .filter(Boolean)
            .join("，")
        }
      >
        {startsByHour.map((count, h) => (
          <span key={h} title={h + " 时 · " + count + " 笔"} data-peak={count === peak}>
            <i style={{ height: (100 * count) / peak + "%" }} />
          </span>
        ))}
      </div>
      <div className="ws-ticks" aria-hidden="true">
        {["00", "06", "12", "18", "24"].map((hour) => (
          <span key={hour}>{hour}</span>
        ))}
      </div>
      <p>
        {guide} · 跨午夜 {usual.overnight} 笔
      </p>
      <dl className="ws-metrics">
        <div>
          <dt>每段中位时长</dt>
          <dd>{duration(usual.medianSeconds)}</dd>
        </div>
        <div>
          <dt>每日中位时长</dt>
          <dd>{duration(daily.medianSeconds)}</dd>
        </div>
        <div>
          <dt>单日记录中位数</dt>
          <dd>{daily.medianRecords} 笔</dd>
        </div>
        <div>
          <dt>结束至提交中位数</dt>
          <dd>{duration(usual.lagSeconds)}</dd>
        </div>
      </dl>
      <p>
        近 28 天共 {recent.records} 笔
        {recent.records > 0 && " · 单段中位时长 " + duration(recent.medianSeconds)}
        {!recent.sufficient && "，近期样本不足以判断趋势"}。
      </p>
      {usual.sufficient && person.weekdays.some((d) => d.active >= 4) && (
        <details className="ws-weekdays">
          <summary>每周各日的典型时长</summary>
          {person.weekdays.map((day, i) => (
            <div key={i}>
              <span>周{"一二三四五六日"[i]}</span>
              <span>{day.active} 个有记录日</span>
              <span>{day.active >= 4 ? duration(day.medianSeconds) : "样本较少"}</span>
            </div>
          ))}
        </details>
      )}
      {daily.overlapDays > 0 && <p>{daily.overlapDays} 天有重合时段，日时长已去重。</p>}
    </section>
  );
}
function Detail({ person, query }: { person: Person; query: string }) {
  return (
    <>
      <section className="ws-title">
        <h2>
          {person.name}
          {person.role && <small>{person.role}</small>}
        </h2>
        <span>
          {person.from} 至 {person.to} · {person.daily.active} 个有记录日 · {person.usual.records} 笔，含{" "}
          {person.locked} 笔已锁定
        </span>
      </section>
      {query && (
        <section className="ws-matches">
          <h3>与“{query}”相关的历史记录</h3>
          {person.related.length ? (
            person.related.map((row) => <Example key={row.id} row={row} />)
          ) : (
            <p>没有找到匹配的历史线索。</p>
          )}
        </section>
      )}
      <div className="ws-summary">
        <section className="ws-current">
          <h3>近期工作重点</h3>
          <div className="ws-compare">
            <div>
              <span>最近 28 天</span>
              <strong>{topics(person.recentTopics)}</strong>
            </div>
            <div>
              <span>更早的记录</span>
              <strong>{topics(person.earlierTopics)}</strong>
            </div>
          </div>
          <h3>最后一条已确认记录</h3>
          <Example row={person.latest} />
          {person.latest.blockers && <p>当时的阻塞 · {person.latest.blockers}</p>}
          {person.latest.nextStep && <p>当时的计划 · {person.latest.nextStep}</p>}
        </section>
        <Rhythm person={person} />
      </div>
      {person.correctionCount > 0 && (
        <section className="ws-corrections">
          <h3>复核与补正 · {person.correctionCount} 条</h3>
          <p>最近的处理结果，旧意见不会作为下次判定依据。</p>
          {person.corrections.map((row) => (
            <Example key={row.id} row={row} />
          ))}
        </section>
      )}
      <Timeline months={person.months} team={false} />
    </>
  );
}

export function WorkMemory({ team, me }: { team: boolean; me: Me }) {
  const [selected, select] = useState("");
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const scope = team ? "team" : "self";
  const memory = useQuery({
    queryKey: ["work-history", me.user.organizationId, me.user.membershipId, scope, query],
    queryFn: ({ signal }) =>
      api<Memory>("/api/ai/work-history?" + new URLSearchParams({ scope, q: query }), { signal }),
    refetchOnWindowFocus: true,
    staleTime: 0,
    gcTime: 0,
  });
  const value = memory.data;
  const person = team ? value?.people.find((v) => v.id === selected) : value?.people[0];
  return (
    <>
      <form
        className="ws-find"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(draft.trim());
        }}
      >
        <input
          aria-label="查找历史工作"
          type="search"
          placeholder="输入模块或任务，查找历史线索"
          maxLength={120}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (!e.target.value) setQuery("");
          }}
        />
        <button type="submit">查找</button>
        {team && (
          <label>
            成员
            <select value={selected} onChange={(e) => select(e.target.value)} aria-label="选择成员">
              <option value="">团队概览</option>
              {value?.people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </form>
      {value && !memory.error && (
        <Assignments
          key={selected}
          items={value.assignments.filter((a) => !selected || a.member === selected)}
          zone={value.zone}
          team={team}
        />
      )}
      {memory.error ? (
        <ErrorMessage error={memory.error} onRetry={() => void memory.refetch()} />
      ) : !value ? (
        <LoadingBlock />
      ) : !value.records ? (
        <p className="ws-empty">近 {value.windowDays} 天暂无可见的已批准或已锁定工时。</p>
      ) : (
        <>
          <div className="ws-caption">
            <span>
              截至 {value.through} · 近 {value.windowDays} 天 · {value.zone}
            </span>
            <button type="button" onClick={() => void memory.refetch()} disabled={memory.isFetching}>
              {memory.isFetching ? "更新中…" : "刷新"}
            </button>
          </div>
          {person ? (
            <Detail person={person} query={query} />
          ) : (
            <>
              <section className="ws-title">
                <h2>团队工作概览</h2>
                <span>
                  可见范围内 {value.people.length} 人 · {value.records} 条已确认工时
                </span>
              </section>
              <div className="ws-summary">
                <Timeline months={value.months} team />
                <section className="ws-members">
                  <h3>{query ? "相关工作与成员" : "成员近期工作"}</h3>
                  {value.people
                    .filter((p) => !query || p.related.length > 0)
                    .map((p) => (
                      <button type="button" key={p.id} onClick={() => select(p.id)}>
                        <strong>{p.name}</strong>
                        <span>{query ? p.related[0]?.content : topics(p.recentTopics)}</span>
                        <small>
                          {p.role ? p.role + " · " : ""}最近记录 {p.to}
                        </small>
                      </button>
                    ))}
                  {query && !value.people.some((p) => p.related.length) && <p>没有匹配的成员工作记录。</p>}
                </section>
              </div>
            </>
          )}
          <p className="ws-foot">
            仅统计已批准和已锁定的实际工时，按组织时区分日，扣除已记录的休息。
            {value.excluded ? `有 ${value.excluded} 笔时段相同或时长不一致的记录未纳入基线，原记录保留。` : ""}
            主题取自项目节点或记录中的高频词，不能据此认定职责、考勤或绩效。历史线索不代替本次提交的证据。
          </p>
        </>
      )}
    </>
  );
}
