import { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "@workbench/db";
import { projects, projectMembers } from "@workbench/db/schema";
import type { CompanyRepository, ReviewPolicy } from "@workbench/shared";
import { githubRequest, repositoryAccess, submittedBindings, tenantScope } from "./company-github.js";
import { analyzeChanges, maskEvidence, readChanges, shaSchema, type ChangeLocation, type RepositoryReader } from "./github-files.js";
import { MaterialUnavailable } from "./material-unavailable.js";
import { collectReceipts, receiptInput, type ReceiptInput, type TestReceipt } from "./github-test-receipts.js";
import { openJobReader } from "./github-job-reader.js";

type Scope = {
  organizationId: string;
  membershipId: string;
  startAt: Date;
  endAt: Date;
};
type Actor = { login: string; id: number };
const branchSchema = z.array(z.object({ name: z.string(), commit: z.object({ sha: shaSchema }) }));
const gitTime = z.object({ date: z.iso.datetime({ offset: true }) });
const commitSchema = z.object({
  sha: shaSchema,
  author: z.object({ login: z.string(), id: z.int().positive() }).nullable(),
  commit: z.object({ message: z.string(), author: gitTime, committer: gitTime }),
});
const checkSchema = z.object({
  total_count: z.int().nonnegative(),
  check_runs: z.array(z.object({ conclusion: z.string().nullable(), name: z.string().optional(),
    id:z.number().optional(),details_url:z.string().nullish(),
    head_sha: z.string().optional(), app:z.object({slug:z.string().optional()}).nullish() })),
});

// Only disclose coarse check families. Names, log excerpts, URLs and raw
// details are untrusted. Job success never implies a specific test passed.
export function checkFamilies(checks: z.infer<typeof checkSchema>, sha: string) {
  const groups = new Map<string,{passed:number;failed:number;other:number}>();
  for (const run of checks.check_runs) {
    if (run.app?.slug !== "github-actions" || run.head_sha !== sha || !run.name) continue;
    const name = run.name.slice(0,180);
    const family = /playwright|browser|e2e|浏览器/i.test(name) ? "浏览器" :
      /\bapi\b|后端|接口/i.test(name) ? "接口" : /\bweb\b|前端/i.test(name) ? "前端" :
      /依赖|dependencies|audit/i.test(name) ? "依赖" : /lint|静态|typecheck/i.test(name) ? "静态检查" : "其他";
    const bucket = groups.get(family) ?? {passed:0,failed:0,other:0};
    if (run.conclusion === "success") bucket.passed++;
    else if (run.conclusion === "failure" || run.conclusion === "timed_out") bucket.failed++;
    else bucket.other++;
    groups.set(family,bucket);
  }
  return [...groups].map(([family,counts])=>({family,...counts}));
}

export async function authorizedBinding(
  db: Pick<Database, "select">,
  work: Scope,
  projectIds: string[],
  policy: ReviewPolicy,
  requestedRepo?: string,
) {
  if (!policy.external || (policy.projectId && !projectIds.includes(policy.projectId))) return null;
  const { organizationId: org, membershipId: member } = work;
  const permitted = submittedBindings(org, policy.githubBindings, requestedRepo).filter(b =>
    b.repositoryId && b.accounts[member] && b.accountIds?.[member] &&
    ((policy.githubBindings === null && tenantScope(b, org)) ||
     (projectIds.includes(b.project) && (!policy.projectId || b.project === policy.projectId))));
  if (permitted.length !== 1) return null;
  const binding = permitted[0]!;
  if (policy.githubBindings !== null || !tenantScope(binding, org)) {
    const [active] = await db.select({ id: projectMembers.id }).from(projectMembers)
      .innerJoin(projects, eq(projects.id, projectMembers.projectId))
      .where(and(eq(projects.organizationId, org), eq(projects.id, binding.project),
        isNull(projects.archivedAt), isNull(projects.deletedAt), eq(projectMembers.membershipId, member),
        isNull(projectMembers.leftAt))).limit(1);
    if (!active) return null;
  }
  return binding;
}

export function actorScope(b: CompanyRepository, member: string) {
  return [b.repositoryId, b.installation, b.project, b.repo, b.accounts[member], b.accountIds?.[member]];
}

type Commit = {
  sha: string;
  title: string;
  authored: string;
  committed: string;
  branches: string[];
  committedInWindow: boolean;
};
export type CommitIndex = {
  branchCount: number;
  headsRead: number;
  complete: boolean;
  commits: Commit[];
};

const byActor = (entry: z.infer<typeof commitSchema>, actor: Actor) =>
  entry.author?.id === actor.id && entry.author.login.toLowerCase() === actor.login.toLowerCase();
const inside = (date: string, w: Scope) => Date.parse(date) >= +w.startAt && Date.parse(date) < +w.endAt;

// The model never controls the tenant, author, interval, request URL or token.
// Query immutable heads. The same commit on N branches counts exactly once.
export async function indexCommits(get: RepositoryReader, actor: Actor, window: Scope, branchFilter?: readonly string[]): Promise<CommitIndex> {
  const heads = new Map<string, string[]>();
  let complete = true, branchCount = 0, headsRead = 0;
  for (let page = 1; page <= 5; page++) {
    const rows = branchSchema.parse(await get("branches?per_page=100&page=" + page));
    for (const { name, commit } of rows) {
      if (branchFilter && !branchFilter.includes(name)) continue;
      branchCount++;
      const names = heads.get(commit.sha) ?? [];
      names.push(maskEvidence(name).slice(0, 96));
      heads.set(commit.sha, names);
    }
    if (rows.length < 100) break;
    if (page === 5) complete = false;
  }
  const indexed = new Map<string, Commit>();
  const source = [...heads.keys()];
  if (source.length > 80) complete = false;
  const scan = async (sha: string) => {
    for (let page = 1; page <= 5; page++) {
      const params = new URLSearchParams({
        author: actor.login, sha, since: window.startAt.toISOString(), until: window.endAt.toISOString(),
        per_page: "100", page: String(page),
      });
      const rows = z.array(commitSchema).parse(await get("commits?" + params.toString()));
      for (const row of rows) {
        if (!byActor(row, actor)) continue;
        const authored = row.commit.author.date, committed = row.commit.committer.date;
        if (!inside(authored, window) && !inside(committed, window)) continue;
        const found = indexed.get(row.sha);
        const branches = [...new Set([...(found?.branches ?? []), ...heads.get(sha)!])].slice(0, 6);
        indexed.set(row.sha, {
          sha: row.sha, title: maskEvidence(row.commit.message.split("\n")[0]!).slice(0, 160),
          authored, committed, branches, committedInWindow: inside(committed, window),
        });
      }
      if (rows.length < 100) {
        headsRead++;
        break;
      }
      if (page === 5) complete = false;
    }
  };
  // Bound API pressure within one case, and wait for both reads before rethrow.
  for (let i = 0; i < Math.min(source.length, 80); i += 2) {
    const responses = await Promise.allSettled(source.slice(i, i + 2).map(scan));
    for (const response of responses) {
      if (response.status === "rejected") {
        if (!(response.reason instanceof MaterialUnavailable)) throw response.reason;
        complete = false;
      }
    }
  }
  const commits = [...indexed.values()].sort((a, b) => a.committed.localeCompare(b.committed) || a.sha.localeCompare(b.sha));
  return { branchCount, headsRead, complete: complete && branchCount > 0 && (!branchFilter || branchCount === branchFilter.length), commits };
}

export type FileFact = { path: string; status: string; additions: number; deletions: number; patchRead: boolean };
export async function inspectCommit(get: RepositoryReader, actor: Actor, entry: Commit, claim: string,
  recordFiles?: (files: FileFact[]) => void,
  capture?: (files:Parameters<typeof receiptInput>[3],checks:Parameters<typeof receiptInput>[4],parent:string)=>void) {
  const path = "commits/" + entry.sha;
  const row = commitSchema.extend({ files: z.array(z.unknown()), parents: z.array(z.unknown()).optional() }).parse(await get(path));
  if (row.sha !== entry.sha || !byActor(row, actor) || entry.authored !== row.commit.author.date ||
      entry.committed !== row.commit.committer.date) throw new MaterialUnavailable("提交身份或版本已变化");
  const { files, complete } = await readChanges(get, { sha: entry.sha, initial: row.files });
  const locations: ChangeLocation[] = [];
  const metrics = analyzeChanges(files, claim, locations);
  recordFiles?.(files.map(f => ({ path: maskEvidence(f.filename).slice(0, 200), status: f.status,
    additions: f.additions, deletions: f.deletions, patchRead: !!f.patch })));
  const checks = checkSchema.parse(await get(path + "/check-runs?per_page=100"));
  if (checks.check_runs.some(r => r.head_sha && r.head_sha !== row.sha))
    throw new MaterialUnavailable("检查记录与提交版本不符，暂不用于核验");
  const passed = checks.check_runs.filter(c => c.conclusion === "success").length;
  const merge = (row.parents?.length ?? 0) > 1;
  const reviewed = complete && checks.total_count === checks.check_runs.length;
  const strong = reviewed && !metrics.patchGaps && !merge && entry.committedInWindow && passed > 0 && passed === checks.total_count &&
    metrics.substantive > 0 && metrics.inspected + metrics.generated === files.length;
  // A repository with no check runs can still corroborate a concrete change.
  // This is weaker than passing CI and requires independent adjudication.
  const corroborated = reviewed && !metrics.patchGaps && !merge && entry.committedInWindow && checks.total_count === 0 &&
    metrics.matches.length > 0 && metrics.substantive > 0 && metrics.inspected + metrics.generated === files.length;
  const families = checkFamilies(checks, row.sha);
  const parent=z.object({sha:shaSchema}).safeParse(row.parents?.[0]);
  if(reviewed && !merge && entry.committedInWindow && !metrics.patchGaps && parent.success)
    capture?.(files,checks.check_runs,parent.data.sha);
  return { ...entry, ...metrics, locations, passed, checks: checks.total_count, merge, reviewed, strong, corroborated,
    ...(families.length ? { families } : {}) };
}
export type ChangeSummary = Awaited<ReturnType<typeof inspectCommit>> & {receipts?:TestReceipt[]};

type NamedCommit = {
  ref: string;
  status: "in_window" | "outside" | "author_time_only" | "identity_unconfirmed" | "unresolved";
  sha?: string;
  authored?: string;
  committed?: string;
  title?: string;
  change?: { files: number; tests: number; terms: string[]; complete: boolean };
};

// A named version may be on a deleted branch, or land after the shift.
// Verify the actual Git object and numeric actor before exposing any details.
// Context from later commits never enters the in-window evidence index.
export async function resolveNamedCommits(
  get: RepositoryReader, actor: Actor, work: Scope, index: CommitIndex, refs: string[], claim: string,
) {
  const rows: NamedCommit[] = [];
  const valid = [...new Set(refs.filter(x => /^[a-f0-9]{7,40}$/i.test(x)).map(x => x.toLowerCase()))];
  for (const ref of valid.slice(0, 12)) {
    try {
      const entry = commitSchema.extend({ files: z.array(z.unknown()) }).parse(await get("commits/" + ref));
      if (!entry.sha.toLowerCase().startsWith(ref)) throw new MaterialUnavailable("版本不符");
      if (!byActor(entry, actor)) {
        rows.push({ ref, status: "identity_unconfirmed" });
        continue;
      }
      const authored = entry.commit.author.date, committed = entry.commit.committer.date;
      const detail = { sha: entry.sha, authored, committed, title: maskEvidence(entry.commit.message.split("\n")[0]!).slice(0, 140) };
      if (inside(committed, work)) {
        if (!index.commits.some(c => c.sha === entry.sha))
          index.commits.push({ ...detail, branches: [], committedInWindow: true });
        rows.push({ ref, ...detail, status: "in_window" });
      } else {
        const { files, complete } = await readChanges(get, { sha: entry.sha, initial: entry.files });
        const result = analyzeChanges(files, claim);
        rows.push({ ref, ...detail, status: inside(authored, work) ? "author_time_only" : "outside",
          change: { files: result.files, tests: result.tests, terms: result.matches, complete: complete && !result.patchGaps } });
      }
    } catch (err) {
      if (!(err instanceof MaterialUnavailable || err instanceof z.ZodError)) throw err;
      rows.push({ ref, status: "unresolved" });
    }
  }
  index.commits.sort((a,b) => a.committed.localeCompare(b.committed) || a.sha.localeCompare(b.sha));
  return { rows, omitted: valid.length - rows.length };
}

export async function openReadOnlyRepository(binding: CompanyRepository, work: Scope, branchFilter?: readonly string[]) {
  const login = binding.accounts[work.membershipId], id = binding.accountIds?.[work.membershipId];
  if (!id || !login || !binding.repositoryId) throw new MaterialUnavailable("未绑定唯一的 GitHub 账号和仓库");
  const token = await repositoryAccess(binding, "commit");
  const actor = { login, id };
  const deadline = Date.now() + 90_000;
  let requests = 0;
  const get: RepositoryReader = async path => {
    if (++requests > 140 || Date.now() > deadline) throw new MaterialUnavailable("本次查询未覆盖全部变更");
    return githubRequest("/repos/" + binding.repo + "/" + path, token);
  };
  const index = await indexCommits(get, actor, work, branchFilter);
  const summaries = new Map<string, FileFact[]>();
  const inputs:ReceiptInput[]=[];
  return {
    index,
    named: (refs: string[], claim: string) => resolveNamedCommits(get, actor, work, index, refs, claim),
    inspect: (commit: Commit, claim: string) => inspectCommit(get, actor, commit, claim, files => summaries.set(commit.sha, files),
      (files,checks,parent)=>inputs.push(receiptInput(binding.repo,commit.sha,parent,files,checks))),
    receipts: ()=>collectReceipts(inputs,work,openJobReader(work.organizationId,binding)),
    page: (sha: string, page: number) => summaries.get(sha)?.slice((page - 1) * 25, page * 25),
  };
}
