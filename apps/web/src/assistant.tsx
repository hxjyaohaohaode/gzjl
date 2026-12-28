import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.js";
import { Link } from "react-router-dom";
import { WorkspaceDialog } from "./reference-primitives.js";
import { getOrganizationTimezone, toZonedInputValue, zonedInputToDate } from "./timezone.js";

import { useTopics, type Topic } from "./review-utils.js";
type Usage = {
  input: number;
  output: number;
  unknown: number;
  count: number;
  chats: number;
  favorite: string | null;
  bins?: { label: number; input: number; output: number; count: number }[];
};
function UsageBars({ data, period }: { data: NonNullable<Usage["bins"]>; period: "today" | "month" | "year" }) {
  const maximum = Math.max(...data.map((row) => row.input + row.output), 1);
  const latest = data.findLastIndex((row) => row.count > 0);
  const [picked, pick] = useState<number | null>(null);
  const row = data[picked ?? latest];
  if (!row) return null;
  const unit = period === "year" ? "月" : period === "month" ? "日" : "时";
  const value =
    row.label + unit + " · " + row.count + " 次 · " + (row.input + row.output).toLocaleString() + " tokens";
  return (
    <div className="usage-trend">
      <span>{value}</span>
      <div>
        {data.map((bin) => {
          const total = bin.input + bin.output;
          return (
            <span
              key={bin.label}
              data-active={row.label === bin.label}
              style={{ height: Math.max(total ? 7 : 2, (100 * total) / maximum) + "%" }}
            >
              <i style={{ height: (total ? (100 * bin.output) / total : 0) + "%" }} />
            </span>
          );
        })}
        <input
          type="range"
          min={0}
          max={data.length - 1}
          value={picked ?? latest}
          aria-label="查看用量趋势"
          aria-valuetext={value}
          onChange={(e) => pick(Number(e.currentTarget.value))}
        />
      </div>
      <small>
        <span>
          {data[0]!.label}
          {unit}
        </span>
        <span>
          {data.at(-1)!.label}
          {unit}
        </span>
      </small>
    </div>
  );
}

export function TokenPanel({ year }: { year?: number }) {
  const q = useQuery({
    queryKey: ["assistant-usage", year],
    queryFn: () =>
      api<{ today: Usage; month: Usage; year: Usage }>("/api/assistant/usage" + (year ? "?year=" + year : "")),
  });
  const [period, selectPeriod] = useState<"today" | "month" | "year">("month");
  const labels: Record<string, string> = {
    assistant_chat: "工作对话",
    daily_summary: "今日总结",
    weekly_summary: "周报",
    monthly_summary: "月报",
    salary_explanation: "薪资说明",
    project_progress: "项目进展",
  };
  if (q.error)
    return (
      <button type="button" onClick={() => void q.refetch()}>
        用量读取失败，重试
      </button>
    );
  if (!q.data?.year || !q.data.today || !q.data.month || (year && !q.data.year.count)) return null;
  const v = q.data[year ? "year" : period];
  const total = v.input + v.output;
  const fraction = total ? v.input / total : 0;
  return (
    <details className={"rv rv-tokens" + (year ? " rv-year" : "")}>
      <summary>
        我的 AI 用量 · {q.data.year.count ? q.data.year.chats + " 个会话" : "暂无记录"}
      </summary>
      {!year && (
        <div className="usage-period" role="group" aria-label="统计周期">
          {(["today", "month", "year"] as const).map((key, i) => (
            <button type="button" aria-pressed={key === period} key={key} onClick={() => selectPeriod(key)}>
              {["今天", "本月", "本年"][i]}
            </button>
          ))}
        </div>
      )}
      <div className="usage-breakdown">
        <svg viewBox="0 0 120 120" role="img" aria-label={"输入 " + v.input + "，输出 " + v.output}>
          <circle
            cx="60"
            cy="60"
            r="49"
            fill="none"
            stroke={total ? "var(--positive)" : "var(--border)"}
            strokeWidth="12"
          />
          <circle
            cx="60"
            cy="60"
            r="49"
            fill="none"
            stroke="var(--accent)"
            pathLength="100"
            strokeDasharray={String(fraction * 100) + " 100"}
            strokeWidth="12"
            transform="rotate(-90 60 60)"
          />
          <text
            x="60"
            y="58"
            textAnchor="middle"
            fill="var(--text)"
            fontWeight="650"
            fontSize={total >= 1000000 ? 11 : 15}
          >
            {total.toLocaleString()}
          </text>
          <text x="60" y="74" textAnchor="middle" fill="var(--text-muted)" fontSize="10">
            tokens
          </text>
        </svg>
        <div>
          <div>
            <i />
            输入 <strong>{v.input.toLocaleString()}</strong>
          </div>
          <div>
            <i />
            输出 <strong>{v.output.toLocaleString()}</strong>
          </div>
          <small>
            {v.count} 次调用 · {v.chats} 个会话
          </small>
          {v.favorite && <small>常用 · {labels[v.favorite] ?? "工作分析"}</small>}
        </div>
      </div>
      {v.bins?.length && v.count ? <UsageBars key={period} data={v.bins} period={year ? "year" : period} /> : null}
      <small>
        {v.unknown ? v.unknown + " 次用量不完整。" : ""}
        仅统计本人已完成任务的可用回执。系统审核由组织承担，不参与排名。
      </small>
    </details>
  );
}

export function History({
  scope,
  current,
  open,
  start,
}: {
  scope: string;
  current: string;
  open: (key: string) => void;
  start: () => void;
}) {
  const [search, setSearch] = useState(""),
    [archived, setArchived] = useState(false),
    [page, setPage] = useState(0),
    [editing, setEditing] = useState(""),
    [title, setTitle] = useState("");
  const q = useTopics(scope, search, page * 50),
    client = useQueryClient();
  const update = useMutation({
    mutationFn: (body: { id: string; title?: string; pinned?: boolean; archive?: boolean }) =>
      api("/api/ai/conversations", { method: "PUT", body }),
    onSuccess: () => {
      setEditing("");
      return client.invalidateQueries({ queryKey: ["ai-topics"] });
    },
  });
  const rows = (q.data?.items ?? []).filter((t) => !!t.archivedAt === archived);
  const today = new Date(toZonedInputValue(new Date()).slice(0, 10)).getTime();
  const group = (r: Topic) => {
    const age = (today - Date.parse(toZonedInputValue(new Date(r.updatedAt)).slice(0, 10))) / 86400000;
    return r.pinnedAt ? "置顶" : age === 0 ? "今天" : age < 7 ? "近七天" : "更早";
  };
  return (
    <section className="rv rv-history">
      <div className="rv-line">
        <input
          aria-label="搜索对话"
          type="search"
          placeholder="搜索对话"
          value={search}
          onChange={(e) => {
            setPage(0);
            setSearch(e.target.value);
          }}
        />
        <button
          onClick={() => {
            setPage(0);
            setArchived(!archived);
          }}
        >
          {archived ? "返回" : "归档"}
        </button>
        <button onClick={start}>新建</button>
      </div>
      {["置顶", "今天", "近七天", "更早"].map(
        (k) =>
          rows.some((t) => group(t) === k) && (
            <section key={k}>
              <h4>{k}</h4>
              {rows
                .filter((t) => group(t) === k)
                .map((t) => (
                  <div className="rv-topic" key={t.id}>
                    {editing === t.id ? (
                      <>
                        <input
                          aria-label="对话标题"
                          maxLength={80}
                          value={title}
                          onChange={(e) => setTitle(e.target.value)}
                        />
                        <button disabled={!title.trim()} onClick={() => update.mutate({ id: t.id, title })}>
                          保存
                        </button>
                        <button onClick={() => setEditing("")}>取消</button>
                      </>
                    ) : (
                      <>
                        <button
                          className="rv-topic-name"
                          title={t.title}
                          aria-pressed={current === t.key}
                          onClick={() => open(t.key)}
                        >
                          {t.title}
                        </button>
                        <details>
                          <summary aria-label={"管理 " + t.title}>管理</summary>
                          <div className="rv-actions">
                            <button onClick={() => update.mutate({ id: t.id, pinned: !t.pinnedAt })}>
                              {t.pinnedAt ? "取消置顶" : "置顶"}
                            </button>
                            <button
                              onClick={() => {
                                setEditing(t.id);
                                setTitle(t.title);
                              }}
                            >
                              重命名
                            </button>
                            <button onClick={() => update.mutate({ id: t.id, archive: !archived })}>
                              {archived ? "移回" : "归档"}
                            </button>
                          </div>
                        </details>
                      </>
                    )}
                  </div>
                ))}
            </section>
          ),
      )}
      {!rows.length && !q.isPending && <p>当前范围没有匹配的对话。</p>}
      {(q.data?.more || page > 0) && (
        <div className="rv-actions">
          <button disabled={!page} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          <button disabled={!q.data?.more} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </div>
      )}
      {(q.error || update.error) && <p role="alert">{(q.error || update.error)?.message}</p>}
      <TokenPanel />
    </section>
  );
}
type Task = {
  id: string;
  title: string;
  project: string;
  projectId: string;
  progress: string;
  name: string;
  waiting: boolean;
  due: string | null;
};
type Meeting = {
  id: string;
  source: string;
  title: string;
  minutes: string;
  version: number;
  startAt: string;
  endAt: string;
  conflict?: boolean;
};
type Board = {
  enabled: boolean;
  version: string;
  todo?: Task;
  waiting?: Task;
  tasks: Task[];
  actions: { title: string; id: string; text: string }[];
  meetings: Meeting[];
  options: { startAt: string; endAt: string }[];
};
const when = (s: string) =>
  new Date(s).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: getOrganizationTimezone(),
  });
const empty = { id: "", source: "", title: "", minutes: "", version: 0, startAt: "", endAt: "" };
export function Planner({ calendar = false }: { calendar?: boolean }) {
  const [open, show] = useState(false),
    [title, setTitle] = useState(""),
    [choice, choose] = useState([0]),
    [meeting, setMeeting] = useState<Meeting>(empty);
  const [p, pref] = useState({ start: 9, end: 18, minutes: 45 });
  const q = useQuery({
    queryKey: ["assistant-today", p],
    queryFn: () => api<Board>("/api/assistant/today?start=" + p.start + "&end=" + p.end + "&minutes=" + p.minutes),
    staleTime: 60000,
  });
  const data =
      q.data?.version &&
      Array.isArray(q.data.actions) &&
      Array.isArray(q.data.meetings) &&
      Array.isArray(q.data.tasks) &&
      Array.isArray(q.data.options)
        ? q.data
        : undefined,
    client = useQueryClient(),
    refresh = async () => {
      await client.invalidateQueries({ type: "active" });
    };
  const [params] = useSearchParams();
  const meetingId = calendar ? params.get("meeting") : null;
  const [openedMeeting, setOpenedMeeting] = useState("");
  const requestedMeeting =
    meetingId && meetingId !== openedMeeting && data?.meetings.find((m) => m.id === meetingId);
  if (requestedMeeting) {
    setOpenedMeeting(meetingId);
    setMeeting({
      ...requestedMeeting,
      startAt: toZonedInputValue(new Date(requestedMeeting.startAt)),
      endAt: toZonedInputValue(new Date(requestedMeeting.endAt)),
    });
    show(true);
  }
  const save = useMutation({
    mutationFn: (cancel: boolean) =>
      api("/api/assistant/meetings", {
        method: "POST",
        body: {
          ...meeting,
          source: meeting.source || crypto.randomUUID(),
          startAt: zonedInputToDate(meeting.startAt).toISOString(),
          endAt: zonedInputToDate(meeting.endAt).toISOString(),
          cancel,
        },
      }),
    onSuccess: () => {
      setMeeting(empty);
      return refresh();
    },
  });
  const plan = useMutation({
    mutationFn: () =>
      api<{ batch: string }>("/api/assistant/plans", {
        method: "POST",
        body: { version: data?.version, indices: choice, preferences: p, title },
      }),
    onSuccess: refresh,
  });
  const undo = useMutation({
    mutationFn: () =>
      api<{ removed: number; skipped: number }>("/api/assistant/undo", {
        method: "POST",
        body: { batch: plan.data?.batch },
      }),
    onSuccess: () => {
      plan.reset();
      return refresh();
    },
  });
  const err = q.error || save.error || plan.error || undo.error;
  if (
    !calendar &&
    !data?.todo &&
    !data?.waiting &&
    !data?.actions.length &&
    !data?.meetings.some((m) => m.conflict)
  )
    return null;
  return (
    <div className="rv rv-plan">
      <div className="rv-line">
        <span>
          <b>
            {calendar
              ? "日程助手"
              : data?.meetings.some((m) => m.conflict)
                ? "会议与计划冲突"
                : data?.todo
                  ? "下一步"
                  : "待确认"}
          </b>
          {!calendar &&
            " · " + (data?.todo?.title ?? data?.actions[0]?.text ?? data?.waiting?.title ?? "查看备选时间")}
        </span>
        <button
          onClick={() => {
            setTitle(data?.todo?.title ?? data?.actions[0]?.text ?? "");
            show(true);
          }}
        >
          会议与排期
        </button>
      </div>
      <WorkspaceDialog open={open} title="会议与排期" onClose={() => show(false)}>
        <div className="rv rv-planner">
          {data?.todo && (
            <p>
              <b>优先做 · {data.todo.title}</b> · {data.todo.project} ·{" "}
              {data.todo.due ? "截止 " + when(data.todo.due) : "已指派，未设截止时间"}
            </p>
          )}
          {data?.waiting && <p>需等待 · {data.waiting.title}，请确认阻塞或前置任务。</p>}
          <details>
            <summary>项目协作 · {data?.tasks.length ?? 0} 项</summary>
            {data?.tasks.map((t, i) => (
              <p key={i}>
                <Link to={"/projects/" + t.projectId}>
                  {t.project} · {t.title}
                </Link>{" "}
                · {t.name ?? "待指派"} · {Number(t.progress)}% {t.waiting ? "· 有前置阻塞" : ""}
              </p>
            ))}
          </details>
          {data?.meetings.map((m) => (
            <div className="rv-line" key={m.id}>
              <span>
                {m.title} · {when(m.startAt)} {m.conflict ? "与已有计划冲突" : ""}
              </span>
              <button
                onClick={() =>
                  setMeeting({
                    ...m,
                    startAt: toZonedInputValue(new Date(m.startAt)),
                    endAt: toZonedInputValue(new Date(m.endAt)),
                  })
                }
              >
                查看或改期
              </button>
            </div>
          ))}
          <details open={!!meeting.id || undefined}>
            <summary>{meeting.id ? "会议详情与纪要" : "添加会议与纪要"}</summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                save.mutate(false);
              }}
            >
              <div className="rv-grid">
                <label>
                  会议名称
                  <input
                    required
                    value={meeting.title}
                    onChange={(e) => setMeeting({ ...meeting, title: e.target.value })}
                  />
                </label>
                <label>
                  会议链接或事件编号
                  <input
                    disabled={!!meeting.id}
                    value={meeting.source}
                    onChange={(e) => setMeeting({ ...meeting, source: e.target.value })}
                  />
                </label>
                <label>
                  开始
                  <input
                    required
                    type="datetime-local"
                    step={1}
                    value={meeting.startAt}
                    onChange={(e) => setMeeting({ ...meeting, startAt: e.target.value })}
                  />
                </label>
                <label>
                  结束
                  <input
                    required
                    type="datetime-local"
                    step={1}
                    value={meeting.endAt}
                    onChange={(e) => setMeeting({ ...meeting, endAt: e.target.value })}
                  />
                </label>
              </div>
              <label>
                授权纪要 · 每行一条
                <textarea
                  value={meeting.minutes}
                  onChange={(e) => setMeeting({ ...meeting, minutes: e.target.value })}
                />
              </label>
              <div className="rv-actions">
                <button disabled={save.isPending}>保存本人会议</button>
                {meeting.id && (
                  <>
                    <button type="button" onClick={() => setMeeting(empty)}>
                      取消编辑
                    </button>
                    <button type="button" disabled={save.isPending} onClick={() => save.mutate(true)}>
                      取消本人会议
                    </button>
                  </>
                )}
              </div>
            </form>
          </details>
          {data?.actions.map((a, i) => (
            <button className="rv-meeting-action" key={a.id + ":" + i} onClick={() => setTitle(a.text)}>
              待确认 · {a.title} · {a.text}
            </button>
          ))}
          {data?.enabled && (
            <>
              <h4>预览空闲时间</h4>
              <label>
                计划内容
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="选择行动项或输入想完成的事情"
                />
              </label>
              <div className="rv-grid">
                {(["start", "end", "minutes"] as const).map((k, i) => (
                  <label key={k}>
                    {["最早开始（时）", "最晚结束（时）", "预计分钟"][i]}
                    <select
                      value={p[k]}
                      onChange={(e) => {
                        pref({ ...p, [k]: Number(e.target.value) });
                        choose([0]);
                      }}
                    >
                      {(k === "minutes"
                        ? [15, 30, 45, 60, 90, 120, 180]
                        : Array.from({ length: 25 }, (_, i) => i).filter((n) =>
                            k === "start" ? n < p.end && n <= 22 : n > p.start,
                          )
                      ).map((n) => (
                        <option key={n}>{n}</option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
              <small>未来七天工作日，避开 12 至 13 点、会议和已有计划，留出 10 分钟缓冲。仅创建私人计划。</small>
              {data.options.map((o, i) => (
                <label className="rv-switch" key={i}>
                  <input
                    type="checkbox"
                    checked={choice.includes(i)}
                    onChange={(e) => choose(e.target.checked ? [...choice, i] : choice.filter((n) => n !== i))}
                  />
                  {when(o.startAt)} 至 {when(o.endAt)}
                </label>
              ))}
              {!data.options.length && <p>当前范围没有空闲时段。</p>}
              {!plan.data && (
                <button
                  className="rv-primary"
                  disabled={
                    title.trim().length < 2 ||
                    !choice.length ||
                    !data.options.length ||
                    plan.isPending ||
                    q.isFetching
                  }
                  onClick={() => {
                    undo.reset();
                    plan.mutate();
                  }}
                >
                  确认加入日历
                </button>
              )}
            </>
          )}
          {plan.data && (
            <p>
              已保存本人计划。
              <button disabled={undo.isPending} onClick={() => undo.mutate()}>
                撤销本批计划
              </button>
            </p>
          )}
          {undo.data && (
            <p>
              已撤销 {undo.data.removed} 项，保留已变化的 {undo.data.skipped} 项。
            </p>
          )}
          {err && (
            <p role="alert">
              {err.message}
              <button onClick={() => void q.refetch()}>刷新预览</button>
            </p>
          )}
        </div>
      </WorkspaceDialog>
    </div>
  );
}
