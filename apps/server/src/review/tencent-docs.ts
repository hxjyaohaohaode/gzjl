import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { MaterialUnavailable } from "./material-unavailable.js";

type Part = { at: string; text: string };
const blocked = (message: string): never => {
  throw new MaterialUnavailable(message);
};
const credentials = z.array(
  z
    .object({
      org: z.uuid(),
      clientId: z.string().min(1),
      clientSecret: z.string().min(1).optional(),
      openId: z.string().min(1).optional(),
      accessToken: z.string().min(1).optional(),
    })
    .strict(),
);
type Credential = z.infer<typeof credentials>[number];
type Session = { openId: string; accessToken: string; expires: number };
const tokens = new Map<string, Session>();

async function configFor(org: string) {
  const path = process.env.REVIEW_TENCENT_DOCS_FILE;
  if (!path) return null;
  try {
    const all = credentials.parse(JSON.parse(await readFile(path, "utf8")));
    const matches = all.filter((entry) => entry.org === org);
    return matches.length === 1 ? matches[0]! : null;
  } catch {
    return null;
  }
}
export async function tencentConfigured(org: string) {
  const value = await configFor(org);
  return !!(value && (value.clientSecret || (value.openId && value.accessToken)));
}

// Tencent Docs Open API only. Neither the submitted URL nor document links
// control the remote origin or receive application credentials.
async function json(path: string, headers: Record<string, string> = {}) {
  let response: Response;
  try {
    response = await fetch("https://docs.qq.com" + path, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw Object.assign(new Error("腾讯文档服务暂时不可达"), { retryable: true });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 408 || response.status === 429 || response.status >= 500)
      throw Object.assign(new Error("腾讯文档服务暂时不可达"), { retryable: true });
    return blocked("腾讯文档未允许读取，请确认已向组织的只读账号共享。");
  }
  const reader = response.body.getReader();
  const blocks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    size += result.value.byteLength;
    if (size > 8 * 1024 * 1024) {
      await reader.cancel();
      return blocked("腾讯文档过大，请提交涉及本次工作的具体片段。");
    }
    blocks.push(result.value);
  }
  try {
    const data = JSON.parse(Buffer.concat(blocks).toString("utf8"));
    if (!data || typeof data !== "object" || (data.ret ?? 0) !== 0 || (data.code ?? 0) !== 0 || data.error)
      throw new Error();
    return data.data ?? data;
  } catch {
    return blocked("未取得腾讯文档正文，请核对可见性、有效期和只读授权。");
  }
}

async function session(config: Credential) {
  if (config.accessToken && config.openId) return { accessToken: config.accessToken, openId: config.openId };
  if (!config.clientSecret) return blocked("缺少腾讯文档只读凭据。");
  const key = createHash("sha256").update(JSON.stringify(config)).digest("hex");
  const previous = tokens.get(key);
  if (previous && previous.expires > Date.now()) return previous;
  const query = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret });
  const result = await json("/oauth/v2/app-account-token?" + query);
  const verified = z
    .object({
      access_token: z.string().min(1),
      user_id: z.string().min(1),
      expires_in: z.coerce.number().positive(),
    })
    .safeParse(result);
  if (!verified.success) return blocked("腾讯文档的应用级账号授权失败。");
  const { access_token: accessToken, user_id: openId, expires_in: lifetime } = verified.data;
  const next = { accessToken, openId, expires: Date.now() + Math.max(0, lifetime - 120) * 1000 };
  for (const [id, row] of tokens) if (row.expires <= Date.now()) tokens.delete(id);
  tokens.set(key, next);
  return next;
}

type DocNode = { type?: string; text?: string; children?: DocNode[] };
function documentText(root: DocNode, version: number): Part[] {
  if (root?.type !== "Document" || !Array.isArray(root.children))
    return blocked("腾讯文档未返回完整正文，请补充可读原件。");
  const parts: Part[] = [];
  let paragraph = 0;
  const visit = (node: DocNode, depth: number): string => {
    if (depth > 64) return blocked("文档层级过深，请提交可定位的原件。");
    const text =
      node.type === "Text" && typeof node.text === "string"
        ? node.text
        : (node.children ?? []).map((child) => visit(child, depth + 1)).join("");
    if (node.type === "Paragraph") {
      paragraph++;
      const content = (text || node.text || "").trim();
      if (content) parts.push({ at: "版本 " + version + " · 第 " + paragraph + " 段", text: content });
      return "";
    }
    return text;
  };
  visit(root, 0);
  return parts;
}
function column(value: number): string {
  return (value > 26 ? column(Math.floor((value - 1) / 26)) : "") + String.fromCharCode(65 + ((value - 1) % 26));
}
const sheet = z.object({
  sheetID: z.string().regex(/^[\w-]+$/),
  title: z.string(),
  rowCount: z.int().positive(),
  columnCount: z.int().positive(),
  isVibile: z.boolean().optional(),
  isVisible: z.boolean().optional(),
});
const grid = z.object({
  rows: z.array(
    z.object({ values: z.array(z.object({ cellValue: z.record(z.string(), z.unknown()).nullish() })) }),
  ),
});
async function readTable(id: string, tab: string | null, get: (path: string) => Promise<unknown>) {
  const book = z
    .object({ getSheet: z.array(sheet) })
    .parse(await get("/openapi/sheetbook/v2/" + id + "/sheets-info"));
  const visible = book.getSheet.filter(
    (s) => s.isVisible !== false && s.isVibile !== false && (!tab || s.sheetID === tab),
  );
  if (visible.length !== 1) return blocked("请选择腾讯表格中本次工作的子表，复制包含 tab 的链接。");
  const selected = visible[0]!;
  const rows = selected.rowCount,
    cols = selected.columnCount;
  if (rows > 1000 || cols > 200 || rows * cols > 10000)
    return blocked("子表超出单次读取范围，请单独上传本次工作的表格或导出文件。");
  const range = "A1:" + column(cols) + rows;
  const result = z
    .object({ gridData: grid })
    .parse(await get("/openapi/spreadsheet/v3/files/" + id + "/" + selected.sheetID + "/" + range));
  const parts: Part[] = [];
  result.gridData.rows.forEach((row, i) => {
    const cells = row.values.flatMap(({ cellValue }, j) => {
      const item =
        cellValue?.text ??
        cellValue?.number ??
        cellValue?.boolean ??
        cellValue?.numberValue ??
        cellValue?.stringValue;
      return typeof item === "number" || typeof item === "boolean" || (typeof item === "string" && item.trim())
        ? [column(j + 1) + (i + 1) + "=" + String(item)]
        : [];
    });
    if (cells.length) parts.push({ at: selected.title + " · 第 " + (i + 1) + " 行", text: cells.join(" | ") });
  });
  return parts;
}

export async function tencentDocument(url: URL, org: string): Promise<Part[]> {
  const match = /^\/(doc|sheet)\/([A-Za-z0-9_-]{5,160})\/?$/.exec(url.pathname);
  if (url.origin !== "https://docs.qq.com" || url.username || url.password || !match)
    return blocked("请提交腾讯文档或腾讯表格的直接链接。");
  const config = await configFor(org);
  if (!config) return blocked("该组织尚未配置腾讯文档只读账号，可改交 Word、Excel 或 PDF 原件。");
  const auth = await session(config);
  const get = (path: string) =>
    json(path, { "Open-Id": auth.openId, "Client-Id": config.clientId, "Access-Token": auth.accessToken });
  const converted = await get("/openapi/drive/v2/util/converter?type=2&value=" + match[2]);
  if (typeof converted.fileID !== "string" || !/^[\w$-]{1,250}$/.test(converted.fileID))
    return blocked("未能识别腾讯文档编号。");
  const id = converted.fileID;
  const parts =
    match[1] === "sheet"
      ? await readTable(id, url.searchParams.get("tab"), get)
      : await get("/openapi/doc/v3/" + id).then((result) => {
          if (!Number.isSafeInteger(result.version)) return blocked("腾讯文档没有可核对的版本。");
          return documentText(result.document, result.version);
        });
  if (!parts.length) return blocked("腾讯文档未返回可读文字，请上传原件或截图。");
  return parts;
}
