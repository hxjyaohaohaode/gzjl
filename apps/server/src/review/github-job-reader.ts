import { z } from "zod";
import type { CompanyRepository } from "@workbench/shared";
import { githubRequest, repositoryAccess, permitsJobLogs } from "./company-github.js";
import type { JobReader } from "./github-test-receipts.js";

const jobSchema = z.object({
  id: z.int().positive(),
  run_id: z.int().positive(),
  head_sha: z.string(),
  status: z.literal("completed"),
  conclusion: z.string(),
  html_url: z.string(),
  started_at: z.iso.datetime({ offset: true }),
  completed_at: z.iso.datetime({ offset: true }),
});
const limit = 3_000_000;
async function textWithinLimit(response: Response) {
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      return;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

// The bearer credential is only ever sent to api.github.com. Signed storage
// URLs must originate from GitHub's own authenticated job endpoint.
export async function fetchLog(path: string, token: string, signal: AbortSignal) {
  if (!/^\/repos\/[\w.-]+\/[\w.-]+\/actions\/jobs\/[1-9]\d{0,15}$/.test(path) || /\/\.{1,2}\//.test(path)) return;
  const res = await fetch("https://api.github.com" + path + "/logs", {
    redirect: "manual",
    signal,
    headers: { Authorization: "Bearer " + token, "User-Agent": "workbench-review" },
  });
  const dest = res.headers.get("location");
  await res.body?.cancel();
  if (res.status !== 302 || !dest) return;
  const url = URL.parse(dest);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !/^(?:[a-z0-9-]+\.blob\.core\.windows\.net|[a-z0-9-]+\.actions\.githubusercontent\.com)$/.test(url.hostname)
  )
    return;
  const response = await fetch(url, {
    signal,
    redirect: "error",
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });
  return textWithinLimit(response);
}

export function openJobReader(org: string, binding: CompanyRepository): JobReader {
  let scoped: Promise<string> | undefined;
  const deadline = AbortSignal.timeout(20000);
  return async (sha, job) => {
    if (deadline.aborted || !permitsJobLogs(org, binding) || !Number.isSafeInteger(job.id) || job.id < 1) return;
    scoped ??= repositoryAccess(binding, "actions");
    const token = await scoped;
    const path = "/repos/" + binding.repo + "/actions/jobs/" + job.id;
    const info = jobSchema.parse(await githubRequest(path, token, undefined, deadline));
    const expected = "https://github.com/" + binding.repo + "/actions/runs/" + job.run + "/job/" + job.id;
    if (
      info.id !== job.id ||
      info.run_id !== job.run ||
      info.head_sha !== sha ||
      info.conclusion !== job.status ||
      info.html_url.toLowerCase() !== expected.toLowerCase() ||
      Date.parse(info.completed_at) < Date.parse(info.started_at)
    )
      return;
    const log = await fetchLog(path, token, AbortSignal.any([deadline, AbortSignal.timeout(10000)]));
    return log ? { log, started: info.started_at, completed: info.completed_at } : undefined;
  };
}
