import { ruleFields } from "./review-rule-fields.js";
import { ReviewFlow, TimingSettings } from "./review-rules.js";
import { FinanceResult, type Finance, ExpensePreview } from "./review-exchange.js";
export { ExpensePreview };
import { CompanyRepositories, type GitHubAccess } from "./company-repositories.js";
import { ReviewTemplates } from "./review-templates.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  reviewPolicySchema,
  type ReviewPolicy,
  type ReviewIntake,
  workDraftHints,
  calculateWorkDuration,
} from "@workbench/shared";
import { api } from "./api.js";
import { zonedInputToDate, getOrganizationTimezone } from "./timezone.js";
import { WorkspaceDialog } from "./reference-primitives.js";
import { ReadOnlyEvidenceList } from "./pages.js";

import { duration, processingLabel, submissionLabel } from "./review-utils.js";
const date = (time: string) =>
  new Date(time).toLocaleString("zh-CN", {
    timeZone: getOrganizationTimezone(),
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
const exactTime = (instant: string) =>
  new Date(instant).toLocaleString("zh-CN", {
    timeZone: getOrganizationTimezone(),
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
const states: Record<string, string> = {
  returned: "待补正",
  appealed: "成员已申请复核",
  manual: "待人工核对",
  running: "核验中",
  queued: "待核验",
  shadow: "模拟核验",
  approved: "已通过",
  superseded: "已有新版本",
  restored: "已撤销退回",
  rejected: "已驳回",
};
type HourBand = { startHour: number; endHour: number; count: number };
function band(hours: HourBand) {
  return [hours.startHour, hours.endHour].map((h) => String(h).padStart(2, "0") + ":00").join("–");
}
type Baseline = {
  starts?: HourBand | null;
  ends?: HourBand | null;
  withBreaks?: number;
  adequate: boolean;
  days: { count: number; mean: number; median: number };
  sessions: { mean: number; p90: number; count: number };
  overnight: number;
  submissions?: { mean: number; p90: number };
  lag?: { count: number; median: number };
};
type Investigation = {
  planner: string;
  releases?: { observed: string[]; partial: boolean };
  scope?: "submitted" | "repository" | "discovery" | "context";
  tools: { tool: string; via: "model" | "required"; status: string; count?: number }[];
  github?: {
    named?: { rows: { ref:string; status:"in_window"|"outside"|"author_time_only"|"unresolved"|"identity_unconfirmed";
      committed?:string; change?:{ files:number; tests:number; complete:boolean } }[]; omitted:number };
    report?: { listed: number; matchedInWindow: number };
    pace?: { points: string[]; substantiveCommits: number; files: number; lines: number; maxGap: number;
      intervals: number[]; merges: number; patchGaps: number; thin: boolean };
    branchCount: number; headsRead: number; count: number; complete: boolean; inspected: number; reason?: string;
    commits: { sha: string; authored: string; committed: string; branches: string[]; tests: number;
      files: number; additions: number; deletions: number; generated: number; passed: number; checks: number;
      merge: boolean; reviewed: boolean }[];
  };
  calendar?: { count: number; overlapMinutes: number; partial: boolean };
  activity?: { type: string; at: string }[];
};
const toolNames: Record<string, string> = {
  check_project_releases: "核对项目发布回执",
  list_changed_files: "核对具体文件", find_my_github_commits: "按本人账号查提交", inspect_commit_changes: "查文件与检查结果",
  check_project_activity: "查项目操作", check_meeting_overlap: "查日历重合",
  read_evidence_section: "回看材料原文", search_evidence: "检索网页和附件正文",
};
const outcomes: Record<string, string> = { ok: "完成", partial: "部分读取", error: "未读到", empty: "无匹配" };
function InvestigationTrail({ data, upgraded }: { data: Investigation; upgraded?: boolean }) {
  const gh = data.github;
  if (!data.tools.length && data.planner === "not_needed") return null;
  const totals = gh?.commits.reduce((t, c) => ({
    files: t.files + c.files, additions: t.additions + c.additions, deletions: t.deletions + c.deletions,
  }), { files: 0, additions: 0, deletions: 0 });
  return (
    <details className="review-investigation">
      <summary>{upgraded ? "补充查证" : "主动查证"}{gh
        ? " · GitHub " + (gh.reason && !gh.branchCount ? "未能读取" :
          gh.branchCount + " 个分支 · " + (gh.complete ? "" : "已找到 ") + gh.count + " 次本人提交" + (gh.complete ? "" : " · 未读全"))
        : " · " + data.tools.length + " 项查询"}</summary>
      {data.scope === "submitted" && <p>核对本单所附材料与实际产出。</p>}
      {gh && totals && (
        <>
          {gh.reason && <p className="rv-caution">{gh.reason}</p>}
          {gh.named?.rows.map(item => (
            <p key={item.ref}>
              <code>{item.ref}</code> · {({
                in_window:"本人在申报时段内提交", outside:"提交在时段外，仅供对照",
                author_time_only:"仅编写时间在时段内", identity_unconfirmed:"未匹配到本人账号", unresolved:"版本未能确认",
              })[item.status]}
              {item.committed && <> · {exactTime(item.committed)}</>}
              {item.change && <> · {item.change.files} 个文件，含 {item.change.tests} 个测试文件{!item.change.complete && "（部分读取）"}</>}
            </p>
          ))}
          {!!gh.named?.omitted && <small>还有 {gh.named.omitted} 个版本号未逐一核对，未计作已验证。</small>}
          {gh.report && <p>工作报告列出 {gh.report.listed} 个提交编号，其中 {gh.report.matchedInWindow} 个匹配本人的时段内记录。未匹配项可能属于其他时段。</p>}
          {gh.count > 0 ? <p>已查 {gh.inspected} / {gh.count} 次提交 · 累计 {totals.files} 个文件变更 · +{totals.additions} / −{totals.deletions}</p>
            : gh.complete && <p>申报时段内没有匹配到本人的提交。未提交、离线工作或协作都可能出现这种情况。</p>}
          {gh.pace && <div className="rv-pace">
            <strong>本人有效改动 {gh.pace.substantiveCommits} 次 · 涉及 {gh.pace.files} 处文件变更</strong>
            {gh.pace.points.length > 0 && <div className="rv-ticks" aria-label="申报时段内的提交分布" role="img">
              {gh.pace.points.map((at,i) => <i key={at + i} title={exactTime(at)} style={{
                left: 100 * gh.pace!.intervals.slice(0,i + 1).reduce((a,b) => a + b, 0) /
                  Math.max(1, gh.pace!.intervals.reduce((a,b) => a + b, 0)) + "%"
              }}/>)}
            </div>}
            <small>已读有效改动 {gh.pace.lines} 行 · 合并 {gh.pace.merges} 次 · 缺少变更明细 {gh.pace.patchGaps} 处</small>
            <small>含时段两端，最长无提交间隔 {duration(gh.pace.maxGap)}。间隔不能说明是否在工作。</small>
          </div>}
          {gh.commits.map(c => (
            <p key={c.sha}>
              <time dateTime={c.committed}>{exactTime(c.committed)}</time> · <code>{c.sha.slice(0, 12)}</code>
              {c.merge && " · 合并"}{c.authored !== c.committed && " · 作者时间 " + exactTime(c.authored)}
              <br />{c.branches.join(" / ")} · {c.files} 个文件 · +{c.additions} / −{c.deletions}
              {!!c.tests && " · 测试文件 " + c.tests} {!!c.generated && " · 生成及依赖 " + c.generated}
              {c.checks ? " · 检查通过 " + c.passed + "/" + c.checks : " · 无检查记录"}{!c.reviewed && " · 未读全"}
            </p>
          ))}
          {!!gh.count && <small>提交跨分支去重。时间来自 Git 记录，文件数按提交累计，不能直接换算工时。</small>}
        </>
      )}
      {!!data.releases?.observed.length && (
        <p>项目发布核验通过{data.releases.partial ? "（部分记录）" : ""} · {data.releases.observed.map(exactTime).join("、")}。回执未标注个人贡献或具体功能。</p>
      )}
      {data.calendar && <p>日历重合 {data.calendar.overlapMinutes} 分钟{data.calendar.partial && "（部分）"}，仅代表日程安排。</p>}
      {data.activity && <p>同期本人项目操作 {data.activity.length}{data.activity.length > 50 && "+"} 次</p>}
      {data.tools.map((step, i) => (
        <small key={i}>{step.via === "model" ? "模型查询" : "系统补查"} · {toolNames[step.tool] ?? "其他材料"} · {outcomes[step.status]}{step.count !== undefined ? " · " + step.count + " 项" : ""}</small>
      ))}
      {["failed", "unsupported", "invalid_call", "context_bound", "round_limit", "duplicate", "no_calls"].includes(data.planner) &&
        <small>模型未完成自主查询，已按可用权限执行必要核对。</small>}
    </details>
  );
}
type Row = {
  id: string;
  entityId: string;
  version: number;
  kind: string;
  requestId: string;
  note: string;
  current: number;
  generation: number;
  changed: boolean;
  name: string;
  state: string;
  reason: string;
  decision: string;
  focus?: { verified: string; question: string; action: string };
  title: string;
  amount: string;
  currency: string;
  start: string;
  end: string;
  seconds: number;
  round: number;
  deadline: string;
  originalAt: string;
  eligibleAt?: string;
  submittedForReviewAt?: string;
  handledAt?: string;
  reviewStartedAt?: string;
  reviewFinishedAt?: string;
  attempts?: number;
  findings?: { pass: string; decision: string; checks: { at: string; id: string; status: string }[] }[];
  facts: {
    submission?: Record<string, string>;
    origin?: string;
    progress?: { packets: number; reused: number };
    upheldAt?: string;
    pausedMs?: number;
    prompt?: string;
    citationProtocol?: number;
    finance?: Finance;
    tasks?: { ref: string; text: string }[];
    taskCoverage?: { pass: string; tasks?: { ref: string; status: string; reason: string; locations: string[] }[] }[];
    previousReason?: string;
    changes?: { field: string; before: string; after: string }[];
    priorReturn?: { reason: string; at: string; automatic: boolean };
    recommendation?: string;
    model?: string;
    secondary?: string;
    automation?: boolean;
    repeated?: boolean;
    serviceIncident?: boolean;
    retryAt?: string;
    analysis?: { pass: string; claim: string; explanation: string; nextStep?: string; workload?: string;
      citations?: { at: string; status: string; source?: string; material?: number }[] }[];
    investigation?: Investigation;
    upgraded?: boolean;
    evidenceLog?: { source: string; status: string; locations?: string[]; reason?: string }[];
    gaps?: string[];
    expected?: number;
    read?: number;
    reconciliation?: { balance: string; difference: string };
    comparable?: { people: number; samples: number; medianSeconds: number } | null;
    historyCoverage?: {records:number; locked:number; from:string; to:string; changedNode:boolean;
      possibleRework:boolean; corrections:number; examples:number};
    timeline?: {
      history: { recent: Baseline; quarter: Baseline; longTerm?: Baseline };
      flags: string[];
      continuous: number;
      rolling: number;
      same: number;
      bulk: number;
      batchMinutes?: number;
      breakSeconds?: number;
      recentLoad?: { width: number; highDays: number; netSeconds: number }[];
      overlaps?: { start: string; end: string; seconds: number }[];
      lagSeconds?: number;
      baselineDays?: number;
      adjacent: number;
      days: { date: string; declared: number; seconds: number; overlap: number; segments: number }[];
    };
  };
};
// Old cases retain the immutable audit, but raw model arithmetic and repeated
// fragment statuses must never become the reason shown to the employee.
function hasLocatedFindings(facts: Row["facts"]) {
  return facts.prompt === "review-v10-workload-fx" || (facts.citationProtocol ?? 0) >= 2;
}

function decisionText(row: Row) {
  if (!row.reason) return "";
  const historical = !hasLocatedFindings(row.facts) && row.facts.analysis?.length &&
    (row.facts.automation || row.state === "manual" || row.state === "shadow");
  if (!historical) return row.reason;
  const keep = row.reason.split(/[。；\n]/).filter(s => s.trim() &&
    !/\d[\d,，]*\s*(?:秒钟?|分钟|小时)|(?:text|原文)\s*·|与系统记录/.test(s));
  return keep.join("。") || "旧版记录的时间请以本单复算为准。";
}

function reviewQuestion(row: Row) {
  return row.focus?.question.replace(/[。；，、\s]+」/gu, "」");
}

// The closed card describes this version only. Previous decisions belong
// beside the field-by-field comparison, never above the current finding.
function reviewHeadline(row: Row) {
  if (row.state === "queued" && row.eligibleAt) {
    return row.facts.retryAt
      ? "下次重试 " + exactTime(row.facts.retryAt) + " · " + (row.reason || "系统将自动重试")
      : "人工优先至 " + exactTime(row.eligibleAt);
  }
  const current = (row.state === "manual" && reviewQuestion(row)) || decisionText(row);
  if (!current) return "第 " + row.round + " 轮 · " + date(row.originalAt);
  const chars = Array.from(current);
  return chars.length > 82 ? chars.slice(0, 80).join("") + "…" : current;
}

function AssessmentDetails({ row }: {row:Row}) {
  const f = row.facts;
  const latest = hasLocatedFindings(f);
  const checks = f.analysis?.flatMap(pass => pass.citations ?? []) ?? [];
  const locations = new Map<string, Set<string>>();
  for (const check of checks) {
    if (!check.at || /^(text|image|原文)$/i.test(check.at.trim())) continue;
    const key = [check.material ? "材料 " + check.material : "", check.source, check.at].filter(Boolean).join(" · ");
    const status = locations.get(key) ?? new Set<string>();
    status.add(check.status);
    locations.set(key, status);
  }
  const entries = [...locations].map(([at, found]) => ({
    at, status: found.has("contradicts") ? "有冲突" : found.has("unknown") ? "待核实" : "已定位",
  })).sort((a,b) => Number(a.status === "已定位") - Number(b.status === "已定位"));
  const tasks = (f.tasks ?? []).map(task => {
    const refs = (f.taskCoverage ?? []).flatMap(v => v.tasks?.filter(t => t.ref === task.ref) ?? []);
    const conflict = refs.find(t => t.status === "contradicts");
    const gap = refs.find(t => t.status === "unknown");
    const checked = conflict ?? gap ?? refs[0];
    return { ...task, status: conflict ? "有冲突" : gap || !checked ? "待核实" : "有依据",
      reason: checked?.reason, where: [...new Set(refs.flatMap(t => t.locations))].filter(v => !/^(text|原文|image)$/i.test(v)) };
  });
  const notes = latest ? [...new Set((f.analysis ?? []).map(a => a.explanation.trim()).filter(v =>
    v && !row.reason?.includes(v) && !tasks.some(t => t.reason === v || t.text === v)))] : [];
  if (!f.analysis?.length && !tasks.length) return null;
  return <>
    {tasks.length > 1 && <details className="rv-evaluation">
      <summary>分项核对 · {tasks.length} 项，{tasks.filter(t => t.status !== "有依据").length} 项待核实</summary>
      {tasks.map((t,i) => <section key={t.ref}>
        <strong>{i+1}. {t.text.slice(0,48)}{t.text.length > 48 ? "…" : ""} · {t.status}</strong>
        {t.reason && !row.reason?.includes(t.reason) && t.reason !== t.text && <p>{t.reason}</p>}
        {t.where.length > 0 && <small>{t.where.slice(0,3).join("、")}</small>}
      </section>)}
    </details>}
    {(entries.length > 0 || notes.length > 0) && <details className="rv-evaluation">
      <summary>核验依据{entries.length > 0 && " · "+ entries.length + " 处定位"}</summary>
      {notes.slice(0,2).map(note => <p key={note}>{note}</p>)}
      {entries.slice(0,6).map(v => <small key={v.at}>{v.status} · {v.at}</small>)}
      {entries.length > 6 && <details><summary>其余 {entries.length-6} 处定位</summary>
        {entries.slice(6).map(v => <small key={v.at}>{v.status} · {v.at}</small>)}
      </details>}
    </details>}
    {(f.progress?.reused ?? 0) > 0 && <small>本次沿用 {f.progress!.reused} / {f.progress!.packets} 份已验证结果</small>}
  </>;
}

function ReviewDetail({ row: r, mine, embedded, history }: { row: Row; mine: boolean; embedded: boolean; history: boolean }) {
  const [reason, setReason] = useState(""),
    [period, setPeriod] = useState(""),
    [confirm, setConfirm] = useState("");
  const work = r.kind === "work_session",
    returned = ["returned", "appealed"].includes(r.state);
  const verdict = decisionText(r);
  const marker = "原单修改建议：";
  const split = returned && r.facts.automation ? verdict.indexOf(marker) : -1;
  const pending = ["manual", "shadow", "queued", "running"].includes(r.state);
  const actionable = !r.changed && !history && !embedded && (returned || pending);
  const client = useQueryClient();
  const periods = useQuery({
    queryKey: ["review-periods", r.entityId],
    enabled: !work && !mine && actionable,
    queryFn: () => api<{ periods: { id: string; name: string }[] }>("/api/reimbursements?id=" + r.entityId),
  });
  const act = useMutation({
    mutationFn: async (action: string) => {
      if (action === "uphold")
        return api("/api/review/uphold", { method: "POST", body: { id: r.id, version: r.version, current: r.current, note: reason } });
      if (action === "appeal")
        return api("/api/review/appeal", { method: "POST", body: { id: r.id, version: r.version, note: reason } });
      return work
        ? api("/api/approvals/" + r.requestId + "/decision", {
            method: "POST",
            body: { decision: action, expectedVersion: r.current, reason },
          })
        : api("/api/reimbursements/" + r.entityId + "/actions", {
            method: "POST",
            body: { action, expectedVersion: r.current, note: reason, ...(period ? { payPeriodId: period } : {}) },
          });
    },
    onSuccess: () => client.invalidateQueries({ type: "active" }),
    onError: () => client.invalidateQueries({ queryKey: ["review-cases"] }),
  });
  const t = r.facts.timeline;
  return (
    <div className="rv-detail">
      <div className="rv-line">
        <span>
          首次提交 {date(r.originalAt)} · 第 {r.round} 轮 · 规则 v{r.generation}
        </span>
        {r.deadline && <strong>补正至 {date(r.deadline)}</strong>}
      </div>
      {verdict && <div role="status" className="rv-verdict">
        <strong>{r.facts.serviceIncident ? (r.facts.retryAt ? "等待系统重试" : "服务异常 · 员工无需补交") : returned ? "退回原因与补法" :
          r.state === "approved" ? "通过依据" : r.state === "manual" ? "需要核对" : "处理说明"}</strong>
        {r.focus && r.state === "manual" ? <>
          <p>{reviewQuestion(r)}</p>
          <p><strong>核对结果</strong>{" "}{r.focus.verified}</p>
          <p><strong>审批人下一步</strong>{" "}{r.focus.action}</p>
          <details><summary>查看原始核对意见</summary><p>{verdict}</p></details>
        </> : <p>{split < 0 ? verdict : verdict.slice(0, split)}</p>}
        {split >= 0 && !(r.focus && r.state === "manual") &&
          <p><strong>在原单补充</strong>{" "}{verdict.slice(split + marker.length)}</p>}
      </div>}
      {r.eligibleAt && (
        <div className="review-clock">
          <span>
            本轮提交 <time>{exactTime(r.submittedForReviewAt ?? r.originalAt)}</time>
          </span>
          <span>
            人工优先至 <time>{exactTime(r.eligibleAt)}</time>
          </span>
          {r.reviewStartedAt && (
            <span>
              AI 开始核验{(r.attempts ?? 0) > 1 ? "（第 " + r.attempts + " 次）" : ""}
              <time>{exactTime(r.reviewStartedAt)}</time>
            </span>
          )}
          {r.reviewFinishedAt && !r.facts.serviceIncident && r.state !== "queued" && (
            <span>
              AI 完成核验 <time>{exactTime(r.reviewFinishedAt)}</time>
            </span>
          )}
          {r.state === "queued" ? (
            <span>{r.facts.retryAt ? "下次重试 " + exactTime(r.facts.retryAt) : processingLabel(r.state, r.eligibleAt)}</span>
          ) : r.state === "running" ? (
            <span>正在核验材料</span>
          ) : r.handledAt &&
            !r.facts.automation &&
            ["approved", "returned", "restored", "rejected", "appealed"].includes(r.state) ? (
            <span>
              {r.state === "appealed" ? "已申请复核" : "人工处理"} <time>{exactTime(r.handledAt)}</time>
            </span>
          ) : (
            !r.reviewStartedAt && <span>{r.attempts ? "AI 已接手 " + r.attempts + " 次" : "未调用 AI"}</span>
          )}
        </div>
      )}
      {r.state === "appealed" && r.facts.pausedMs != null &&
        <p>申诉期间补正计时已暂停 · 剩余 {duration(Math.ceil(r.facts.pausedMs / 1000))}</p>}
      {r.facts.upheldAt && <p>复核维持退回 · {exactTime(r.facts.upheldAt)} · 请在原单继续补充。</p>}
      {!r.facts.serviceIncident && <AssessmentDetails row={r}/>}
      {r.facts.finance && <FinanceResult finance={r.facts.finance}/>}
      {r.facts.priorReturn && (
        <p>
          原{r.facts.priorReturn.automatic ? "自动" : ""}退回依据 · {r.facts.priorReturn.reason}
        </p>
      )}
      {r.facts.submission && (
        <details>
          <summary>本轮提交内容 · v{r.version}</summary>
          {Object.entries(r.facts.submission).map(([key, value]) => (
            <p key={key}>
              <b>{key === "净秒数" ? "净工时" : key}</b> · {key === "开始" || key === "结束" ? date(value) : key === "净秒数" ? duration(Number(value)) : value || "未填写"}
            </p>
          ))}
        </details>
      )}
      {(r.round > 1 || r.facts.previousReason) && (
        <details>
          <summary>与上一轮比较 · {r.facts.changes?.length ?? 0} 项变化</summary>
          {r.facts.previousReason && <p>上一轮 · {r.facts.previousReason}</p>}
          {r.facts.changes?.map((f) => (
            <p key={f.field}>
              {f.field} · <del>{f.before || "未填写"}</del> → {f.after || "未填写"}
            </p>
          ))}
        </details>
      )}
      {r.note && <p>复核申请 · {r.note}</p>}
      {r.facts.model && (
        <p>
          模型 {r.facts.model}{r.facts.expected ? " · 提交材料已读 " + r.facts.read + " / " + r.facts.expected : ""}
          {r.facts.secondary
            ? " · " + (r.facts.secondary === r.facts.model ? "同模型独立复查" : "复核 " + r.facts.secondary)
            : ""}
        </p>
      )}
      {r.facts.investigation && <InvestigationTrail data={r.facts.investigation} upgraded={!!r.facts.upgraded} />}
      {r.facts.evidenceLog?.length ? (
        <details><summary>查看材料读取记录 · {r.facts.evidenceLog.length} 项</summary><ul className="review-readings" aria-label="证据读取记录">
          {r.facts.evidenceLog.map((item, i) => (
            <li key={i} data-unread={item.status === "未读"}>
              <span>
                {item.source}
                <small>{item.reason || [...new Set(item.locations?.filter(x => !/^(text|image|原文)$/i.test(x)))].join(" · ")}</small>
              </span>
              <b>{item.status}</b>
            </li>
          ))}
        </ul></details>
      ) : null}
      {r.facts.gaps?.length && !r.facts.analysis?.length && !r.facts.serviceIncident && r.state !== "queued" && r.state !== "running" ? (
        <ul className="review-actions">
          {r.facts.gaps.map((gap, i) => (
            <li key={i}>{gap}</li>
          ))}
        </ul>
      ) : null}
      {r.state === "shadow" && <p>模拟建议 · {states[r.decision] ?? "待核对"}，未改变审批结果</p>}
      {t && (
        <>
          <details className="rv-time-check">
          <summary>本单净工时 {duration(r.seconds)} · 查看累计与重叠</summary>
          <p>本单 {exactTime(r.start)} 至 {exactTime(r.end)}{t.breakSeconds != null && " · 休息 " + duration(t.breakSeconds)}</p>
          {t.overlaps?.map(v => <p key={v.start}>与其他记录交叠 {exactTime(v.start)} 至 {exactTime(v.end)} · {duration(v.seconds)}</p>)}
          {t.recentLoad?.map(v => <p key={v.width}>近 {v.width} 天 · 去重 {duration(v.netSeconds)} · 高负荷 {v.highDays} 天</p>)}
          {!mine && r.facts.comparable && (
            <p>
              同节点、同类型及相同协作方式 · 近 90 天 {r.facts.comparable.people} 人、{r.facts.comparable.samples}{" "}
              条已批准记录。 各人单次时长中位数的中位数为 {duration(r.facts.comparable.medianSeconds)}
              ，仅作背景参考。
            </p>
          )}
          {t.days.map((d) => (
            <p key={d.date}>
              {d.date} · 申报 {duration(d.declared)} · 去重 {duration(d.seconds)} · 交叠 {duration(d.overlap)} ·{" "}
              {d.segments} 段
            </p>
          ))}
          <p>
            最长连续 {duration(t.continuous)} · 滚动 24 小时最高 {duration(t.rolling)} · 相邻时段 {t.adjacent} ·
            相似填写 {t.same}
          </p>
          <p>
            本次前后 {t.batchMinutes ?? 1} 分钟内共 {t.bulk} 条提交（含本单）
            {t.lagSeconds != null && t.lagSeconds >= 0 ? " · 结束至提交 " + duration(t.lagSeconds) : ""}
            {t.baselineDays ? " · 对比本人近 " + t.baselineDays + " 天" : " · 样本不足，未作个人离群判断"}
          </p>
          {!!t.flags.length && (
            <p className="rv-caution">{t.flags.join("、")}。仅供核对，未记录休息不代表没有休息。</p>
          )}
          <details>
            <summary>个人工作习惯</summary>
            {r.facts.historyCoverage && <p>{r.facts.historyCoverage.from} 至 {r.facts.historyCoverage.to} · 已核对 {r.facts.historyCoverage.records} 条历史记录，其中 {r.facts.historyCoverage.locked} 条已锁定。
              {r.facts.historyCoverage.changedNode && "这次项目节点与上次不同。"}
              {r.facts.historyCoverage.possibleRework && "可能在返修以往任务，需核对本次改动。"}
              {r.facts.historyCoverage.corrections>0 && "已考虑此前复核或补正结果。"}
              历史仅作参考，当前提交仍须独立核实。</p>}
            {[t.history.recent, t.history.quarter,t.history.longTerm].filter((b):b is Baseline=>!!b).map((b, i) => (
              <p key={i}>
                近 {[28,90,180][i]} 天{t.history.longTerm ? "已批准及锁定" : b.starts !== undefined && "已批准"} · {b.days.count} 个有记录日 ·{" "}
                {b.sessions.count} 段 · 跨日 {b.overnight} 段<br />
                {b.adequate
                  ? "日均 " +
                    duration(b.days.mean) +
                    " · 日中位数 " +
                    duration(b.days.median) +
                    " · 每次均值 " +
                    duration(b.sessions.mean) +
                    " · P90 " +
                    duration(b.sessions.p90) +
                    (b.submissions ? " · 日记录数 P90 " + b.submissions.p90 : "") +
                    (b.lag?.count && b.lag.median >= 0 ? " · 提交间隔中位数 " + duration(b.lag.median) : "")
                  : "样本不足，不作离群判断"}
                {b.starts && (
                  <>
                    <br />
                    常见开始 {band(b.starts)} · {b.starts.count} 段
                  </>
                )}
                {b.ends && (
                  <>
                    <br />
                    常见结束 {band(b.ends)} · {b.ends.count} 段
                  </>
                )}
                {b.withBreaks != null && (
                  <>
                    <br />
                    记录休息 {b.withBreaks} 段
                  </>
                )}
              </p>
            ))}
          </details>
          </details>
        </>
      )}
      {r.facts.repeated && <p>存在重复材料线索，请结合原始用途和分摊核实。</p>}
      {r.facts.reconciliation && !r.facts.finance && (
        <p>
          凭证可报余额 {r.facts.reconciliation.balance} · 本次差额 {r.facts.reconciliation.difference} {r.currency}
        </p>
      )}
      {!mine && actionable && (
        <ReadOnlyEvidenceList sessionId={r.entityId} resource={work ? "work-sessions" : "reimbursements"} />
      )}
      {r.changed && <p className="rv-caution">当前原单已有变化，请以新版本为准。</p>}
      {mine && !history && !embedded && returned && (
        <div className="rv-actions">
          <Link to={work ? "/work?record=" + r.entityId + "&amend=1" : "/reimbursements?amend=1#reimbursement-" + r.entityId}>
            查看并修改原单
          </Link>
          <Link
            to={
              "/ai?scope=self&area=" +
              (work ? "work" : "payroll") +
              "&entity=" +
              r.entityId +
              "&conversation=help_" +
              r.entityId
            }
          >
            请助手解释
          </Link>
        </div>
      )}
      {((!mine && actionable) || (mine && !history && !r.changed && !r.facts.upheldAt && r.state === "returned")) && (
        <>
          <label>
            {mine ? "还需复核什么" : "处理依据"}
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={1000}
              placeholder={mine ? "写下需要重新核对的材料或情况" : pending ? "退回时请写明需补充的内容，重叠工时通过前请说明原因" : "填写核验结论，保留原处理记录"}
            />
          </label>
          {!work && !mine && (
            <label>
              计入周期
              <select value={period} onChange={(e) => setPeriod(e.target.value)}>
                <option value="">通过时请选择归属周期</option>
                {periods.data?.periods.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {periods.error && <p role="alert">{periods.error.message}</p>}
          {periods.data?.periods.length === 0 && <p>暂无开放的薪资周期，可先退回补正。</p>}
          <div className="rv-actions">
            {mine ? (
              <button disabled={reason.trim().length < 2 || act.isPending} onClick={() => act.mutate("appeal")}>
                申请人工复核
              </button>
            ) : pending ? (
              <>
                <button disabled={act.isPending || reason.trim().length < 2} onClick={() => setConfirm(work ? "returned" : "return")}>
                  退回补正
                </button>
                <button className="rv-primary" disabled={act.isPending || (!work && !period)} onClick={() => setConfirm(work ? "approved" : "approve")}>
                  复核通过
                </button>
              </>
            ) : (
              <>
                {!r.facts.upheldAt && <button disabled={act.isPending || reason.trim().length < 2} onClick={() => setConfirm("uphold")}>
                  维持退回
                </button>}
                <button
                  className="rv-primary"
                  disabled={act.isPending || reason.trim().length < 2 || (!work && !period)}
                  onClick={() => setConfirm("overturn")}
                >
                  直接通过
                </button>
              </>
            )}
          </div>
          {!mine && returned && <details><summary>更多处理方式</summary>
            <button disabled={act.isPending || reason.trim().length < 2} onClick={() => setConfirm("restore")}>撤销退回</button>
            <small>只恢复至待审批，交由人工继续处理。</small>
          </details>}
          <WorkspaceDialog
            title="核对处理结果"
            open={!!confirm}
            onClose={() => setConfirm("")}
            busy={act.isPending}
          >
            <div className="rv">
              <p>
                {r.name} · {work ? duration(r.seconds) : r.amount + " " + r.currency}
              </p>
              <p>
                {confirm === "uphold" ? "保留原单和本次复核意见，通知成员在同一张单上补充。暂停的补正时间将继续计算。" : confirm === "restore"
                  ? "恢复待审核，交由人工处理。"
                  : ["returned", "return"].includes(confirm)
                    ? "将原单退回给提交人，保留现有内容、附件和已核对记录。"
                  : work
                    ? "把此段工作计入批准范围，最终工资由周期规则复算。"
                    : "写入所选周期的薪资调整，不执行付款。"}
              </p>
              <p>{reason}</p>
              <button
                className="rv-primary"
                disabled={act.isPending}
                onClick={() => {
                  act.mutate(confirm);
                  setConfirm("");
                }}
              >
                确认{confirm === "uphold" ? "维持退回" : confirm === "restore" ? "撤销退回" : ["returned", "return"].includes(confirm) ? "退回" : "通过"}
              </button>
            </div>
          </WorkspaceDialog>
        </>
      )}
      {act.error && <p role="alert">{act.error.message}</p>}
    </div>
  );
}
export function ReviewCenter({
  filter = "returned",
  amendment = false,
  mine = false,
  entity,
}: {
  filter?: string;
  amendment?: boolean;
  mine?: boolean;
  entity?: string;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(0),
    [search, setSearch] = useState(""),
    [history, setHistory] = useState("history");
  const [lane, setLane] = useState("manual");
  const selection = filter === "manual" ? lane : filter === "history" ? history : filter;
  const query = useQuery({
    queryKey: ["review-cases", mine, selection, page, entity],
    refetchInterval: filter === "manual" || selection === "active" ? 30000 : false,
    queryFn: () =>
      api<{ items: Row[]; more: boolean; counts?: Record<string,number> }>(
        "/api/review/cases?mine=" +
          Number(mine) +
          "&filter=" +
          selection +
          "&offset=" +
          page * 50 +
          (entity ? "&entity=" + entity : ""),
      ),
  });
  const rows = (query.data?.items ?? []).filter((r) => r?.facts && r.entityId && r.kind);
  const needle = search.trim().toLowerCase();
  const matches = rows.filter((r) =>
    [r.name, r.title, r.entityId, r.reason, r.facts.model].join(" ").toLowerCase().includes(needle),
  );
  if (mine && !rows.length && !query.isError) return null;
  if (amendment && rows[0]) return <p className="review-last-reason" role="status">
    <strong>上次退回 · </strong>{rows[0].reason || "请核对原始记录和证据"}
    {rows[0].deadline && <span> · 请在 {date(rows[0].deadline)} 前补正</span>}
  </p>;
  return (
    <section className="rv rv-list" aria-label="审核记录">
      {!mine && !entity && filter === "manual" && (
        <div className="rv-lanes" role="group" aria-label="审核进度">
          {Object.entries({ manual: "需要人工", queue: "等待与核验", service: "服务异常" }).map(([key, label]) => (
            <button key={key} type="button" aria-label={label} aria-pressed={lane === key}
              aria-description={query.data?.counts ? "可查看 " + query.data.counts[key] + " 条" : undefined}
              onClick={() => { setLane(key); setPage(0); setExpanded(new Set()); setSearch(""); }}>
              {label}
              <span className="rv-lane-count" aria-hidden="true">{query.data?.counts?.[key] ?? "–"}</span>
            </button>
          ))}
        </div>
      )}
      {!mine && !entity && (
        <div className="rv-line">
          <input
            type="search"
            placeholder="搜索本页成员、单号或原因"
            aria-label="搜索审核记录"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {filter === "history" && (
            <select
              aria-label="处理方式"
              value={history}
              onChange={(e) => {
                setHistory(e.target.value);
                setPage(0);
              }}
            >
              <option value="history">全部记录</option>
              <option value="automatic">自动处理</option>
            </select>
          )}
        </div>
      )}
      {query.error ? (
        <p role="alert">{query.error.message}</p>
      ) : query.isPending ? (
        <p>读取审核版本…</p>
      ) : !rows.length ? (
        <p>当前范围没有相关记录。</p>
      ) : null}
      {rows.length > 0 && matches.length === 0 && <p role="status">本页没有匹配的审核记录。</p>}
      <div className="review-entries">
        {matches.map((r) => (
          <details
            className="rv-case"
            key={r.id}
            open={expanded.has(r.id) || (!!entity && filter !== "history" && !expanded.has("-" + r.id))}
            onToggle={(event) => {
              const isOpen = event.currentTarget.open;
              setExpanded((before) => {
                const key = isOpen ? r.id : "-" + r.id;
                if (before.has(key)) return before;
                const next = new Set(before);
                next.delete(isOpen ? "-" + r.id : r.id);
                return next.add(key);
              });
            }}
          >
            <summary>
              <span>
                <b>
                  {r.name} ·{" "}
                  {r.kind === "work_session"
                    ? date(r.start) + " · " + duration(r.seconds)
                    : r.title + " · " + r.amount + " " + r.currency}
                </b>
                <small className="review-origin">{submissionLabel(r.round, r.facts.origin, r.facts.previousReason)}{r.facts.changes?.length ? " · 已改 " + r.facts.changes.map(c => c.field).join("、") : ""}</small>
                <small>{reviewHeadline(r)}</small>
              </span>
              <em data-state={r.state}>
                {!mine && selection === "manual" ? (expanded.has(r.id) ? "收起复核" : "立即复核") : r.facts.automation && r.state === "approved"
                  ? "自动通过"
                  : r.facts.automation && r.state === "returned"
                    ? "自动退回"
                    : (processingLabel(r.state, r.eligibleAt, r.facts.retryAt, r.facts.serviceIncident) || states[r.state] || r.state)}
              </em>
            </summary>
            {(expanded.has(r.id) || (!!entity && filter !== "history")) && (
              <ReviewDetail key={r.id + ":" + r.current + ":" + r.state} row={r} mine={mine} embedded={!!entity} history={filter === "history"}/>
            )}
          </details>
        ))}
      </div>
      {(page > 0 || query.data?.more) && (
        <div className="rv-actions">
          <button disabled={!page} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          <button disabled={!query.data?.more} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </div>
      )}
    </section>
  );
}
type PolicyResponse = {
  github?: GitHubAccess;
  readers?: { file: boolean; hosts: string[]; tencent: boolean };
  revisions?: { policy: ReviewPolicy; generation: number; createdAt: string }[];
  policy: ReviewPolicy;
  generation: number;
  cost: { tokens: number; calls: number; unknown: number };
  results: { state: string; count: number }[];
};
function ReaderChecks({ data }: { data: PolicyResponse }) {
  const [url, setUrl] = useState("");
  const [project, setProject] = useState("");
  const check = useMutation({
    mutationFn: (kind: "file" | "link") =>
      api<{ message: string }>("/api/review/check-reader", {
        method: "POST",
        body: kind === "file" ? { kind } : { kind, url: url.trim(), ...(project ? { projectId: project } : {}) },
      }),
  });
  if (!data.readers) return null;
  const hosts = [...new Set([...data.readers.hosts, ...data.policy.approvedHosts])];
  const bindings = data.github?.bindings ?? [];
  return (
    <details className="reader-checks">
      <summary>附件与链接 · {data.readers.file ? "已配置文件识别" : "文件识别未就绪"}</summary>
      <p>审核时自动核对本次提交的材料。下方可用示例文字或指定链接排查读取问题，日常使用无需操作。</p>
      <p>
        文档与图片 · {data.readers.file ? "可识别" : "服务未配置"} · PDF、DOCX、XLSX、PPTX、图片识别、文本
      </p>
      <button type="button" disabled={check.isPending} onClick={() => check.mutate("file")}>
        测试文本读取
      </button>
      <p>网页 · {data.policy.external ? hosts.join("、") || "尚未授权域名" : "已关闭"}</p>
      <p>
        腾讯文档与表格 ·{" "}
        {data.readers.tencent
          ? hosts.includes("docs.qq.com") && data.policy.external
            ? "已配置，提交链接可检查访问权限"
            : "尚未启用 docs.qq.com"
          : "私有文档需另行授权，暂可上传导出的 PDF 或表格"}
      </p>
      {bindings.length > 0 ? (
        <label>
          只读仓库所属项目
          <select
            value={project}
            onChange={(e) => {
              setProject(e.target.value);
              check.reset();
            }}
          >
            <option value="">按当前项目规则</option>
            {bindings.map((b) => (
              <option key={b.project + "/" + b.repo} value={b.project}>
                {b.repo} · 已映射 {b.mappedMembers} 人
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label>
        粘贴链接，确认平台能否读取正文
        <input
          type="url"
          inputMode="url"
          value={url}
          placeholder="https://"
          autoComplete="off"
          disabled={check.isPending}
          onChange={(e) => {
            setUrl(e.target.value);
            check.reset();
          }}
        />
      </label>
      <button
        type="button"
        disabled={check.isPending || !url.trim() || !data.policy.external}
        onClick={() => check.mutate("link")}
      >
        测试访问
      </button>
      {!data.policy.external && <small>请先在“规则、授权与回退”中启用外链核验并保存。</small>}
      <p role="status">{check.isPending ? "正在核对访问权限和正文…" : check.data?.message}</p>
      {check.error && <p role="alert">{check.error.message}</p>}
    </details>
  );
}

function EditPolicy({ data }: { data: PolicyResponse }) {
  const client = useQueryClient(),
    [p, set] = useState(data.policy),
    [open, setOpen] = useState(false);
  const [restore, setRestore] = useState<{ generation: number; policy: ReviewPolicy } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const preview = restore?.policy ?? p;
  const validation = reviewPolicySchema.safeParse(p);
  const modes = { off: "人工接管", shadow: "模拟运行", active: "自动运行" };
  const changed = (policy: ReviewPolicy) =>
    (Object.keys(data.policy) as (keyof ReviewPolicy)[]).filter(
      (key) => JSON.stringify(policy[key]) !== JSON.stringify(data.policy[key]),
    );
  const display = (value: ReviewPolicy[keyof ReviewPolicy]) => {
    if (typeof value === "boolean") return value ? "开启" : "关闭";
    if (Array.isArray(value))
      return (
        value
          .map((row) =>
            typeof row === "string" ? row : row.repo + "（" + Object.values(row.accounts).join("、") + "）",
          )
          .join("、") || "未设"
      );
    if (value === "off" || value === "shadow" || value === "active") return modes[value];
    return String(value ?? "") || "未设";
  };
  const close = () => {
    setOpen(false);
    setRestore(null);
  };
  const update = useMutation({
    mutationFn: (policy: ReviewPolicy) =>
      api("/api/review/policy", { method: "PUT", body: { policy, generation: data.generation } }),
    onSuccess: async () => {
      close();
      await client.invalidateQueries({ queryKey: ["review-policy"] });
      await client.invalidateQueries({ queryKey: ["review-intake"] });
    },
  });
  const counts = [
    ["contextTokens", "单次上下文预算（Token）", "审核和对话共用此上限，包含输入、思考和输出。对话按问题挑选资料，实际容量还受模型限制。", 4096, 2000000],
    ["dailyCalls", "24 小时内最多调用次数", "全组织共用。分批读取和独立复查分别计次，用尽后暂停并自动检查额度。", 0, 10000],
    ["monthlyTokens", "31 天审核总预算（Token）", "统计最近 31 天已用和预留的用量。与普通 AI 对话分开计算。", 0, 1000000000],
    ["continuousHours", "连续工作多久需要复核（小时）", "达到阈值时结合个人习惯和休息记录加查，不直接判定异常。", 1, 16],
    ["dailyHours", "单日累计多久需要复核（小时）", "结合成员时区和跨天记录核对当日工作量。", 1, 24],
    ["rollout", "允许自动处理的比例（%）", "100 表示全部符合条件的申请均可自动处理，证据不足仍转人工。", 0, 100],
  ] as const;
  const toggles = [
    ["approve", "常规工时自动批准"],
    ["requireResult", "提交需写工作结果"],
    ["returnMissing", "两轮确认具体缺口后退回原单补正"],
    ["pauseOnAppeal", "申诉期间暂停补正倒计时"],
    ["expense", "允许自动批准授权范围内的报销"],
    ["returnOverclaim", "报销双核确认超额后退回首轮申请"],
    ["external", "核验授权外链"],
    ["emails", "启用合并邮件"],
    ["planning", "日历计划建议"],
    ["holdExport", "暂停薪资交接导出"],
  ] as const;
  return (
    <section className="rv rv-policy">
      <div className="rv-line">
        <h3>审核与成本</h3>
        <span>
          第 {data.generation} 版 · {modes[data.policy.mode]}
        </span>
        <button
          disabled={update.isPending}
          onClick={() =>
            update.mutate({
              ...data.policy,
              mode: "off",
              approve: false,
              returnMissing: false,
              expense: false,
              returnOverclaim: false,
              emails: false,
              external: false,
              planning: false,
              holdExport: true,
            })
          }
        >
          立即暂停并交回人工
        </button>
      </div>
      <p>
        {data.policy.mode !== "off" && <span className="block">
          新提交或重新提交后，先由人工处理 {data.policy.delayMinutes} 分钟。到期仍待审批时，AI 接手核验。
          {!data.results.length && "当前版本暂无审核任务。仍在等待审批的原单会按各自的提交时间检查。"}
        </span>}
        近 31 天 {data.cost.calls} 次核验 · 已用及预留 {Number(data.cost.tokens).toLocaleString()} /{" "}
        {data.policy.monthlyTokens.toLocaleString()} Token · {data.cost.unknown} 次未取得完整回执
      </p>
      {Number(data.cost.tokens) >= 0.8 * p.monthlyTokens && (
        <p className="rv-caution">审核预算已接近或达到上限，请核对额度。用尽后将暂停调用，额度恢复后自动续审。</p>
      )}
      <progress
        value={Math.min(Number(data.cost.tokens), data.policy.monthlyTokens)}
        max={data.policy.monthlyTokens || 1}
      />
      <ReviewFlow policy={data.policy}/>
      {data.github && (
        <CompanyRepositories
          status={data.github}
          bindings={p.githubBindings}
          enabled={p.external}
          pending={update.isPending}
          dirty={changed(p).some((k) => k === "githubBindings" || k === "external")}
          onChange={(githubBindings) => set({ ...p, githubBindings })}
          onToggle={(external) => set({ ...p, external })}
          onConfirm={() => setOpen(true)}
        />
      )}
      <ReaderChecks data={data} />
      <p>{data.results.map((r) => (states[r.state] ?? r.state) + " " + r.count).join(" · ")}</p>
      <details>
        <summary>规则、授权与回退</summary>
        {!!data.revisions?.length && (
          <div className="policy-history">
            <h4>历史规则</h4>
            {data.revisions.slice(0, expanded ? undefined : 3).map((v) => {
              const policy = { ...data.policy, ...v.policy };
              const keys = changed(policy);
              return (
                <div key={v.generation} className="revision-row">
                  <div>
                    <b>
                      第 {v.generation} 版 · {modes[policy.mode]}
                    </b>
                    <small>
                      {date(v.createdAt)} · {policy.delayMinutes} 分钟后接手 · 覆盖 {policy.rollout}%
                    </small>
                  </div>
                  <button
                    type="button"
                    disabled={update.isPending || !keys.length}
                    onClick={() => {
                      setRestore({ generation: v.generation, policy });
                      setOpen(true);
                    }}
                  >
                    {keys.length ? "对比并恢复 · " + keys.length + " 处差异" : "与当前相同"}
                  </button>
                </div>
              );
            })}
            {data.revisions.length > 3 && (
              <button type="button" onClick={() => setExpanded(!expanded)}>
                {expanded ? "收起历史" : "查看其余 " + (data.revisions.length - 3) + " 版"}
              </button>
            )}
          </div>
        )}
        <h4>审核与预算</h4>
        <div className="rv-grid">
          <label>
            审核模式
            <select value={p.mode} onChange={(e) => set({ ...p, mode: e.target.value as ReviewPolicy["mode"] })}>
              <option value="off">停用模型审核</option>
              <option value="shadow">模拟 · 只记录建议</option>
              <option value="active">自动 · 按授权执行</option>
            </select>
          </label>
          <label>
            人工优先时间（分钟）
            <input type="number" min={1} max={10080} step={1} list="delay-suggestions"
              value={Number.isNaN(p.delayMinutes) ? "" : p.delayMinutes}
              onChange={e => set({ ...p, delayMinutes: e.target.valueAsNumber })}/>
            <datalist id="delay-suggestions">{[15,20,30,60].map(n => <option key={n} value={n}/>)}</datalist>
            <small>每张单单独计时，1 至 10080 分钟。到期仍待审批才由 AI 接手。</small>
          </label>
          {counts.map(([k, l, hint, min, max]) => (
            <label key={k}>
              {l}
              <input
                type="number"
                min={min}
                max={max}
                value={p[k]}
                onChange={(e) => set({ ...p, [k]: Number(e.target.value) })}
              />
              <small className="text-xs leading-5 text-[var(--text-muted)]">{hint}</small>
            </label>
          ))}
        </div>
        <TimingSettings policy={p} change={set}/>
        <h4>适用范围与证据</h4>
        <p>复核模型留空时，原模型会再核对一次。自动报销仅在类别、币种、周期和金额都符合授权时生效。</p>
        <div className="rv-grid">
          {(
            [
              ["projectId", "项目 ID · 留空覆盖全部"],
              ["secondModel", "复核模型名称（可选，同一供应商）"],
              ["expenseCategory", "报销标题的【类别】"],
              ["expenseLimit", "报销上限"],
              ["currency", "币种"],
              ["periodId", "报销归属周期 ID"],
            ] as const
          ).map(([k, l]) => (
            <label key={k}>
              {l}
              <input
                value={p[k] ?? ""}
                onChange={(e) =>
                  set({ ...p, [k]: e.target.value || (["projectId", "periodId"].includes(k) ? null : "") })
                }
              />
            </label>
          ))}
          <label>
            授权网页域名
            <textarea
              value={(p.approvedHosts ?? []).join("\n")}
              placeholder="每行一个完整域名，不含路径和通配符"
              onChange={(e) => set({ ...p, approvedHosts: e.target.value.split(/[\n，,]/) })}
              onBlur={() =>
                set({
                  ...p,
                  approvedHosts: [
                    ...new Set((p.approvedHosts ?? []).map((host) => host.trim().toLowerCase()).filter(Boolean)),
                  ],
                })
              }
            />
          </label>
        </div>
        <h4>自动处理权限</h4>
        <div className="rv-grid rv-switches">
          {toggles.map(([k, l]) => (
            <label key={k} className="rv-switch">
              <input
                type="checkbox"
                role="switch"
                checked={p[k]}
                onChange={(e) => set({ ...p, [k]: e.target.checked })}
              />
              {l}
            </label>
          ))}
        </div>
        {!validation.success && <p role="alert">请检查{validation.error.issues.map(v =>
          [...ruleFields,...counts].find(f => f[0] === v.path[0])?.[1] ??
            (v.path[0] === "retrySeconds" ? "重试间隔" : v.path[0] === "delayMinutes" ? "人工优先时间" : "范围及授权")
        ).join("、")}的格式与范围。</p>}
        <button className="rv-primary" disabled={update.isPending || !validation.success} onClick={() => setOpen(true)}>
          核对并保存
        </button>
      </details>
      {update.error && <p role="alert">{update.error.message}</p>}
      <WorkspaceDialog
        open={open}
        title={restore ? "恢复第 " + restore.generation + " 版规则" : "确认审核策略"}
        top
        busy={update.isPending}
        onClose={close}
      >
        <div className="rv policy-comparison">
          {restore && (
            <p>
              第 {data.generation} 版 → 第 {data.generation + 1} 版，保留全部历史。取消后仍可继续编辑原草稿。
            </p>
          )}
          <p>
            {preview.mode === "off" ? "在途审核停止并交回人工。" : "旧任务停止，授权范围内尚未处理的原单按原提交时间重新排队。"}
            {preview.mode === "active" ? "自动处理会影响真实审批和薪资计入范围。" : "不会自动改变审批结果。"}
          </p>
          <p>
            {preview.mode !== "off" ? "已授权的必要工作信息和证据正文将交由组织配置的模型处理。" : ""}
            {preview.emails ? "离线未读的关键事项将发至本人已验证邮箱。" : ""}
          </p>
          <p>
            生效范围 · {preview.projectId ?? "本组织"} · {preview.rollout}% · 每日 {preview.dailyCalls} 次
          </p>
          <p>本次变更</p>
          {changed(preview).map((k) => (
            <p className="revision-diff" key={k}>
              <b>
                {[...toggles, ...counts, ...ruleFields].find((v) => v[0] === k)?.[1] ??
                  (
                    {
                      mode: "审核模式",
                      retrySeconds: "自动重试间隔（秒）",
                      approvedHosts: "授权网页域名",
                      githubBindings: "公司私库与成员授权",
                      delayMinutes: "人工优先时间（分钟）",
                      projectId: "项目",
                      secondModel: "复核模型",
                      expenseCategory: "费用类别",
                      expenseLimit: "费用上限",
                      currency: "币种",
                      periodId: "计入周期",
                    } as Record<string, string>
                  )[k]}
              </b>
              <span>{display(data.policy[k])}</span> → <strong>{display(preview[k])}</strong>
            </p>
          ))}
          <button className="rv-primary" disabled={update.isPending} onClick={() => update.mutate(preview)}>
            {restore ? "确认恢复为第 " : "确认保存第 "}
            {data.generation + 1} 版
          </button>
          <button type="button" disabled={update.isPending} onClick={close}>
            取消
          </button>
          {update.error && <p role="alert">{update.error.message}</p>}
        </div>
      </WorkspaceDialog>
    </section>
  );
}
export function ReviewSettings() {
  const q = useQuery({ queryKey: ["review-policy"], queryFn: () => api<PolicyResponse>("/api/review/policy") });
  return q.data?.policy && q.data.cost && q.data.results ? (
    <>
      <section className="rv rv-templates">
        <ReviewTemplates />
      </section>
      <EditPolicy key={q.data.generation} data={q.data} />
    </>
  ) : q.error ? (
    <p role="alert">{q.error.message}</p>
  ) : null;
}
export function WorkHint({
  draft,
  breaks,
  evidence,
  existing = false,
  intake,
  step,
  onUse,
}: {
  draft: { startAt: string; endAt: string; content: string; result: string };
  breaks: { startAt: string; endAt: string }[];
  evidence: { text: string; url: string; files: unknown[] };
  existing?: boolean;
  intake?: ReviewIntake | undefined;
  step?: "details" | "materials" | "both";
  onUse: (s: string) => void;
}) {
  const [ignored, ignore] = useState(""),
    [undo, setUndo] = useState<string | null>(null);
  const hints: string[] = [];
  let net = 0;
  try {
    const span = (v: { startAt: string; endAt: string }) => ({
      startAt: zonedInputToDate(v.startAt),
      endAt: zonedInputToDate(v.endAt),
    });
    net = calculateWorkDuration(span(draft), breaks.filter((b) => b.startAt || b.endAt).map(span)).netSeconds;
  } catch {
    if (draft.startAt && draft.endAt) hints.push("请核对起止时间和休息区间，休息不得重叠。");
  }
  if (!draft.content.trim() && !hints.length) return null;
  hints.push(
    ...workDraftHints(
      draft,
      evidence,
      net,
      breaks.some((b) => !!b.startAt),
      existing,
      intake,
      step,
    ),
  );
  const key = hints.join("|");
  if ((!hints.length && undo === null) || (ignored === key && undo === null)) return null;
  return (
    <div className="rv rv-hint md:col-span-2">
      <p>
        {net > 0 ? "净时长 " + duration(net) + " · " : ""}
        {hints[0]}
      </p>
      {hints.length > 1 && (
        <details>
          <summary>另有 {hints.length - 1} 项建议</summary>
          {hints.slice(1).map((h) => (
            <p key={h}>{h}</p>
          ))}
        </details>
      )}
      {step !== "details" && evidence.text.trim() && undo === null && (
        <details>
          <summary>对照文字证据修改结果</summary>
          <p>原文 · {draft.result || "空"}</p>
          <p>候选 · {evidence.text.slice(0, 500)}</p>
          <button
            type="button"
            onClick={() => {
              setUndo(draft.result);
              onUse(evidence.text.slice(0, 500));
            }}
          >
            已核实，采用摘录
          </button>
        </details>
      )}
      {undo !== null ? (
        <button
          type="button"
          onClick={() => {
            onUse(undo);
            setUndo(null);
          }}
        >
          撤销采用
        </button>
      ) : (
        <button type="button" onClick={() => ignore(key)}>
          收起建议
        </button>
      )}
    </div>
  );
}

export interface Workload {
  checked: number;
  memberDays: number;
  dailyHours: number;
  members: {
    membershipId: string;
    displayName: string;
    coverage: number;
    activeDays: number;
    meanSeconds: number | null;
    habits?: {
      accepted: number;
      average: number;
      median: number;
      p90: number;
      overnight: number;
      withBreaks: number;
      sufficient: boolean;
    } | null;
    flags: string[];
    continuous: number;
    rolling: number;
    longDays: {
      date: string;
      declared: number;
      seconds: number;
      overlap: number;
      segments: number;
      high: boolean;
    }[];
  }[];
}
export function WorkloadPanel({ value }: { value?: Workload }) {
  if (!value?.checked || !value.members?.length) return null;
  const days = value.members.flatMap((m) => m.longDays);
  const high = days.filter((d) => d.high).length;
  const overlap = days.filter((d) => d.overlap > 0).length;
  return (
    <details className="rv rv-planner">
      <summary>
        工时分布 · 已核算 {value.checked} 条提交，覆盖 {value.memberDays} 个人日 · {high} 个达到 {value.dailyHours}{" "}
        小时 · {overlap} 个时段有交叠的工作日
      </summary>
      <p>按组织当地日期拆分，扣除已填休息并合并重叠区间。跨日和长时段仅供核对，不推断是否虚报。</p>
      {value.members.map((m) => (
        <details key={m.membershipId} className="rv-case">
          <summary>
            <span>
              <b>
                {m.displayName} · {m.activeDays} 个有记录日
              </b>
              <small>
                日均 {duration(m.meanSeconds ?? 0)} · 最长连续 {duration(m.continuous)}
              </small>
            </span>
            <em>{m.longDays.length} 日待核对</em>
          </summary>
          <p>
            滚动 24 小时最高 {duration(m.rolling)} · {m.coverage} 条提交
          </p>
          {m.habits && (
            <p>
              选定范围内完整的已批准记录 {m.habits.accepted} 条 · 每次平均 {duration(m.habits.average)} · 中位数{" "}
              {duration(m.habits.median)} · P90 {duration(m.habits.p90)} · 跨日 {m.habits.overnight} 条 · 记录休息{" "}
              {m.habits.withBreaks} 条{m.habits.sufficient ? "" : " · 仅描述样本，尚不足以判断习惯"}
            </p>
          )}
          {m.flags.length > 0 && <p>{m.flags.join("、")}</p>}
          {m.longDays.map((d) => (
            <p key={d.date}>
              {d.date} · 申报 {duration(d.declared)} · 去重 {duration(d.seconds)} · {d.segments} 段
              {d.overlap ? " · 重叠 " + duration(d.overlap) : ""}
            </p>
          ))}
        </details>
      ))}
    </details>
  );
}
