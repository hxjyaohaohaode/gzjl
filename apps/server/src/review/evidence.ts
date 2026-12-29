import { analyzeChanges, readChanges } from "./github-files.js";
import { historySummary, readBranchHistory, type BranchHistory } from "./branch-history.js";
import { spawn } from "node:child_process";
import { tencentDocument, tencentConfigured } from "./tencent-docs.js";
import { branchName, gitMarker, matchBranch, submittedUrls } from "./submitted-references.js";
import { createHash } from "node:crypto";
import { githubRequest, resolveBindings, repositoryAccess, submittedBindings, tenantRepository, tenantScope } from "./company-github.js";
import type { ReviewPolicy } from "@workbench/shared";
import { MaterialUnavailable } from "./material-unavailable.js";
export { MaterialUnavailable } from "./material-unavailable.js";
import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { resolve } from "node:path";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  evidenceReadings,
  type attachments,
  projectMembers,
  projects as projectTable,
} from "@workbench/db/schema";
import { z } from "zod";
import { createS3CompatibleClient } from "../storage/s3-compatible-client.js";
import type { ServerConfig } from "../config.js";
import { digest } from "./lifecycle.js";

export type Item = Pick<
  typeof attachments.$inferSelect,
  | "id"
  | "organizationId"
  | "status"
  | "visibility"
  | "kind"
  | "externalUrl"
  | "textContent"
  | "version"
  | "sha256"
  | "objectKey"
  | "sizeBytes"
>;
const max = 8388608;
const fail = (reason: string): never => {
  throw new MaterialUnavailable(reason);
};
const parts = z
  .array(
    z.object({
      at: z.string(),
      text: z.string(),
      score: z.number().optional(),
      box: z.array(z.array(z.number())).optional(),
    }),
  )
  .min(1);
export type Reading = {
  id: string;
  version: number;
  source: string;
  parts: z.infer<typeof parts>;
  weak: boolean;
  fingerprint: string;
};
export function publicV4(ip: string) {
  const [a, b, c] = ip.split(".").map(Number);
  return (
    !!a &&
    a < 224 &&
    a !== 10 &&
    a !== 127 &&
    !(a === 169 && b === 254) &&
    !(a === 100 && b! >= 64 && b! <= 127) &&
    !(a === 172 && b! >= 16 && b! <= 31) &&
    !(a === 192 && (b === 168 || b === 0 || b === 88)) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113)
  );
}
function clean(url: URL) {
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname)
  )
    fail("仅可读取已授权站点的无凭证 HTTPS 链接");
}
export function deploymentHosts(org: string) {
  const prefix = org + "@";
  return (process.env.REVIEW_PUBLIC_HOSTS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length).toLowerCase());
}

async function publicPage(url: URL, org: string, hosts: string[]) {
  if (process.env.REVIEW_PUBLIC_WEB_ORG !== org && ![...deploymentHosts(org), ...hosts].includes(url.hostname)) fail("站点尚未授权，请由负责人添加确切域名");
  const { address } = await lookup(url.hostname, { family: 4 });
  if (!publicV4(address)) fail("站点地址不允许访问");
  const response = await new Promise<{ data: Buffer; mime: string }>((ok, no) => {
    const req = get(
      {
        hostname: address,
        path: url.pathname,
        servername: url.hostname,
        headers: { Host: url.hostname, "Accept-Encoding": "identity" },
        signal: AbortSignal.timeout(10000),
      },
      (res) => {
        const mime = (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
        if (res.statusCode === 408 || res.statusCode === 429 || (res.statusCode ?? 0) >= 500) {
          res.destroy();
          no(Object.assign(new Error("站点暂时不可用"), { retryable: true }));
          return;
        }
        if (
          res.statusCode !== 200 ||
          res.headers["content-range"] ||
          Number(res.headers["content-length"]) > max
        ) {
          res.destroy();
          no(new MaterialUnavailable("未取得完整原件，请核对访问权限、链接或文件大小"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > max) res.destroy(new MaterialUnavailable("链接文件超过 8 MB，请分开提交"));
          else chunks.push(chunk);
        });
        res.on("error", no);
        res.on("end", () => {
          if (!res.complete || !size) return no(new MaterialUnavailable("站点未返回完整正文"));
          ok({ data: Buffer.concat(chunks), mime });
        });
      },
    );
    req.on("error", no);
  });
  return readWebPayload(response.data, response.mime);
}

const signatures: Record<string, string> = {
  "application/pdf": "255044462d",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "504b0304",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "504b0304",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "504b0304",
  "image/png": "89504e470d0a1a0a",
  "image/jpeg": "ffd8ff",
  "image/webp": "52494646",
  "image/gif": "47494638",
  "image/bmp": "424d",
};

export async function readWebPayload(data: Buffer, mime: string): Promise<Reading["parts"]> {
  if (!data.length || data.length > max) return fail("未取得有效大小的链接原件");
  if (!/^text\/(plain|html|markdown|csv|tab-separated-values)$/.test(mime)) {
    const magic = data.subarray(0, 12).toString("hex");
    const expected =
      mime === "application/octet-stream"
        ? Object.values(signatures).find((sig) => magic.startsWith(sig))
        : Object.hasOwn(signatures, mime)
          ? signatures[mime]
          : undefined;
    if (!expected || !magic.startsWith(expected)) return fail("链接内容与文件类型不一致或格式不支持");
    return parseFile(data);
  }
  if (data.length > 250000) return fail("正文较长，请分段提供原件");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return fail("原文编码未能识别，请直接提交原件");
  }
  if (text.includes("\0")) return fail("无法解码链接原文");
  if (mime === "text/html" || /<(?:!doctype\s+html|html|body)\b/i.test(text)) {
    if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(text)) return fail("页面要求登录，请授权或直接上传原件");
    text = text
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|head|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&(?:nbsp|#160);/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/\s+/g, " ")
      .trim();
    if (
      text.length < 12 ||
      /请先?登录|登录后(?:查看|访问)|需要权限|暂无访问权限|申请访问权限|sign in to (?:view|access)|access denied|enable javascript/i.test(
        text,
      )
    )
      return fail("该页需要登录、授权或动态加载，未取得可核对正文");
  }
  if (!text.trim() || text.length > 50000) return fail("正文为空或超出读取范围，请提供分段原件");
  return [{ at: "正文", text: text.trim() }];
}

export function githubReference(url: URL) {
  clean(url);
  const root = /^\/([\w-]+\/[\w.-]+?)\/?$/.exec(url.pathname);
  if (url.hostname === "github.com" && root && ![".", ".."].includes(root[1]!.split("/")[1]!))
    return { repo: root[1]!, kind: "repository", ref: "" };
  const match = /^\/([\w-]+\/[\w.-]+)\/(commit|pull|issues|tree)\/(.+?)\/?$/.exec(url.pathname);
  if (!match || url.hostname !== "github.com") return fail("需要可定位的分支、提交、合并请求或议题。");
  const [, repo, kind, raw] = match;
  if (kind === "tree") return { repo: repo!, kind: "branch", ref: branchName(raw!) };
  if (kind === "commit" ? !/^[a-f\d]{7,40}$/i.test(raw!) : !/^\d{1,12}$/.test(raw!)) return fail("仓库引用不完整");
  return { repo: repo!, kind: kind!, ref: raw! };
}
type WorkWindow = { startAt: Date; endAt: Date };
export async function github(
  url: URL,
  org: string,
  projects: string[],
  member: string,
  window?: WorkWindow,
  configured: ReviewPolicy["githubBindings"] = null,
  fromDescription = false,
) {
  const { repo, kind, ref: requested } = githubReference(url);
  let ref = requested;
  const candidates = submittedBindings(org, configured, repo).filter(
    b => projects.includes(b.project) || (configured === null && tenantScope(b, org)),
  );
  if (candidates.length !== 1) return fail("链接没有唯一匹配的组织、业务项目和私库授权。");
  const binding = candidates[0]!;
  if (kind === "repository") {
    if (!window || !binding.accounts[member] || !binding.accountIds?.[member] || !binding.repositoryId)
      return fail("项目首页需对应授权的成员、仓库与工时时段");
    // The project URL is a scope selector. The mandatory investigation reads
    // this member's actual work across branches, never an unrelated HEAD.
    await repositoryAccess(binding, "commit");
    return { location: "项目首页 · 已确认授权范围", branchGuard: null, weak: true,
      text: JSON.stringify({ repo, kind, scopeOnly: true, note: "仅定位仓库，工作依据见时段内本人改动" }) };
  }
  const accessToken = await repositoryAccess(binding, kind);
  const api = githubRequest;
  const path = "/repos/" + repo + "/";
  const identity = binding.accounts[member];
  const accountId = binding.accountIds?.[member];
  const historyFor = async (branch:string) => {
    if (kind !== "branch" || !window || !binding.repositoryId || !accountId || !identity) return;
    return readBranchHistory(suffix => api(path + suffix, accessToken), binding.repo, branch,
      { login:identity, id:accountId }, window);
  };
  // A branch may have been merged, deleted, recreated or advanced since
  // submission. Prefer its exact in-window activity to a present-day alias.
  // The optional lookup must not break a valid live reference.
  let historyError: unknown;
  const optionalHistory = (name:string) => historyFor(name).catch((err:unknown) => {
    historyError = err;
    return undefined;
  });
  let history = kind === "branch" ? await optionalHistory(ref) : undefined;
  if (kind === "branch" && fromDescription && !history) {
    const names:string[]=[];
    for(let page=1; page<=5; page++){
      const batch = z.array(z.object({name:z.string()})).parse(await api(path+"branches?per_page=100&page="+page,accessToken));
      names.push(...batch.map(b=>b.name));
      if(names.includes(requested)||batch.length<100) break;
      if(page===5) return fail("分支列表未读完，请提供完整的分支链接。");
    }
    try { ref=matchBranch(requested,names); }
    catch (err) {
      if (historyError && !(historyError instanceof MaterialUnavailable)) throw historyError;
      throw err;
    }
    if (ref !== requested) history = await optionalHistory(ref);
  }
  const branchPath = path + "git/ref/heads/" + ref.split("/").map(encodeURIComponent).join("/");
  async function resolveBranch() {
    const value = await api(branchPath, accessToken);
    if (
      value.ref !== "refs/heads/" + ref ||
      value.object?.type !== "commit" ||
      !/^[a-f\d]{40}$/i.test(value.object?.sha)
    )
      return fail("不能精确定位到所提交的分支。");
    return String(value.object.sha);
  }
  const head = kind === "branch" ? history?.events.at(-1)?.sha ?? await resolveBranch() : undefined;
  const commit = kind === "commit" || kind === "branch";
  const obj = await api(
    path + (commit ? "commits" : kind === "pull" ? "pulls" : "issues") + "/" + (head ?? ref),
    accessToken,
  );
  if (
    commit &&
    (!/^[0-9a-f]{40}$/i.test(obj.sha) ||
      !String(obj.sha)
        .toLowerCase()
        .startsWith((head ?? ref).toLowerCase()))
  )
    return fail("提交版本与链接不符");
  if (!commit && String(obj.number) !== ref) return fail("仓库对象与链接不符");
  const idMismatch = !!binding.repositoryId && (!accountId || accountId !== (obj.author?.id ?? obj.user?.id));
  const author = obj.author?.login ?? obj.user?.login;
  const sha = obj.sha ?? obj.head?.sha;
  if (sha && !/^[0-9a-f]{40}$/i.test(sha)) return fail("提交版本不完整");
  const runs = sha ? await api(path + "commits/" + sha + "/check-runs?per_page=100", accessToken) : null;
  const checks: string[] = runs?.check_runs?.map((r: { conclusion: string }) => r.conclusion) ?? [];
  const reviews = kind === "pull" ? await api(path + "pulls/" + ref + "/reviews?per_page=100", accessToken) : [];
  const extras: string[] = kind === "pull" ? reviews.map((r: { state: string }) => r.state) : checks;
  const { files, complete } = commit || kind === "pull"
    ? await readChanges(
        (suffix) => api(path + suffix, accessToken),
        kind === "pull" ? { pull: ref } : { sha, initial: obj.files ?? [] },
      )
    : { files: [], complete: true };
  // File metadata only. Never forward repository patches.
  const changes = files.map(file => ({
    file: file.filename,
    change: file.status,
    added: file.additions,
    removed: file.deletions,
  }));
  let activity: { inWindow: number; truncated: boolean; timestamps: string[] } | undefined;
  if (identity && window && sha) {
    const query = new URLSearchParams({
      author: identity,
      since: window.startAt.toISOString(),
      until: window.endAt.toISOString(),
      per_page: "100",
      sha,
    });
    const commits = await api(path + "commits?" + query.toString(), accessToken);
    const timestamps = commits
      .filter(
        (v: { author?: { login?: string; id?: number } }) =>
          v.author?.login?.toLowerCase() === identity.toLowerCase() &&
          (!binding.repositoryId || (!!accountId && v.author?.id === accountId)),
      )
      .map((v: { commit: { author: { date: string } } }) => v.commit.author.date)
      .filter((date: string) => Date.parse(date) >= +window.startAt && Date.parse(date) < +window.endAt);
    activity = {
      inWindow: timestamps.length,
      truncated: commits.length >= 100,
      timestamps: timestamps.slice(0, 12),
    };
  }
  const branchGuard = head
    ? {
        head,
        ...(history ? { history } : {}),
        confirm: async () => {
          if (history) {
            const fresh = await historyFor(ref);
            if (!fresh || digest(fresh) !== digest(history)) return fail("本时段分支活动发生变化，需重新核对");
            return;
          }
          if (head !== (await resolveBranch())) return fail("审核期间分支已有新提交，请核对提交时的具体版本。");
        },
      }
    : null;
  if (!history) await branchGuard?.confirm();
  const actual = Date.parse(obj.commit?.author?.date ?? obj.updated_at);
  const distant =
    window &&
    (!Number.isFinite(actual) || actual < +window.startAt - 86400000 || actual > +window.endAt + 86400000);
  const incomplete =
    !complete || (obj.changed_files ?? files.length) !== changes.length ||
    reviews.length >= 100 ||
    runs?.total_count > checks.length;
  const label = kind === "branch" ? "分支" : kind === "pull" ? "合并请求" : kind === "issues" ? "议题" : "提交";
  const location = [
    label + " " + (kind === "branch" ? ref + " · " : "") + String(sha ?? ref).slice(0, 12),
    ...(history ? ["按原时段核实本人建分支及推送 " + history.events.length + " 次"] : []),
    ...(window && !identity ? ["未核实提交人身份"] : []),
    ...(activity ? ["时段内本人提交 " + activity.inWindow + (activity.truncated ? "+" : "") + " 次"] : []),
    ...(commit || kind === "pull"
      ? [
          changes.length + " 个文件",
          checks.length
            ? "检查通过 " + checks.filter((state) => state === "success").length + "/" + checks.length
            : "没有检查记录",
        ]
      : []),
    ...(incomplete ? ["读取不完整"] : []),
  ].join(" · ");
  return {
    location,
    branchGuard,
    text: JSON.stringify({
      kind,
      ...(head ? { branch: ref, head } : {}),
      ...(history ? { branchActivity: historySummary(history) } : {}),
      ref: obj.sha ?? obj.head?.sha ?? obj.number,
      title: obj.commit?.message ?? obj.title,
      time: obj.commit?.author?.date ?? obj.updated_at,
      authorMatches: !idMismatch && !!identity && author?.toLowerCase() === identity.toLowerCase(),
      committerMatches: !!identity && obj.committer?.login === identity,
      merged: obj.merged,
      state: obj.state,
      checksOrReviews: extras,
      checks,
      changes: changes.length <= 48 ? changes : undefined,
      changeSummary: analyzeChanges(files, ""),
      incomplete,
      activity,
      distant,
      description: String(obj.body ?? "").slice(0, 1000),
    }),
    weak:
      !!history?.partial || (fromDescription && requested !== ref) || idMismatch ||
      !!distant ||
      !changes.length ||
      incomplete ||
      !!activity?.truncated ||
      !checks.length ||
      (!!window && !activity?.inWindow) ||
      checks.some((value) => value !== "success") ||
      !identity ||
      identity.toLowerCase() !== author?.toLowerCase() ||
      author?.endsWith("[bot]") ||
      kind === "issues" ||
      (kind === "commit" && (!extras?.length || extras.some((v: unknown) => v !== "success"))) ||
      (kind === "pull" && (!obj.merged || !extras?.includes("APPROVED") || extras.includes("CHANGES_REQUESTED"))),
  };
}

// Only surface known reason codes. Paths, snippets, interpreter diagnostics
// and values from an attachment must never be copied into a message.
export function readerFailure(stderr:string) {
  const reason = /(?:^|\n)ValueError: ([a-z ,]+)\s*$/u.exec(stderr)?.[1];
  if (reason === "unsupported member") return "压缩包内有暂不支持的文件类型或额外的压缩层，未能读取全包";
  if (reason === "unsafe archive entry" || reason === "directory payload") return "压缩包内有不安全的路径、重名文件或特殊条目，读取已停止";
  if (reason === "coverage" || reason === "bundle limits" || reason === "single line length")
    return "附件的展开体积、行数或正文长度超过本次读取范围，未将片段视作完整原件";
  if (reason === "unreadable member" || reason === "invalid nested archive" || reason === "empty bundle")
    return "压缩包内有空白文档或无法解析的文件，未能核对完整内容";
  if (reason === "formula" || reason === "hidden cells" || reason === "hidden sheet")
    return "表格含公式或隐藏数据，无法直接验证可见数值";
  if (reason === "no text") return "图片中未识别到可核对的文字，已保留原图";
  if (reason === "invalid pdf") return "PDF 文档无法打开或需要额外权限";
  return "文件无法完整读取";
}
export async function parseFile(data: Buffer) {
  if (data.length > max) fail("附件超过解析上限");
  const python = process.env.REVIEW_PYTHON;
  if (!python) return fail("未接入本地文档识别器");
  const script =
    process.env.REVIEW_READER ??
    resolve(
      import.meta.dirname,
      import.meta.dirname.endsWith("dist")
        ? "../../../scripts/review-reader.py"
        : "../../../../scripts/review-reader.py",
    );
  return new Promise<z.infer<typeof parts>>((ok, no) => {
    const proc = spawn(python, ["-I", "-B", script], {
      windowsHide: true,
      timeout: 45000,
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        OMP_NUM_THREADS: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let result = "", diagnostic = "", tooLarge = false;
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => { diagnostic = (diagnostic + chunk).slice(-2048); });
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d) => {
      if (tooLarge) return;
      result += d;
      if (result.length > 3500000) { tooLarge = true; proc.kill(); }
    });
    proc.on("error", no);
    proc.stdin.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE") no(e); });
    proc.stdin.end(data);
    proc.on("close", (code, signal) => {
      try {
        if (tooLarge) fail("附件识别结果超过可核对的范围，未采纳不完整内容");
        if (signal) throw Object.assign(new Error("附件识别中断"), { retryable: true });
        if (code !== 0) fail(readerFailure(diagnostic));
        ok(parts.parse(JSON.parse(result)));
      } catch (e) {
        no(e);
      }
    });
  });
}
export type BranchGuard = { head: string; history?: BranchHistory; confirm: () => Promise<void> };
export async function readMaterial(
  db: Database,
  config: ServerConfig,
  item: Item,
  projects: string[],
  member: string,
  external: boolean,
  window?: WorkWindow,
  hosts: string[] = [],
  configured: ReviewPolicy["githubBindings"] = null,
  onBranch?: (guard: BranchGuard) => void,
): Promise<Reading> {
  if (item.status !== "available" || item.visibility === "private") fail("材料未就绪");
  const key = digest(["v2", item.id, item.version, item.sha256, item.visibility, member, projects]);
  let source = "本人提供的文字",
    weak = true;
  let fragments: z.infer<typeof parts>;
  if (item.kind === "file") {
    if (
      !item.objectKey ||
      !item.sha256 ||
      !item.sizeBytes ||
      item.sizeBytes > max ||
      !config.S3_BUCKET ||
      !config.S3_ACCESS_KEY_ID ||
      !config.S3_SECRET_ACCESS_KEY
    )
      return fail("文件大小、完整性或存储授权待核实");
    const [cached] = await db
      .select()
      .from(evidenceReadings)
      .where(
        and(
          eq(evidenceReadings.organizationId, item.organizationId),
          eq(evidenceReadings.key, key),
          gt(evidenceReadings.expires, new Date()),
        ),
      );
    if (cached) return cached.reading as Reading;
    const client = createS3CompatibleClient({
      region: config.S3_REGION,
      ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY },
    });
    try {
      const object = await client.send(
        new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: item.objectKey, Range: "bytes=0-" + max }),
        { abortSignal: AbortSignal.timeout(15000) },
      );
      const data = Buffer.from(await object.Body!.transformToByteArray());
      if (data.length !== item.sizeBytes || createHash("sha256").update(data).digest("hex") !== item.sha256)
        fail("文件完整性校验不一致");
      fragments = await parseFile(data);
      source = "附件正文或识别结果";
      // Bundling self-reported logs must not turn them into independent proof.
      weak = fragments.some((p) => p.score !== undefined || p.at === "text" || p.at.startsWith("压缩包第 "));
    } finally {
      client.destroy();
    }
  } else {
    const value = item.textContent ?? "";
    const marker = item.externalUrl || !window ? null : gitMarker(value);
    const links = item.externalUrl ? [item.externalUrl] : submittedUrls(value);
    if (marker) {
      if (!external) fail("外链核验尚未授权");
      const bindings = resolveBindings(item.organizationId, configured).filter((r) =>
        projects.includes(r.project) || (configured === null && r.project === item.organizationId && tenantRepository(item.organizationId)?.repo === r.repo),
      );
      if (bindings.length !== 1) fail("当前项目未唯一绑定私库，请直接提交对应的分支或提交链接。");
      links.push("https://github.com/" + bindings[0]!.repo + marker);
    }
    if (links.length > 4) fail("材料链接数量需分批复核");
    fragments = value ? [{ at: "原文", text: value }] : [];
    for (const ref of links) {
      if (!external) fail("外链核验尚未授权");
      const url = new URL(ref);
      if (url.hostname === "docs.qq.com") {
        if (![...deploymentHosts(item.organizationId), ...hosts].includes(url.hostname))
          return fail("请先为本组织授权腾讯文档域名 docs.qq.com。");
        const publicDocument = process.env.REVIEW_PUBLIC_WEB_ORG === item.organizationId &&
          !(await tencentConfigured(item.organizationId));
        if(publicDocument && (url.protocol!=="https:" || url.port || url.username || url.password ||
          !/^\/(?:doc|sheet)\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname))) return fail("请提供可读取的腾讯文档或表格链接");
        const content = publicDocument
          ? await publicPage(new URL(url.origin+url.pathname),item.organizationId,hosts)
          : await tencentDocument(url, item.organizationId);
        if(publicDocument && (url.searchParams.has("tab") || content.reduce((n,p)=>n+p.text.length,0)<80 ||
          content.some(p=>/请登录|扫码登录|申请访问|无权访问|开启 JavaScript|加载中/.test(p.text))))
          return fail("腾讯文档需授权或指定工作表，请补充可读取的原件。");
        fragments.push(...content);
        weak = true;
        source = "腾讯文档";
        continue;
      }
      clean(url);
      const serverScoped = url.hostname === "github.com" && configured === null &&
        submittedBindings(item.organizationId, configured, githubReference(url).repo)
          .some(b => tenantScope(b, item.organizationId));
      if (url.hostname === "github.com" && window && !serverScoped) {
        const { repo } = githubReference(url);
        const selected = resolveBindings(item.organizationId, configured).filter(
          (b) => projects.includes(b.project) && b.repo.toLowerCase() === repo.toLowerCase(),
        );
        if (selected.length !== 1 || !selected[0]?.accounts[member])
          return fail("没有唯一的私库授权和成员身份映射。");
        const [active] = await db
          .select({ id: projectMembers.id })
          .from(projectMembers)
          .innerJoin(projectTable, eq(projectTable.id, projectMembers.projectId))
          .where(
            and(
              eq(projectMembers.projectId, selected[0].project),
              eq(projectMembers.membershipId, member),
              isNull(projectMembers.leftAt),
              eq(projectTable.organizationId, item.organizationId),
              isNull(projectTable.archivedAt),
              isNull(projectTable.deletedAt),
            ),
          )
          .limit(1);
        if (!active) return fail("项目已归档或提交人不在该项目内。");
      }
      source = url.hostname;
      if (url.hostname === "github.com") {
        const r = await github(url, item.organizationId, projects, member, window, configured, !!marker);
        if (r.branchGuard) onBranch?.(r.branchGuard);
        weak = r.weak || links.length > 1;
        fragments.push({ at: r.location, text: r.text });
      } else {
        const content = await publicPage(url, item.organizationId, hosts);
        fragments.push(...content);
        weak = true;
      }
    }
  }
  if (!fragments.some((p) => p.text.trim())) fail("没有可读正文");
  const reading = {
    id: item.id,
    version: item.version,
    source,
    weak,
    parts: fragments,
    fingerprint: digest(fragments),
  };
  if (item.kind === "file")
    await db
      .insert(evidenceReadings)
      .values({ organizationId: item.organizationId, key, expires: new Date(Date.now() + 3600000), reading })
      .onConflictDoUpdate({ target: [evidenceReadings.organizationId, evidenceReadings.key],
        set: { reading, expires: new Date(Date.now() + 3600000) } });
  return reading;
}
