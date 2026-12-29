import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { testTopics, type ChangedFile } from "./github-files.js";

// Correlate literal test declarations, never a partial keyword or a CI total.
// Neither test names, source code, job output nor signed URLs leave this reader.
type Check = {
  id?: number | undefined;
  head_sha?: string | undefined;
  name?: string | undefined;
  details_url?: string | null | undefined;
  conclusion: string | null;
  app?: { slug?: string | undefined } | null | undefined;
};
type TestRef = { hash: string; file: number; declaration: number; suite: "api" | "web" | "general" };
type Job = { id: number; run: number; priority: number; suite: TestRef["suite"]; status: string };
export type ReceiptInput = {
  sha: string;
  parent?: string | undefined;
  onlyLock: boolean;
  tests: TestRef[];
  jobs: Job[];
};
export type TestReceipt = {
  head: string;
  job: number;
  run: number;
  file: number;
  declaration: number;
  at: string;
  status: "pass" | "fail";
  jobPassed: boolean;
  during: boolean;
  topics: string[];
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const apiName = /\b(?:api|backend|server)\b/i;
const webName = /\b(?:web|frontend|client)\b/i;
function changedTests(files: ChangedFile[]) {
  const declarations: TestRef[] = [];
  for (const [file, f] of files.entries()) {
    if (
      !f.patch ||
      !/(?:^|[./_-])(?:tests?|spec|__tests__)(?:[./_-]|$)/i.test(f.filename) ||
      !/\.[cm]?[jt]sx?$/i.test(f.filename) ||
      f.status === "removed"
    )
      continue;
    const lines = f.patch.split("\n").filter((l) => /^[+-]/.test(l));
    if (lines.length !== f.additions + f.deletions) continue;
    const removed = new Set(lines.filter((l) => l[0] === "-").map((l) => l.slice(1).trim()));
    let declaration = 0;
    for (const line of lines) {
      if (line[0] !== "+" || removed.has(line.slice(1).trim())) continue;
      const match = /^\+\s*(?:test|it)(?:\.concurrent)?\(\s*(["'])(.{8,220}?)\1\s*,/u.exec(line);
      if (!match || !match[2] || /[\\\r\n]/.test(match[2])) continue;
      declarations.push({
        hash: hash(match[2]),
        file: file + 1,
        declaration: ++declaration,
        suite: apiName.test(f.filename) ? "api" : webName.test(f.filename) ? "web" : "general",
      });
      if (declarations.length >= 64) return declarations;
    }
  }
  return declarations;
}
export function receiptInput(
  repo: string,
  sha: string,
  parent: string | undefined,
  files: ChangedFile[],
  checks: Check[],
): ReceiptInput {
  const jobs: Job[] = [];
  for (const r of checks) {
    if (
      r.app?.slug !== "github-actions" ||
      !r.id ||
      !Number.isSafeInteger(r.id) ||
      r.head_sha !== sha ||
      !r.name ||
      !r.details_url ||
      (r.conclusion !== "success" && r.conclusion !== "failure")
    )
      continue;
    const prefix = "https://github.com/" + repo.toLowerCase() + "/actions/runs/";
    if (!r.details_url.toLowerCase().startsWith(prefix)) continue;
    const match = /^([1-9]\d{0,15})\/job\/([1-9]\d{0,15})$/.exec(r.details_url.slice(prefix.length));
    if (!match || Number(match[2]) !== r.id || !Number.isSafeInteger(Number(match[1]))) continue;
    const name = r.name.slice(0, 180);
    if (
      /\b(?:publish|deploy|release|secrets?|image|codeql|security|audit)\b/i.test(name) ||
      !/\b(?:api|test|tests|testing|browser|e2e|backend|web|frontend|server|vitest|playwright)\b|测试|用例|回归/i.test(
        name,
      )
    )
      continue;
    const browser = /browser|playwright|\be2e\b/i.test(name);
    jobs.push({
      id: r.id,
      run: Number(match[1]),
      status: r.conclusion,
      priority: browser ? 2 : 0,
      suite: browser ? "web" : apiName.test(name) ? "api" : webName.test(name) ? "web" : "general",
    });
  }
  return {
    sha,
    parent,
    tests: changedTests(files),
    jobs,
    onlyLock:
      files.length > 0 &&
      files.every(
        (f) =>
          /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(f.filename) &&
          f.status === "modified" &&
          !!f.patch &&
          f.patch.split("\n").filter((l) => /^[+-]/.test(l)).length === f.additions + f.deletions,
      ),
  };
}
export type JobMaterial = { log: string; started: string; completed: string };
export type JobReader = (head: string, job: Job) => Promise<JobMaterial | undefined>;
export function matchTestLines(
  log: JobMaterial,
  source: ReceiptInput,
  head: string,
  job: Job,
  work: { startAt: Date; endAt: Date },
) {
  const tests = new Map(source.tests.map((r) => [r.hash, r]));
  const results = new Map<string, TestReceipt | null>();
  for (const raw of log.log.split("\n")) {
    if (raw.length > 540) continue;
    const line = stripVTControlCharacters(raw).trimEnd();
    const match =
      /^(20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{1,9}Z)\s+([✔✓✖×])\s+(.{8,220}?)\s+\(\d+(?:\.\d+)?(?:ms|s)\)$/u.exec(
        line,
      );
    if (!match) continue;
    const time = match[1]!,
      t = Date.parse(time),
      key = hash(match[3]!);
    const ref = tests.get(key);
    if (!ref || !Number.isFinite(t) || !(t >= Date.parse(log.started) && t < Date.parse(log.completed) + 1000))
      continue;
    // Multiple declarations or conflicting/retried lines cannot prove a unique result.
    if (results.has(key) || source.tests.filter((c) => c.hash === key).length !== 1) {
      results.set(key, null);
      continue;
    }
    results.set(key, {
      head,
      job: job.id,
      run: job.run,
      file: ref.file,
      declaration: ref.declaration,
      at: new Date(t).toISOString(),
      status: /[✔✓]/u.test(match[2]!) ? "pass" : "fail",
      jobPassed: job.status === "success",
      topics: testTopics(match[3]!),
      during: t >= +work.startAt && t < +work.endAt,
    });
  }
  return [...results.values()].filter((v): v is TestReceipt => !!v);
}

export async function collectReceipts(
  input: ReceiptInput[],
  work: { startAt: Date; endAt: Date },
  read: JobReader,
) {
  const evidence = new Map<string, TestReceipt[]>();
  const bySha = new Map(input.map((v) => [v.sha, v]));
  const jobs = new Set<number>();
  let blocked = 0;
  for (const head of input) {
    const source = head.onlyLock && head.parent ? bySha.get(head.parent) : head;
    if (!source?.tests.length) continue;
    const rank = (j: Job) => j.priority + (source.tests.some((t) => t.suite === j.suite) ? 0 : 1);
    for (const job of [...head.jobs].sort((a, b) => rank(a) - rank(b))) {
      if (jobs.size >= 4) break;
      if (
        jobs.has(job.id) ||
        !source.tests.some((t) => job.suite === "general" || t.suite === "general" || t.suite === job.suite)
      )
        continue;
      jobs.add(job.id);
      const m = await read(head.sha, job).catch(() => undefined);
      if (!m) {
        blocked++;
        continue;
      }
      const hits = matchTestLines(m, source, head.sha, job, work);
      if (hits.length) evidence.set(source.sha, [...(evidence.get(source.sha) ?? []), ...hits]);
    }
  }
  return { evidence, attempted: jobs.size, blocked };
}

// Only a unique, successful observation inside this work window can confirm
// a passing test. Preserve conflicting observations for the human-readable audit.
export function receiptSupports(receipts: TestReceipt[], item: TestReceipt) {
  return (
    item.during &&
    item.jobPassed &&
    item.status === "pass" &&
    !receipts.some(
      (r) =>
        r.file === item.file &&
        r.declaration === item.declaration &&
        r.during &&
        (r.status === "fail" || !r.jobPassed),
    )
  );
}

export function supportedTestLocations(sha: string, receipts: TestReceipt[]) {
  return receipts.flatMap((r, i) =>
    receiptSupports(receipts, r) ? ["GitHub 提交 " + sha.slice(0, 12) + " · 用例回执 " + (i + 1)] : [],
  );
}
