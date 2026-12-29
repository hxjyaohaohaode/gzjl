import { z } from "zod";
import { MaterialUnavailable } from "./material-unavailable.js";

export const shaSchema = z.string().regex(/^[a-f\d]{40}$/i);
const changedFile = z.object({
  filename: z.string().min(1).max(4096),
  status: z.string(),
  additions: z.int().nonnegative(),
  deletions: z.int().nonnegative(),
  patch: z.string().optional(),
});
export type ChangedFile = z.infer<typeof changedFile>;
export type RepositoryReader = (path: string) => Promise<unknown>;

// GitHub may return just one page of a large commit. Require the same immutable
// SHA on every page. Never interpret an incomplete read as a complete diff.
export async function readChanges(
  get: RepositoryReader,
  ref: { sha: string; initial: unknown } | { pull: string },
) {
  const files: ChangedFile[] = [];
  const paths = new Set<string>();
  const append = (batch: ChangedFile[]) => {
    for (const entry of batch) {
      if (paths.has(entry.filename)) throw new MaterialUnavailable("文件清单在分页时发生变化，请重新核验");
      paths.add(entry.filename);
      files.push(entry);
    }
  };
  if ("sha" in ref) {
    const first = z.array(changedFile).parse(ref.initial);
    if (first.length < 30) return { files: first, complete: true };
  }
  for (let page = 1; page <= 30; page++) {
    const query = "?per_page=100" + (page > 1 ? "&page=" + page : "");
    const batch = "pull" in ref
      ? z.array(changedFile).parse(await get("pulls/" + ref.pull + "/files" + query))
      : z.object({ sha: z.literal(ref.sha), files: z.array(changedFile) })
          .parse(await get("commits/" + ref.sha + query)).files;
    append(batch);
    if (batch.length < 100) {
      if ("sha" in ref && z.array(changedFile).parse(ref.initial).some(f => !paths.has(f.filename)))
        throw new MaterialUnavailable("文件分页与提交版本不一致");
      return { files, complete: true };
    }
  }
  return { files, complete: false };
}

export function maskEvidence(s: string) {
  return s.replace(
    /(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}|[\w.+-]+@[\w.-]+\.\w+|https?:\/\/\S+|\b1\d{10}\b/gi,
    "[已隐去]",
  );
}

// Extract only words that already occur in the application from changed
// lines. Never forward patches, new identifiers, literals or credentials.
export type ChangeLocation = { ordinal: number; path: string; kind: string; lines: number; complete: boolean;
  terms: string[]; addedTopics: string[]; assertionsAdded: number; assertionsRemoved: number; hunks: number; resultMarkers: boolean };
// A complete package-lock diff can corroborate a named dependency change.
// It is generated data, not executable work, hours, or a successful audit.
function dependencyChanges(file: ChangedFile, terms:Set<string>) {
  if (!/(?:^|\/)package-lock\.json$/.test(file.filename) || !file.patch ||
    file.patch.split("\n").filter(line => /^[+-]/.test(line) && !/^(?:\+\+\+|---)/.test(line)).length !== file.additions + file.deletions)
    return [];
  const hits: { name:string; from:string; to:string }[] = [];
  for (const m of file.patch.matchAll(/^ \s*"node_modules\/([a-z0-9._-]{3,48})": \{\r?\n-\s*"version": "(\d{1,5}\.\d{1,5}\.\d{1,5})",\r?\n(?:-[^\n]*\n){0,6}\+\s*"version": "(\d{1,5}\.\d{1,5}\.\d{1,5})",/gm)) {
    if (terms.has(m[1]!) && m[2] !== m[3] && hits.length < 8)
      hits.push({ name:m[1]!, from:m[2]!, to:m[3]! });
  }
  return hits;
}

// Describe only concepts also present in the submission. Do not forward
// source text, payloads, secret names, or assertion operands.
const semanticTerms = [
  ["限流", /\b(?:rate[_-]?limit\w*|throttle\w*|request[_-]admission)\b/i],
  ["预编译", /\b(?:prepared[_-]?statements?|prepare(?:d|Statement)\w*)\b/i],
  ["并发", /Promise\.(?:all|allSettled)\s*\(|\b(?:concurren\w*|parallel\w*)\b/i],
  ["缓存", /(?:cache|cached|caching)/i], ["会话", /session/i], ["中间件", /middleware/i],
  ["只读", /read[_-]?only/i], ["断言", /\b(?:expect|assert|verify)\b/i],
  ["权限", /\b(?:permission\w*|authorize\w*|capabilit\w*)\b/i],
  ["时间窗口", /\b(?:time[-_ ]?)?windows?\b/i],
  ["分钟边界", /\bminute[-_ ]boundar(?:y|ies)\b/i],
  ["重复请求", /\bduplicate[-_ ]requests?\b/i],
  ["重试", /\bretr(?:y|ies)\b/i],
  ["回退", /\broll[-_ ]?back\b/i],
] as const;

// Return only controlled vocabulary, never an arbitrary log or title.
export function testTopics(title:string) {
  return semanticTerms.flatMap(([name,pattern]) => pattern.test(title) ? [name] : []).slice(0,5);
}

// A Chinese description can name the operation while the patch uses
// compound identifiers. Only emit a category present in the claim.
function changedTopics(claim: string, added: string) {
  const topics = new Set<string>(semanticTerms.flatMap(([term, pattern]) =>
    claim.includes(term) && pattern.test(added) ? [term] : []));
  if (claim.includes("窗口") && /(?:^|[^a-z])windows?(?:$|[^a-z])|[a-z]Window[A-Z]/m.test(added))
    topics.add("时间窗口");
  if (/请求/.test(claim) && /计数/.test(claim) &&
      /request[^\n]{0,150}count|count[^\n]{0,150}request/i.test(added)) topics.add("请求计数");
  return [...topics];
}

export function analyzeChanges(files: ChangedFile[], claim: string, locations?: ChangeLocation[]) {
  const terms = new Set<string>();
  for (const word of maskEvidence(claim).match(/[a-zA-Z][\w-]{2,48}|[\p{Script=Han}]{3,}/gu) ?? []) {
    if (/^[a-zA-Z]/.test(word)) terms.add(word.toLowerCase());
    else for (let i = 0; i < word.length - 2 && terms.size < 256; i++) terms.add(word.slice(i, i + 3));
    if (terms.size >= 256) break;
  }
  const hits = new Set<string>();
  const dependencies: ReturnType<typeof dependencyChanges> = [];
  let meaningfulLines = 0, codeFiles = 0, formattingOnly = 0, patchGaps = 0;
  let additions = 0, deletions = 0, generated = 0, tests = 0, inspected = 0, substantive = 0;
  const samples: { name: string; weight: number }[] = [];
  const modules = new Map<string, { files: number; additions: number; deletions: number }>();
  const symbols = new Set<string>();
  for (const [index, file] of files.entries()) {
    additions += file.additions;
    deletions += file.deletions;
    if (/(?:^|\/)(?:dist|build|vendor|node_modules|coverage|generated|__generated__)(?:\/|$)|(?:\.min\.(?:css|js)|\.lock|\.map|(?:package|pnpm)-lock\.\w+)$/i.test(file.filename)) {
      generated++;
      if (dependencies.length < 8) dependencies.push(...dependencyChanges(file,terms).slice(0,8-dependencies.length));
      continue;
    }
    const isTest = /(?:^|[/.\\_-])(?:tests?|spec|__tests__|e2e)(?:[/.\\_-]|$)/i.test(file.filename);
    if (isTest) tests++;
    const name = maskEvidence(file.filename).slice(0, 160);
    const moduleName = name.includes("/") ? name.split("/").slice(0, -1).slice(0, 2).join("/") : "根目录";
    const totals = modules.get(moduleName) ?? { files: 0, additions: 0, deletions: 0 };
    totals.files++;
    totals.additions += file.additions;
    totals.deletions += file.deletions;
    modules.set(moduleName, totals);
    const sample = { name, weight: Math.min(1000, file.additions + file.deletions) };
    samples.push(sample);
    if (!file.patch) { patchGaps++; continue; }
    inspected++;
    const lines = file.patch.split("\n").filter(line => /^[+-]/.test(line) && !/^(?:\+\+\+|---)/.test(line));
    const delta = lines.map(line => line.slice(1).trim()).filter(Boolean).join("\n").toLowerCase();
    const changed = new Map<string, number>();
    // Remove equal +/- pairs, pure whitespace and comment-only churn before
    // describing scale. Line count is never a productivity score.
    for (const line of lines) {
      const body = line.slice(1).replace(/\s+/gu, " ").trim();
      if (!body || /^(?:\/\/|\/\*|\* |<!--)/.test(body)) continue;
      changed.set(body, (changed.get(body) ?? 0) + (line[0] === "+" ? 1 : -1));
    }
    const count = [...changed.values()].reduce((n, value) => n + Math.abs(value), 0);
    if (lines.length < file.additions + file.deletions) patchGaps++;
    if (count) {
      meaningfulLines += count;
      substantive++;
      if (/\.(?:[jt]sx?|py|go|sql|rs|java|vue|css|cs|php|swift|kt|rb|c|cc|cpp|h)$/i.test(name)) codeFiles++;
    } else if (delta) formattingOnly++;
    const matched: string[] = [];
    const substantiveDelta = [...changed].filter(([, n]) => n !== 0).map(([line]) => line).join("\n").toLowerCase();
    if (count) for (const [term, pattern] of semanticTerms)
      if (claim.includes(term) && pattern.test(substantiveDelta) && matched.length < 6) matched.push(term);
    for (const term of terms) {
      if (substantiveDelta.includes(term) || name.toLowerCase().includes(term)) {
        sample.weight += 2000;
        if (substantiveDelta.includes(term)) {
          if (hits.size < 16) hits.add(term);
          if (matched.length < 6) matched.push(term);
        }
      }
    }
    // Count only unmatched lines from the actual patch. Keep the source,
    // assertion operands and log contents inside the reader.
    if (count && locations) {
      const report = /\.(log|txt|md|json|xml|csv|jsonl)$/i.test(name);
      let assertionsAdded = 0, assertionsRemoved = 0, resultMarkers = false;
      for (const [line, amount] of changed) {
        if (isTest && /\b(?:assert(?:[A-Z]\w*|\.\w+)?|expect|should|verify|require\.\w+)\s*(?:\(|\s|\.)/u.test(line)) {
          if (amount > 0) assertionsAdded += amount;
          if (amount < 0) assertionsRemoved -= amount;
        }
        if (report && amount > 0 && /\b(?:\d+\s+(?:passed|failed|tests?)|exit code[=: ]+\d+|pass(?:ed)?\s*[:：]|fail(?:ed)?\s*[:：])|(?:测试|回归|断言|验收).{0,20}(?:通过|失败)/i.test(line))
          resultMarkers = true;
      }
      // Semantic evidence may not come solely from a filename, a removed
      // implementation, or a comment. Keep only the shared vocabulary.
      const added = [...changed].filter(([line,n]) => n > 0 && !/^(?:# |-- |\*)/.test(line))
        .map(([line]) => line.replace(/\s+\/\/.*$/, "")).join("\n");
      const addedTopics = changedTopics(claim, added);
      locations.push({ ordinal:index + 1, path: name, kind: report ? "记录或配置" : isTest ? "测试" : "实现或资源", lines: count,
        complete: lines.length === file.additions + file.deletions, hunks: file.patch.match(/^@@ /gm)?.length ?? 0,
        terms: matched, addedTopics, assertionsAdded, assertionsRemoved, resultMarkers });
    }
    for (const tag of ["function", "class", "interface", "import", "export", "select", "create table",
      "alter table", "router", "test(", "expect(", "assert", "async", "@media", "def "])
      if (delta.includes(tag)) symbols.add(tag);
  }
  const paths = samples.sort((a, b) => b.weight - a.weight).slice(0, 12).map(v => v.name);
  const groups = [...modules.entries()].sort((a,b) => b[1].files - a[1].files).slice(0, 12);
  return { files: files.length, additions, deletions, generated, tests, inspected, substantive, meaningfulLines, codeFiles, formattingOnly, patchGaps,
    paths, matches: [...hits], dependencies, groups, moduleCount: modules.size, changeTypes: [...symbols] };
}
