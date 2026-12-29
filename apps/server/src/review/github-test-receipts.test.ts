import { afterEach, expect, it, vi } from "vitest";
import { collectReceipts, receiptInput, supportedTestLocations, type JobReader } from "./github-test-receipts.js";
import { fetchLog } from "./github-job-reader.js";

const repo = "example/app",
  base = "a".repeat(40),
  head = "b".repeat(40),
  title = "parallel updates keep the same bucket";
const work = { startAt: new Date("2026-03-04T04:00:00Z"), endAt: new Date("2026-03-04T05:00:00Z") };
const file = {
  filename: "app/api/tests/window.test.cjs",
  additions: 1,
  deletions: 0,
  status: "modified",
  patch: '+test("' + title + '",async () => {',
};
const lock = { ...file, filename: "web/package-lock.json", patch: "+data" };
const check = {
  head_sha: head,
  id: 322,
  name: "Platform API typecheck and build",
  conclusion: "success",
  app: { slug: "github-actions" },
  details_url: "https://github.com/" + repo + "/actions/runs/9/job/322",
};
const source = receiptInput(repo, base, undefined, [file], []);
const child = receiptInput(repo, head, base, [lock], [check]);
const line = "2026-03-04T04:01:03.7165242Z ✔ " + title + " (23.7ms)";
const payload = { log: line, started: "2026-03-04T04:01:03Z", completed: "2026-03-04T04:02:03Z" };
const read: JobReader = async () => payload;
afterEach(() => {
  vi.unstubAllGlobals();
});

it("attributes one test to its source through a direct lock-only child, not the job total", async () => {
  const r = await collectReceipts([child, source], work, read);
  expect(r.attempted).toBe(1);
  expect(r.evidence.get(base)).toEqual([
    {
      head,
      run: 9,
      job: 322,
      file: 1,
      declaration: 1,
      at: "2026-03-04T04:01:03.716Z",
      status: "pass",
      jobPassed: true,
      during: true,
      topics: ["并发"],
    },
  ]);
  expect(r.evidence.has(head)).toBe(false);
  expect(JSON.stringify([source, child, ...r.evidence])).not.toContain(title);
});
it("requires the exact repository, check, application, job and commit", async () => {
  for (const override of [
    { id: 321 },
    { head_sha: base },
    { app: { slug: "unrelated" } },
    { details_url: check.details_url.replace(repo, "other/private") },
    { details_url: check.details_url + "?token=1" },
    { name: "image (api)" },
    { conclusion: "skipped" },
  ]) {
    const input = receiptInput(repo, head, base, [lock], [{ ...check, ...override }]);
    expect(input.jobs).toHaveLength(0);
  }
  const probe = vi.fn(read);
  for (const row of [
    { ...child, parent: "c".repeat(40) },
    { ...child, onlyLock: false },
  ])
    expect((await collectReceipts([source, row], work, probe)).attempted).toBe(0);
  expect(probe).not.toHaveBeenCalled();
});
it("does not treat summaries, repeated names, echoed lines or partial tests as a pass", async () => {
  for (const log of [
    line.replace(title, title + " extra"),
    "822 passed",
    line + "\n" + line,
    line.replace("✔", "echo ✔"),
    line.replace("04:01:03", "04:04:05"),
    line.replace("✔", "-"),
  ]) {
    const r = await collectReceipts([source, child], work, async () => ({ ...payload, log }));
    expect(r.evidence.size).toBe(0);
  }
  const two = receiptInput(repo, base, undefined, [file, file], []);
  expect((await collectReceipts([two, child], work, read)).evidence.size).toBe(0);
  expect(receiptInput(repo, base, undefined, [{ ...file, additions: 4 }], []).tests).toHaveLength(0);
});
it("keeps a failed test, a failed job and an out-of-shift record distinct", async () => {
  const same = receiptInput(repo, head, base, [file], [{ ...check, conclusion: "failure" }]);
  const r = await collectReceipts([same], { ...work, endAt: new Date("2026-03-04T04:01:03.716Z") }, async () => ({
    ...payload,
    log: line.replace("✔", "✖"),
  }));
  expect(r.evidence.get(head)?.[0]).toMatchObject({ during: false, status: "fail", jobPassed: false });
});
it("records optional log failures and bounds calls", async () => {
  const jobs = Array.from({ length: 15 }, (_, i) => ({ ...child.jobs[0]!, id: 200 + i }));
  const probe = vi.fn(async () => {
    throw Error("forbidden");
  });
  const r = await collectReceipts([source, { ...child, jobs }], work, probe);
  expect(r.blocked).toBe(4);
  expect(probe).toHaveBeenCalledTimes(4);
  expect(r.evidence.size).toBe(0);
});
const path = "/repos/example/app/actions/jobs/322";
it("does not let a green commit confer support on an unrelated, conflicting or late test", async () => {
  const r = await collectReceipts([source, child], work, read);
  const hit = r.evidence.get(base)![0]!;
  expect(supportedTestLocations(base, [hit])).toEqual(["GitHub 提交 " + base.slice(0, 12) + " · 用例回执 1"]);
  for (const item of [
    { ...hit, during: false },
    { ...hit, jobPassed: false },
    { ...hit, status: "fail" as const },
  ])
    expect(supportedTestLocations(base, [item])).toEqual([]);
  expect(supportedTestLocations(base, [hit, { ...hit, job: 323, status: "fail" }])).toEqual([]);
  expect(supportedTestLocations(base, [hit, { ...hit, job: 323, declaration: 2, status: "fail" }])).toHaveLength(1);
});
it("skips partial lock files, unrelated suites and duplicate job requests", async () => {
  const probe = vi.fn(read);
  const incomplete = receiptInput(repo, head, base, [{ ...lock, additions: 2 }], [check]);
  expect((await collectReceipts([source, incomplete], work, probe)).attempted).toBe(0);
  const browser = receiptInput(repo, head, base, [lock], [{ ...check, name: "web browser tests" }]);
  expect((await collectReceipts([source, browser], work, probe)).attempted).toBe(0);
  await collectReceipts([source, child, child], work, probe);
  expect(probe).toHaveBeenCalledOnce();
});
it("never forwards app credentials or accepts a second redirect", async () => {
  const mock = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://log1.blob.core.windows.net/job/xx" } }),
    )
    .mockResolvedValueOnce(new Response(line));
  vi.stubGlobal("fetch", mock);
  expect(await fetchLog(path, "test-only", AbortSignal.timeout(1000))).toBe(line);
  expect(mock.mock.calls[0]?.[1]).toMatchObject({
    redirect: "manual",
    headers: { Authorization: "Bearer test-only" },
  });
  expect(mock.mock.calls[1]?.[1]).toMatchObject({ redirect: "error", credentials: "omit" });
  expect(mock.mock.calls[1]?.[1]).not.toHaveProperty("headers");
});
it("refuses untrusted log URLs and oversize responses", async () => {
  for (const location of [
    "http://log.blob.core.windows.net/1",
    "https://attacker.net/",
    "https://x.blob.core.windows.net.evil/",
    "https://username@x.blob.core.windows.net/file",
    "https://x.blob.core.windows.net:4321/",
  ]) {
    const mock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));
    vi.stubGlobal("fetch", mock);
    expect(await fetchLog(path, "test-only", AbortSignal.timeout(1000))).toBeUndefined();
    expect(mock).toHaveBeenCalledTimes(1);
  }
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "https://log.blob.core.windows.net/1" } }),
      )
      .mockResolvedValueOnce(new Response("x".repeat(3_000_001))),
  );
  expect(await fetchLog(path, "test-only", AbortSignal.timeout(1000))).toBeUndefined();
});
