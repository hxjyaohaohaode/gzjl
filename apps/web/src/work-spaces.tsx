import { useEffect, useId, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Button } from "@workbench/ui";
import { api, hasOrganizationGrant, type Me } from "./api.js";
import { EvidenceInlinePreview } from "./pages.js";
import { WorkspaceDialog } from "./reference-primitives.js";
import { WorkspaceNavigation } from "./workspace-navigation.js";
import { ErrorMessage, LoadingBlock, PageHeader } from "./workspace-primitives.js";
import { WorkMemory } from "./work-memory.js";
import "./work-spaces.css";

const kinds = {
  pdf: "PDF",
  word: "Word",
  sheet: "表格",
  slide: "演示",
  image: "图片",
  url: "链接",
  text: "文字",
  other: "其他文件",
};
const visibility = {
  private: "仅本人",
  management_only: "本人及授权管理人员",
  project_visible: "授权项目成员",
};
type LibraryFile = {
  id: string;
  version: number;
  kind: "file" | "text" | "url";
  type: keyof typeof kinds;
  label: string | null;
  originalName: string | null;
  uploadedAt: string;
  displayName: string;
  uploadedBy: string;
  sizeBytes: number | null;
  origin: "work_session" | "reimbursement";
  entityId: string;
  visibility: keyof typeof visibility;
  receiptPending: boolean;
  mimeType: string | null;
};
type Detail = {
  previewMimeType: string | null;
  note: string | null;
  textContent?: string;
  externalUrl?: string;
  version: number;
};
type LibraryResult = {
  items: LibraryFile[];
  people: { id: string; name: string; count: number }[];
  total: number;
  next: string | null;
};
type Filters = { owner: string; from: string; to: string; origin: string; type: string };
const initial: Filters = { owner: "", from: "", to: "", origin: "", type: "" };

function fileSize(bytes: number | null) {
  if (bytes === null) return "";
  const index = bytes < 1024 ? 0 : bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3;
  return (
    (bytes / 1024 ** index).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) +
    " " +
    ["B", "KB", "MB", "GB"][index]
  );
}
function label(row: LibraryFile) {
  return row.originalName || row.label || kinds[row.type];
}
function sourcePath(item: LibraryFile, me: Me) {
  if (item.origin === "work_session") return "/work?record=" + item.entityId;
  const path =
    item.uploadedBy === me.user.membershipId
      ? "/reimbursements"
      : "/approvals/reimbursements" + (item.receiptPending ? "" : "/history");
  return path + "#reimbursement-" + item.entityId;
}
const timestamp = (row: LibraryFile, me: Me) =>
  new Date(row.uploadedAt).toLocaleString("zh-CN", {
    timeZone: me.user.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
function Preview({ row, me }: { row: LibraryFile; me: Me }) {
  const info = useQuery({
    queryKey: ["library-item", me.user.organizationId, me.user.membershipId, row.id, row.version],
    queryFn: ({ signal }) => api<Detail>(`/api/evidence/library/${row.id}?version=${row.version}`, { signal }),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
  });
  if (info.error) return <ErrorMessage error={info.error} onRetry={() => void info.refetch()} />;
  if (!info.data) return <LoadingBlock />;
  const { previewMimeType, note, textContent, externalUrl } = info.data;
  const link = `/api/attachments/${row.id}/open?mode=`;
  const origin = row.origin === "reimbursement" ? "报销单" : "工时记录";
  return (
    <section className="ws-preview">
      <h3>{label(row)}</h3>
      <p>
        {row.displayName} · <time dateTime={row.uploadedAt}>{timestamp(row, me)}</time> · {me.user.timezone}
      </p>
      <p>
        {kinds[row.type]} {fileSize(row.sizeBytes)} · 版本 {row.version} ·{" "}
        {row.visibility !== "private" && row.origin === "reimbursement"
          ? "申请人及授权财务人员"
          : visibility[row.visibility]}
      </p>
      <div className="ws-actions">
        {row.kind === "file" && (
          <a className="ws-action" href={link + "download"}>
            下载原文件
          </a>
        )}
        {previewMimeType && row.kind === "file" && (
          <a href={link + "preview"} rel="noopener noreferrer" target="_blank">
            单独预览
          </a>
        )}
        <Link to={sourcePath(row, me)}>定位{origin}</Link>
      </div>
      {note && <p>{note}</p>}
      {row.kind === "text" && <pre>{textContent}</pre>}
      {row.kind === "url" &&
        (externalUrl && /^https?:\/\//i.test(externalUrl) ? (
          <a className="ws-external" target="_blank" rel="noopener noreferrer" href={externalUrl}>
            {externalUrl}
          </a>
        ) : (
          <p>这个链接格式无法安全打开，请回原单核对。</p>
        ))}
      {row.kind === "file" &&
        (previewMimeType ? (
          <EvidenceInlinePreview item={{ ...row, status: "available", previewMimeType }} />
        ) : (
          <p>该格式请下载原文件查看。</p>
        ))}
    </section>
  );
}

function Library({ me, team }: { me: Me; team: boolean }) {
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [filters, change] = useState(initial);
  const [expanded, expand] = useState(false);
  const [open, setOpen] = useState<LibraryFile | null>(null);
  const filterId = useId();
  useEffect(() => {
    const timer = setTimeout(() => setSearch(draft.trim()), 230);
    return () => clearTimeout(timer);
  }, [draft]);
  const filtered = !!draft || Object.values(filters).some(Boolean);
  const invalid = !!filters.from && !!filters.to && filters.from > filters.to;
  const scope = team ? "team" : "self";
  const params = new URLSearchParams({ scope });
  for (const [key, value] of Object.entries({ ...filters, q: search })) if (value) params.set(key, value);
  const list = useInfiniteQuery({
    queryKey: ["library", me.user.organizationId, me.user.membershipId, params.toString()],
    initialPageParam: "",
    enabled: !invalid,
    refetchOnWindowFocus: true,
    staleTime: 0,
    gcTime: 0,
    queryFn: ({ signal, pageParam }) => {
      const query = new URLSearchParams(params);
      if (pageParam) query.set("cursor", pageParam);
      return api<LibraryResult>("/api/evidence/library?" + query, { signal });
    },
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const first = list.data?.pages[0];
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const reset = () => {
    change(initial);
    setDraft("");
    setSearch("");
  };
  const set = (field: keyof Filters, value: string) => change((current) => ({ ...current, [field]: value }));
  const dates = Number(!!filters.from || !!filters.to);
  const more = dates + Number(!!filters.origin) + Number(!!filters.owner);
  return (
    <>
      <div className="ws-tools">
        <input
          type="search"
          className="ws-search"
          aria-label="搜索资料"
          maxLength={120}
          placeholder={team ? "文件名、上传人、备注或链接" : "文件名、备注或链接"}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <select aria-label="资料类型" value={filters.type} onChange={(e) => set("type", e.target.value)}>
          <option value="">全部类型</option>
          {Object.entries(kinds).map(([key, name]) => (
            <option key={key} value={key}>
              {name}
            </option>
          ))}
        </select>
        <Button
          variant="secondary"
          size="compact"
          aria-controls={filterId}
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          筛选{more ? " · " + more : ""}
        </Button>
      </div>
      <div className="ws-filters" id={filterId} hidden={!expanded}>
        {team && (
          <label>
            上传人
            <select aria-label="上传人" value={filters.owner} onChange={(e) => set("owner", e.target.value)}>
              <option value="">全部上传人</option>
              {filters.owner && !first?.people.some((p) => p.id === filters.owner) && (
                <option value={filters.owner}>已选成员</option>
              )}
              {first?.people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.count}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          来源
          <select value={filters.origin} onChange={(e) => set("origin", e.target.value)}>
            <option value="">全部来源</option>
            <option value="work_session">工时记录</option>
            <option value="reimbursement">报销凭证</option>
          </select>
        </label>
        <label>
          上传起日
          <input
            type="date"
            value={filters.from}
            max={filters.to}
            onChange={(e) => set("from", e.target.value)}
          />
        </label>
        <label>
          上传止日
          <input
            type="date"
            value={filters.to}
            min={filters.from}
            onChange={(e) => set("to", e.target.value)}
          />
        </label>
      </div>
      <div className="ws-caption">
        <span aria-live="polite">
          {first ? `${first.total} 份 · ` : ""}
          {team ? "已按原单权限筛选" : "来自我的工时和报销"} · {me.user.timezone}
        </span>
        {filtered && (
          <button type="button" onClick={reset}>
            清除筛选
          </button>
        )}
      </div>
      {invalid ? (
        <p role="alert">请调整日期，结束日期不能早于开始日期。</p>
      ) : list.isPending ? (
        <LoadingBlock />
      ) : list.error && !list.isFetchNextPageError ? (
        <ErrorMessage error={list.error} onRetry={() => void list.refetch()} />
      ) : items.length === 0 ? (
        <p className="ws-empty">
          {filtered ? "没有匹配的资料" : team ? "暂时没有可查看的团队资料" : "还没有上传资料"}
        </p>
      ) : (
        <div aria-label="资料清单" className="ws-files">
          <div className="ws-file ws-head" aria-hidden="true">
            <span>资料名称</span>
            <span>上传人</span>
            <span>来源</span>
            <span>上传时间</span>
            <span>大小</span>
          </div>
          {items.map((row) => (
            <button type="button" className="ws-file" key={row.id} onClick={() => setOpen(row)}>
              <span className="ws-name">
                <span className="ws-format" data-kind={row.type} aria-hidden="true">
                  {kinds[row.type]}
                </span>
                <span title={label(row)}>{label(row)}</span>
              </span>
              <span>{row.displayName}</span>
              <span>{row.origin === "reimbursement" ? "报销凭证" : "工时记录"}</span>
              <time dateTime={row.uploadedAt}>{timestamp(row, me)}</time>
              <span>{fileSize(row.sizeBytes)}</span>
            </button>
          ))}
          {list.isFetchNextPageError && <p role="alert">更多资料暂时未能加载，可重试。</p>}
          {list.hasNextPage && (
            <Button
              variant="secondary"
              size="compact"
              disabled={list.isFetching}
              onClick={() => void list.fetchNextPage()}
            >
              {list.isFetchingNextPage ? "正在加载…" : "加载更多"}
            </Button>
          )}
        </div>
      )}
      <WorkspaceDialog open={!!open} title="资料详情" wide top onClose={() => setOpen(null)}>
        {open && <Preview row={open} me={me} />}
      </WorkspaceDialog>
    </>
  );
}

export default function WorkSpaces({ me }: { me: Me }) {
  const { pathname } = useLocation();
  const team = pathname.endsWith("/team");
  const memory = pathname.startsWith("/ai/memory");
  const allowed = hasOrganizationGrant(me, "ai.team_analysis");
  const tabs = memory
    ? [
        { to: "/ai/memory", label: "我的工作" },
        ...(allowed ? [{ to: "/ai/memory/team", label: "团队变化" }] : []),
      ]
    : [
        { to: "/library", label: "个人空间" },
        { to: "/library/team", label: "团队空间" },
      ];
  const title = memory ? "工作记忆" : "资料空间";
  let content: ReactNode;
  if (memory && team && !allowed) content = <p role="alert">当前账号没有团队分析权限。</p>;
  else
    content = memory ? (
      <WorkMemory key={pathname} me={me} team={team} />
    ) : (
      <Library key={pathname} me={me} team={team} />
    );
  return (
    <section className="work-spaces">
      <PageHeader title={title} />
      <div className="ws-nav">
        {tabs.length > 1 ? <WorkspaceNavigation label={title + "范围"} items={tabs} /> : <h2>我的工作记忆</h2>}
        {memory && <Link to={"/ai?from=memory" + (team ? "&scope=team" : "")}>与 AI 回顾</Link>}
      </div>
      {content}
    </section>
  );
}
