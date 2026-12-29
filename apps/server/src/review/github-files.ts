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
export type ChangeLocation = { path: string; kind: string; lines: number; complete: boolean;
  terms: string[]; assertionsAdded: number; assertionsRemoved: number; hunks: number; resultMarkers: boolean };
export function analyzeChanges(files: ChangedFile[], claim: string, locations?: ChangeLocation[]) {
  const terms = new Set<string>();
  for (const word of maskEvidence(claim).match(/[a-zA-Z][\w-]{2,48}|[\p{Script=Han}]{3,}/gu) ?? []) {
    if (/^[a-zA-Z]/.test(word)) terms.add(word.toLowerCase());
    else for (let i = 0; i < word.length - 2 && terms.size < 256; i++) terms.add(word.slice(i, i + 3));
    if (terms.size >= 256) break;
  }
  const hits = new Set<string>();
  let meaningfulLines = 0, codeFiles = 0, formattingOnly = 0, patchGaps = 0;
  let additions = 0, deletions = 0, generated = 0, tests = 0, inspected = 0, substantive = 0;
  const samples: { name: string; weight: number }[] = [];
  const modules = new Map<string, { files: number; additions: number; deletions: number }>();
  const symbols = new Set<string>();
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
    if (/(?:^|\/)(?:dist|build|vendor|node_modules|coverage|generated|__generated__)(?:\/|$)|(?:\.min\.(?:css|js)|\.lock|\.map|(?:package|pnpm)-lock\.\w+)$/i.test(file.filename)) {
      generated++;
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
    for (const term of terms) {
      if (delta.includes(term) || name.toLowerCase().includes(term)) {
        sample.weight += 2000;
        if (hits.size < 16) hits.add(term);
        if (matched.length < 6 && delta.includes(term)) matched.push(term);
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
      locations.push({ path: name, kind: report ? "记录或配置" : isTest ? "测试" : "实现或资源", lines: count,
        complete: lines.length === file.additions + file.deletions, hunks: file.patch.match(/^@@ /gm)?.length ?? 0,
        terms: matched, assertionsAdded, assertionsRemoved, resultMarkers });
    }
    for (const tag of ["function", "class", "interface", "import", "export", "select", "create table",
      "alter table", "router", "test(", "expect(", "assert", "async", "@media", "def "])
      if (delta.includes(tag)) symbols.add(tag);
  }
  const paths = samples.sort((a, b) => b.weight - a.weight).slice(0, 12).map(v => v.name);
  const groups = [...modules.entries()].sort((a,b) => b[1].files - a[1].files).slice(0, 12);
  return { files: files.length, additions, deletions, generated, tests, inspected, substantive, meaningfulLines, codeFiles, formattingOnly, patchGaps,
    paths, matches: [...hits], groups, moduleCount: modules.size, changeTypes: [...symbols] };
}
