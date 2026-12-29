import { receiptSupports, supportedTestLocations } from "./github-test-receipts.js";
import { corroborateTests, processTraces, type ProcessTrace } from "./process-check.js";
import { linkBranchHistory, type BranchHistory } from "./branch-history.js";
import { reportMatches, submittedReport } from "./submitted-report.js";
import { claimsRelease, releaseReading, verifiedReleases, type ReleaseTrace } from "./release-evidence.js";
import { commitExcerpts } from "./focused-evidence.js";
import { linkedClaim } from "./corroboration.js";
import { submittedCommits, submittedGitMarkers, submittedUrls } from "./submitted-references.js";
import { changeTimeline, type CodeTimeline } from "./workload.js";
import { maskEvidence } from "./github-files.js";
import { and, asc, eq, gt, gte, inArray, isNull, lt } from "drizzle-orm";
import { type Database, type EffectiveAiProvider } from "@workbench/db";
import { assistantMeetings as meetings, projects, projectActivityLog as events, projectMembers, type workSessions } from "@workbench/db/schema";
import type { ReviewPolicy } from "@workbench/shared";
import { actorScope, authorizedBinding, openReadOnlyRepository, type ChangeSummary } from "./github-activity.js";
import { repositoryAccess } from "./company-github.js";
import type { Reading } from "./evidence.js";
import { digest } from "./lifecycle.js";
import { MaterialUnavailable } from "./material-unavailable.js";
import { runTools, type RequestTurn, type ToolSet, type Trace } from "./tool-loop.js";

type Work = typeof workSessions.$inferSelect;
type Session = Awaited<ReturnType<typeof openReadOnlyRepository>>;
type Lookup = { scope: "submitted" | "repository" | "discovery" | "context"; tools: Trace[]; planner: string; calendar?: { count: number; overlapMinutes: number; partial: boolean; notes?: number; related?: number; resultMatches?: number };
  activity?: { type: string; at: string; subject: string; action: string; version: number | null }[];
  repositories?: string[];
  releases?: ReleaseTrace;
  github?: {
    testLogs?: { attempted:number; unavailable:number; matched:number };
    branchHistory?: { pushes:number; matched:number; partial:boolean }[];
    pace?: CodeTimeline;
    named?: Awaited<ReturnType<Session["named"]>>;
    packageLocations?: string[];
    testLocations?: string[];
    processes?: ProcessTrace[];
    report?: ReturnType<typeof reportMatches> | undefined;
    branchCount: number; headsRead: number; count: number; complete: boolean; inspected: number;
    commits: Pick<ChangeSummary, "strong" | "corroborated" | "meaningfulLines" | "substantive" | "sha" | "authored" | "committed" | "branches" | "files" | "additions" | "deletions" | "generated" | "tests" | "passed" | "checks" | "merge" | "reviewed">[];
    reason?: string;
  };
};
export function classifyWork(text: string) {
  const unlinked = text.replace(/https?:\/\/\S+/gi, " ");
  if (/不涉及(?:代码|开发)|(?:无需|未|没有|不需|不用)(?:更新|改动|提交|推送)(?:任何)?(?:代码|分支)/.test(unlinked) &&
      !/github\.com\//i.test(text)) return "other";
  if (/github\.com\/|代码|编程|分支|私库|仓库|提[交了]{1,2}.{0,4}(?:git|版本)|开发|接口|前端|后端|联调|调试|修复|重构|部署|构建|工程化|数据库|脚本|单元测试|回归测试|编译|组件|功能实现|编写.*程序|上线|合并请求|\b(?:git(?:hub)?|commit|pr|ci|bug|api|push|sql|react|css|python|typescript|java)\b|\.(?:tsx?|jsx?|py|vue)\b/i.test(text))
    return "code";
  if (/会议|开会|例会|访谈|录制|授课|报销|发票|剪辑|文档|表格|课件|课程|培训|宣传|招募|文案|拍摄|海报|手册|协议|合同|图片|排版|资料|报告|直播|教学|笔记|文章|运营|整理|排班|腾讯文档|docs\.qq\.com/i.test(text)) return "other";
  return "unknown";
}

// Routing depends only on what the applicant actually submitted. Neither
// OCR, earlier projects, plans nor external text may opt a user into a repo.
export function sourceScope(task: string, supplied: boolean): Lookup["scope"] {
  const links = submittedUrls(task);
  if (links.some(link => URL.parse(link)?.hostname === "github.com") || submittedGitMarkers(task).length || submittedCommits(task).length)
    return "repository";
  const text = task.replace(/https?:\/\/\S+/gi, " ");
  const clauses = text.split(/[，,。；;！\n]/);
  const negative = /(?:未|没|无须|无需|不(?:用|曾|需|涉及|打算)|仅在本地|尚未|并非|暂不|计划|打算|准备|下次|稍后|明天|预计|如果|待提交|待推送|本地调试|仅本地|not (?:pushed|committed)|no (?:commit|push))/i;
  const gitAction = /(?:提交|推送|合并|更新|创建|新建|推至|推到).{0,14}(?:代码|分支|仓库|github|\bpr\b)|(?:分支|代码|仓库).{0,8}(?:已提交|已合并|已推送)|\b(?:git (?:push|commit)|pushed|committed|merged|pr\s*#?\d+)\b/i;
  if (clauses.some(c => !negative.test(c) && gitAction.test(c))) return "repository";
  if (supplied || links.length) return "submitted";
  if (clauses.some(c => negative.test(c) && /分支|提交|仓库|推送|本地|git|commit|push/i.test(c))) return "context";
  if (/文档|截图|课件|讲义|会议|开会|例会|沟通|讨论|手册|指南|授课|录制|流程图|原型设计|设计稿|访谈|拍摄|运营|排版/.test(text) && !/编写代码|写入代码|代码改动|实现了接口/.test(text))
    return "context";
  return classifyWork(task) === "code" ? "discovery" : "context";
}

export async function projectEvents(db: Pick<Database, "select">, work: Work, projectIds: string[]) {
  if (!projectIds.length) return [];
  const rows = await db.select({ type: events.activityType, at: events.createdAt,
    kind: events.entityType, version: events.entityVersion, details: events.details }).from(events)
    .innerJoin(projects, eq(projects.id, events.projectId))
    .innerJoin(projectMembers, and(eq(projectMembers.projectId, projects.id), eq(projectMembers.membershipId, work.membershipId)))
    .where(and(eq(projects.organizationId, work.organizationId), isNull(projects.deletedAt), isNull(projects.archivedAt),
      isNull(projectMembers.leftAt), inArray(events.projectId, projectIds), eq(events.actorMembershipId, work.membershipId),
      gte(events.createdAt, work.startAt), lt(events.createdAt, work.endAt)))
    .orderBy(asc(events.createdAt), asc(events.id)).limit(51);
  return rows.map(row => {
    // Never include membership changes, participant names or raw before/after objects.
    const d = (row.details || {}) as Record<string, unknown>;
    const after = d.after as Record<string, unknown> | undefined;
    const clean = (value: unknown) => typeof value === "string" ? maskEvidence(value).slice(0, 180) : "";
    const node = row.kind === "project_node";
    return { type: row.type, at: row.at.toISOString(), version: row.version,
      subject: node ? clean(d.title ?? after?.title) : "",
      action: node ? clean(d.changeSummary ?? after?.status) : "" };
  });
}

// Meeting notes are scoped to their owner. Compare locally, never disclose
// the text, title, people, or links to the model or an organization reviewer.
export function meetingContext(rows: {minutes:string}[], subject: string, outcome: string) {
  const notes = rows.map(row => row.minutes?.trim()).filter(Boolean);
  const related = notes.filter(s => linkedClaim(subject, subject, [s]));
  const resultMatches = related.filter(s => linkedClaim(subject, outcome, [s])).length;
  return { notes: notes.length, related: related.length, resultMatches };
}

async function calendar(db: Database, work: Work) {
  const rows = await db.select({ start: meetings.startAt, end: meetings.endAt, minutes: meetings.minutes }).from(meetings)
    .where(and(eq(meetings.organizationId, work.organizationId), eq(meetings.membershipId, work.membershipId),
      isNull(meetings.cancelledAt), gt(meetings.endAt, work.startAt), lt(meetings.startAt, work.endAt)))
    .orderBy(asc(meetings.startAt)).limit(51);
  let through = +work.startAt, overlap = 0;
  for (const row of rows) {
    const end = Math.min(+work.endAt, +row.end);
    overlap += Math.max(0, end - Math.max(through, +row.start));
    through = Math.max(through, end);
  }
  return { ...meetingContext(rows, work.content, work.result), count: rows.length, overlapMinutes: Math.floor(overlap / 60000), partial: rows.length > 50 };
}

const concise = (d: ChangeSummary) => ({
  strong: d.strong, corroborated:d.corroborated, meaningfulLines:d.meaningfulLines, substantive:d.substantive,
  sha: d.sha, authored: d.authored, committed: d.committed, branches: d.branches,
  files: d.files, additions: d.additions, deletions: d.deletions, tests: d.tests, generated: d.generated,
  checks: d.checks, passed: d.passed, merge: d.merge, reviewed: d.reviewed,
  ...(d.families ? { families:d.families } : {}),
  ...(d.receipts?.length ? { receipts:d.receipts } : {}),
});

// Only search texts fetched through the organization's approved readers.
// No employee query, credential or private code is sent to a search engine.
export function searchEvidence(submitted: Reading[], keyword: string) {
  const needle = keyword.trim().toLowerCase();
  const hits: { material: number; part: number; at: string; excerpt: string }[] = [];
  if (needle.length < 2) return hits;
  for (const [i, reading] of submitted.entries()) {
    for (const [j, p] of reading.parts.entries()) {
      const at = p.text.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      hits.push({ material: i + 1, part: j + 1, at: p.at,
        excerpt: p.text.slice(Math.max(0, at - 100), at + needle.length + 120) });
      if (hits.length === 8) return hits;
    }
  }
  return hits;
}

export async function investigate(input: {
  db: Database; work: Work; projectIds: string[]; policy: ReviewPolicy; provider: EffectiveAiProvider;
  branchHistory?: BranchHistory[];
  submitted: Reading[]; claim: string; task: string; supplied: boolean; request: RequestTurn;
}) {
  const { db, work, policy, provider, submitted, claim } = input;
  const projectIds = input.projectIds.filter(id => !policy.projectId || id === policy.projectId);
  const direct = sourceScope(input.task, input.supplied);
  const report = direct === "submitted" ? submittedReport(input.task, submitted) : undefined;
  const scope = report ? "discovery" : direct;
  const checkRepository = scope === "repository" || scope === "discovery";
  const meeting = (scope === "context" && !input.supplied) || /会议|例会|开会|沟通|讨论|评审|同步会|碰头|meeting/i.test(input.task);
  const selected = [...new Set(submittedUrls(input.task).flatMap(link => {
    const u = URL.parse(link);
    if (!u || u.hostname !== "github.com" || u.protocol !== "https:" ||
        u.search || u.hash || u.port || u.username || u.password) return [];
    return /^\/([\w-]+\/[\w.-]+)(?:\/|$)/.exec(u.pathname)?.[1]?.toLowerCase() ?? [];
  }))];
  const explicit = submittedUrls(input.task).some(link => URL.parse(link)?.hostname === "github.com");
  const permitted = checkRepository && policy.external && (!explicit || selected.length)
    ? await Promise.all((selected.length ? selected : [undefined]).map(name => authorizedBinding(db, work, projectIds, policy, name))) : [];
  const bindings = permitted.filter(b => !!b);
  const binding = bindings[0];
  const log: Lookup = { scope, tools: [], planner: "not_needed" };
  const tools: ToolSet = {};
  let via: Trace["via"] = "model";
  let session: Omit<Session, "named"|"receipts"> | undefined;
  const repositories = new Map<string, Session>();
  const repoBySha = new Map<string, string>();
  let partial = false;
  const details = new Map<string, ChangeSummary>();
  const attempted = new Set<string>();
  const warnings: string[] = [];
  const unreadable = (e: unknown) => {
    if ((e as { retryable?: boolean })?.retryable || e instanceof TypeError ||
        (e as Error)?.name === "TimeoutError") throw e;
    partial = true;
    return e instanceof MaterialUnavailable ? e.message : "仓库响应未能通过完整性核对";
  };

  if (binding) tools.find_my_github_commits = async () => {
    if (log.github) return log.github;
    const namedRefs = submittedCommits(input.task);
    let named: Awaited<ReturnType<Session["named"]>> | undefined;
    const branchHistory: { pushes:number; matched:number; partial:boolean }[] = [];
    try {
      for (const repo of bindings) {
        const opened = await openReadOnlyRepository(repo, work, report?.branches);
        if (namedRefs.length && bindings.length === 1 && permitted.length === 1 && !report) {
          named = await opened.named(namedRefs, claim);
          if (named.omitted || named.rows.some(r => r.status === "unresolved" || r.status === "identity_unconfirmed"))
            warnings.push("原单中的部分版本号未能匹配该仓库和本人账号，已单独核对其他来源");
        }
        const linked = await linkBranchHistory(input.branchHistory ?? [],repo.repo,opened.index,
          refs => opened.named(refs,claim));
        if (linked) {
          branchHistory.push(linked);
          if (linked.partial) warnings.push("分支历史只覆盖了部分推送，已保留可核实的提交和其他材料");
        }
        repositories.set(repo.repo, opened);
        for (const commit of opened.index.commits) {
          if (!repoBySha.has(commit.sha)) repoBySha.set(commit.sha, repo.repo);
        }
      }
      log.repositories = [...repositories.keys()];
      const indexes = [...repositories.values()].map(s => s.index);
      const index = {
        branchCount: indexes.reduce((sum, r) => sum + r.branchCount, 0),
        headsRead: indexes.reduce((sum, r) => sum + r.headsRead, 0),
        commits: [...new Map(indexes.flatMap(i => i.commits).map(row => [row.sha, row])).values()],
        complete: indexes.every(i => i.complete) && permitted.length === bindings.length,
      };
      const find = (sha: string) => repositories.get(repoBySha.get(sha)!)!;
      session = { index, inspect: (c, text) => find(c.sha).inspect(c, text), page: (sha, page) => find(sha).page(sha, page) };
    } catch (e) {
      const reason = unreadable(e);
      log.github = { count: 0, complete: false, branchCount: 0, headsRead: 0, commits: [], inspected: 0, reason };
      log.tools.push({ tool: "find_my_github_commits", via, status: "error" });
      return { reason };
    }
    const { commits, complete, branchCount, headsRead } = session.index;
    log.github = { count: commits.length, complete, branchCount, headsRead, commits: [], inspected: 0,
      ...(branchHistory.length ? { branchHistory } : {}),
      ...(named ? { named } : {}), report: report && reportMatches(report, commits) };
    log.tools.push({ tool: "find_my_github_commits", via, count: commits.length, status: !complete ? "partial" : commits.length ? "ok" : "empty" });
    if (commits.length) tools.inspect_commit_changes = async ({ sha }) => {
      const selected = commits.filter(c => !sha || c.sha === sha);
      if (!selected.length) return { error: "仅允许检查本次实际检索到的提交" };
      let newReads = 0;
      for (const commit of selected) {
        if (attempted.has(commit.sha)) continue;
        if (attempted.size >= 40) { partial = true; break; }
        attempted.add(commit.sha);
        try {
          const result = await session!.inspect(commit, claim);
          details.set(commit.sha, result);
          newReads++;
          if (!result.reviewed) partial = true;
        } catch (e) {
          log.github!.reason = unreadable(e);
        }
      }
      if (newReads || selected.some(c => !details.has(c.sha))) {
        log.tools.push({ tool: "inspect_commit_changes", via, status: partial ? "partial" : "ok", count: newReads });
      }
      if (details.size) tools.list_changed_files = async ({ sha, page }) => {
        const files = sha && details.has(sha) ? session?.page(sha, page!) : undefined;
        log.tools.push({ tool: "list_changed_files", via, status: files?.length ? "ok" : "empty", count: files?.length ?? 0 });
        return files?.length ? { files, page, total: details.get(sha!)!.files } : { error: "该提交或页码不在本次核验范围内" };
      };
      return { count: selected.length, partial, samplesOnly: selected.length > 4, inspected: details.size,
        changes: selected.slice(0, sha ? 1 : 4).map(c => {
          const row = details.get(c.sha);
          return row && { ...concise(row), matches:row.matches, paths:row.paths, locations:row.locations.slice(0,3) };
        }) };
    };
    return { count: commits.length, complete, branchCount, headsRead, named, commits: commits.slice(0, 20).map(({ sha, title, committed }) => ({ sha, title, committed })) };
  };
  // Only a single, explicit, currently authorized repository can opt in.
  // Neither an OCR result, a default coding project nor a branch guess can.
  if (binding && binding.repositoryId && selected.length === 1 && bindings.length === 1 &&
      selected[0] === binding.repo.toLowerCase() && claimsRelease(work.content + "\n" + work.result)) {
    tools.check_project_releases = async () => {
      if (log.releases) return log.releases;
      if (!log.github) await tools.find_my_github_commits!({});
      if (!repositories.has(binding.repo)) {
        log.tools.push({ tool:"check_project_releases", via, status:"error" });
        return { unavailable:true };
      }
      const trace = await verifiedReleases(db,work,binding);
      log.releases = trace;
      log.tools.push({ tool:"check_project_releases", via, status:trace.partial ? "partial" :
        trace.observed.length ? "ok" : "empty", count:trace.observed.length });
      return trace;
    };
  }
  if (projectIds.length) tools.check_project_activity = async () => {
    const rows = await projectEvents(db, work, projectIds);
    log.activity = rows;
    log.tools.push({ tool: "check_project_activity", via, status: rows.length > 50 ? "partial" : rows.length ? "ok" : "empty", count: rows.length });
    return { events: rows.slice(0, 50), truncated: rows.length > 50 };
  };
  if (meeting) tools.check_meeting_overlap = async () => {
    log.calendar = await calendar(db, work);
    log.tools.push({ tool: "check_meeting_overlap", via, status: log.calendar.partial ? "partial" : log.calendar.count ? "ok" : "empty", count: log.calendar.count });
    return log.calendar;
  };
  const searchable = submitted.some(m => m.parts.length > 1 || m.parts.some(p => p.text.length > 500));
  if (searchable) tools.search_evidence = async ({ keyword }) => {
    const hits = searchEvidence(submitted, keyword!);
    log.tools.push({ tool: "search_evidence", via, status: hits.length ? "ok" : "empty", count: hits.length });
    return { hits, limited: hits.length === 8 };
  };
  if (submitted.length && (binding || projectIds.length || meeting || searchable))
    tools.read_evidence_section = async ({ material, part }) => {
      const section = submitted[material! - 1]?.parts[part! - 1];
      const status = !section ? "error" : section.text.length > 2000 ? "partial" : "ok";
      log.tools.push({ tool: "read_evidence_section", via, status });
      return section ? { at: section.at, excerpt: section.text.slice(0, 2000), clipped: status === "partial" } : { error: "材料或位置不在本次授权范围" };
    };
  const query = {
    scope, task: claim.slice(0, 2400), start: work.startAt, end: work.endAt, netSeconds: work.netSeconds,
    materials: submitted.map((m, i) => ({ material: i + 1, source: m.source, parts: m.parts.length, preview: m.parts[0]?.text.slice(0, 140) })),
  };
  try {
    // Every original is already read. Avoid paying for round after round of
    // re-reading a small screenshot or a set of files already inspected.
    const located = () => {
      const trace = log.tools.filter(t => t.via === "model");
      const done = (!binding || !!log.github && attempted.size >= log.github.count) &&
        (!meeting || !!log.calendar) && (!projectIds.length || !!log.activity);
      const hits = trace.filter(t => (t.tool === "search_evidence" || t.tool === "read_evidence_section") &&
        t.status === "ok").length;
      return (done && hits >= (submitted.some(r => r.parts.length > 120) ? 3 : 2)) ||
        (trace.length >= 4 && (!binding || !!log.github));
    };
    log.planner = await runTools(provider, policy.contextTokens, query, tools, input.request, located);
  } catch (e) {
    if (e instanceof MaterialUnavailable || (e as { retryable?: boolean })?.retryable ||
        (e as Error)?.name === "TimeoutError" || e instanceof TypeError) throw e;
    log.planner = "failed";
  }
  // Minimum coverage is enforced even if a provider declines a tool, repeats
  // it, or only returns a final answer. Reuse completed lookups across rounds.
  via = "required";
  if (!log.github && tools.find_my_github_commits) await tools.find_my_github_commits({});
  if (scope === "repository" && (!policy.external || !binding || permitted.length !== bindings.length))
    warnings.push("未能匹配本人已授权的唯一业务仓库，需管理员核对账号和项目绑定");
  if (tools.inspect_commit_changes && attempted.size < (session?.index.commits.length ?? 0)) await tools.inspect_commit_changes({});
  if (tools.check_meeting_overlap && !log.calendar) await tools.check_meeting_overlap({});
  if (tools.check_project_activity && !log.activity) await tools.check_project_activity({});
  if (tools.check_project_releases && !log.tools.some(t => t.tool === "check_project_releases"))
    await tools.check_project_releases({});

  let reading: Reading | undefined;
  let scopeKey: string | undefined;
  let confirm: (() => Promise<void>) | undefined;
  const gh = log.github;
  if (gh && binding) {
    const inspected = [...details.values()].sort((a,b) => a.committed.localeCompare(b.committed) || a.sha.localeCompare(b.sha));
    gh.complete = gh.complete && !partial && inspected.length === gh.count;
    gh.inspected = inspected.length;
    // An optional log is supplemental. Missing permissions or expired links
    // do not turn a complete diff into a defect in the employee's material.
    if (gh.complete) for (const [repo,reader] of repositories) {
      const logs=await reader.receipts?.();
      if (!logs?.attempted) continue;
      const stats=gh.testLogs??={attempted:0,unavailable:0,matched:0};
      stats.attempted+=logs.attempted;
      stats.unavailable+=logs.blocked;
      for (const [sha,receipts] of logs.evidence) {
        const row=details.get(sha);
        if (!row || repoBySha.get(sha)!==repo) continue;
        // Prioritize failures before bounding the visible list. Truncation
        // must not hide a failure behind a long sequence of passing tests.
        const priority = (r:typeof receipts[number]) => !r.during ? 2 : r.status==="fail" || !r.jobPassed ? 0 : 1;
        row.receipts=receipts.sort((a,b) => priority(a)-priority(b)).slice(0,12);
        stats.matched+=row.receipts.length;
      }
    }
    const rows = gh.complete ? inspected.map(corroborateTests) : inspected;
    gh.testLocations = rows.flatMap(row=>supportedTestLocations(row.sha,row.receipts??[]));
    const processes = gh.complete ? processTraces(rows) : [];
    if (processes.length) gh.processes = processes;
    const testedHeads = new Set(rows.flatMap(row=>(row.receipts??[])
      .filter(r=>receiptSupports(row.receipts!,r)).map(r=>r.head)));
    gh.packageLocations = rows.filter(row => row.reviewed && row.committedInWindow && !row.merge &&
        (row.passed === row.checks || testedHeads.has(row.sha)) && row.generated === row.files)
      .flatMap(row => (row.dependencies ?? []).map(d => "GitHub 提交 " + row.sha.slice(0,12) + " · 依赖版本 " + d.name));
    gh.commits = rows.map(concise);
    gh.pace = changeTimeline(work, rows, gh.complete, policy.workReviewMinutes);
    if (gh.report && !gh.report.matchedInWindow) warnings.push("工作报告中的版本尚未与本人本时段改动交叉核实，已保留报告中的其他记录");
    if (!gh.complete) warnings.push(gh.reason || "部分分支或文件未能读完，当前统计只覆盖已查到的改动");
    if (rows.length) {
      scopeKey = digest(bindings.map(b => actorScope(b, work.membershipId)));
      const parts = rows.flatMap(row => commitExcerpts(row, repoBySha.get(row.sha)));
      reading = {
        id: work.id, version: work.version, source: "github.com", parts,
        weak: !gh.complete || gh.report?.matchedInWindow === 0 || !rows.some(d => d.strong || d.corroborated),
        fingerprint: digest([scopeKey, work.startAt, work.endAt, parts]),
      };
      confirm = async () => {
        const current = await Promise.all(bindings.map(b => authorizedBinding(db, work, projectIds, policy, b.repo)));
        if (current.some(b => !b) || digest(current.map(b => actorScope(b!, work.membershipId))) !== scopeKey)
          throw new MaterialUnavailable("项目、仓库或账号授权已变化");
        for (const repo of current) await repositoryAccess(repo!, "commit");
      };
    }
  }
  const activity = activityReading(work, log.activity ?? []);
  const release = releaseReading(work, log.releases);
  if (binding && release) {
    const confirmOrigin = confirm;
    confirm = async () => {
      await confirmOrigin?.();
      const now = await authorizedBinding(db, work, projectIds, policy, binding.repo);
      if (!now || now.project !== binding.project || now.repositoryId !== binding.repositoryId ||
          releaseReading(work, await verifiedReleases(db,work,now))?.fingerprint !== release.fingerprint)
        throw new MaterialUnavailable("项目授权或发布回执发生变化，请重新核对");
    };
  }
  return { log, reading, activity, release, scopeKey, confirm, warnings };
}

export function activityReading(work: Work, rows: NonNullable<Lookup["activity"]>): Reading | undefined {
  const parts = rows.filter(r => r.subject && r.version && (r.action || r.type === "created"))
    .map(r => ({ at: "项目任务 · " + r.at, text: [r.subject, r.type, r.action, "版本 " + r.version].join(" · ") }));
  if (!parts.length) return;
  return { id: "project-" + work.id, version: work.version, source: "项目活动", parts, weak: rows.length > 50,
    fingerprint: digest([work.id, work.version, work.membershipId, parts]) };
}
