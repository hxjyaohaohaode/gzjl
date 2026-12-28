import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { CompanyRepository } from "@workbench/shared";
import { api } from "./api.js";

export type GitHubAccess = {
  configured: boolean;
  installUrl?: string | null;
  organizationId: string;
  installations: string[];
  repos: number;
  serverRepository?: string;
  projects: number;
  accounts: number;
  linked?: { name: string; login: string; identityVerified: boolean }[];
  bindings?: { project: string; repo: string; mappedMembers: number }[];
};
type Roster = { id: string; name: string; member: string; label: string };
type Repo = { repo: string; repositoryId: number };
type AccessProps = {
  status: GitHubAccess;
  bindings: CompanyRepository[] | null;
  enabled: boolean;
  onChange: (rows: CompanyRepository[]) => void;
  onToggle: (enabled: boolean) => void;
  onConfirm: () => void;
  dirty: boolean;
  pending: boolean;
};

export function CompanyRepositories({
  status,
  bindings,
  enabled,
  onChange,
  onToggle,
  onConfirm,
  dirty,
  pending,
}: AccessProps) {
  const [expanded, setExpanded] = useState(false);
  const [installation, selectInstallation] = useState(status.installations?.[0] ?? "");
  const [project, selectProject] = useState("");
  const [repoId, selectRepo] = useState("");
  const [page, setPage] = useState(1);
  const rows = bindings ?? [];
  const ready = status.configured && !!installation;
  const roster = useQuery({
    queryKey: ["review-github-roster", status.organizationId],
    queryFn: () => api<{ items: Roster[] }>("/api/review/github/roster"),
    enabled: expanded && (ready || !!rows.length),
  });
  const list = useMutation({
    mutationFn: (number: number) =>
      api<{ items: Repo[]; more: boolean }>("/api/review/github/repositories", {
        method: "POST",
        body: { installation, page: number },
      }),
    onSuccess: (_, number) => {
      setPage(number);
      selectRepo("");
    },
  });
  const projects = new Map((roster.data?.items ?? []).map((item) => [item.id, item.name]));
  const chosen = list.data?.items.find((item) => String(item.repositoryId) === repoId);
  const add = () => {
    if (!chosen || !project) return;
    onChange([...rows, { ...chosen, installation, project, accounts: {} }]);
    selectRepo("");
  };
  const setAccount = (index: number, member: string, login: string) => {
    const accounts = { ...rows[index]!.accounts };
    if (login.trim()) accounts[member] = login.trim().replace(/^@/, "");
    else delete accounts[member];
    onChange(rows.map((row, i) => (i === index ? { ...row, accounts } : row)));
  };
  if(status.serverRepository && status.configured) return (
    <details className="company-repositories">
      <summary>公司私库 · 服务器已连接 · 已绑定 {status.linked?.length ?? status.accounts} 人</summary>
      <p>{status.serverRepository} · 只读 · {enabled ? "按提交内容核对" : "外链核验已暂停"}</p>
      {!!status.linked?.length && <ul className="company-identities">
        {status.linked.map(({ name, login, identityVerified }) =>
          <li key={login}><strong>{name}</strong><span>@{login}</span>
            <small>{identityVerified ? "已核对账号 ID" : "待核对身份"}</small></li>)}
      </ul>}
      <p>研发工时未附链接时，按本人账号和申报时段查找提交。指定分支会单独核对，重名时由人工确认。</p>
    </details>
  );
  return (
    <details className="company-repositories" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>公司 GitHub 私库 · {status.repos ? status.repos + " 个已绑定" : "未绑定"}</summary>
      <p>在已授权项目中按本人和申报时段核对提交、文件和检查结果。纯会议、文档等工作不查仓库。</p>
      {!ready && (
        <div className="company-setup">
          <h4>接入公司仓库</h4>
          <ol>
            <li>
              由公司管理员为选定的私库安装只读 GitHub App。授予元数据、内容、检查、拉取请求与议题的读取权限。
            </li>
            <li>服务端配置应用 ID、私钥路径及本组织对应的安装 ID。私钥只保存在服务端。</li>
            <li>返回此处选择业务项目和私库，关联员工的 GitHub 用户名。</li>
          </ol>
          {status.organizationId && (
            <small>
              本组织 ID · <code>{status.organizationId}</code>
            </small>
          )}
          {status.installUrl && (
            <a href={status.installUrl} target="_blank" rel="noreferrer">
              在 GitHub 选择公司仓库
            </a>
          )}
        </div>
      )}
      {ready && (
        <div className="rv-grid">
          <label>
            公司安装授权
            <select
              value={installation}
              disabled={list.isPending}
              onChange={(e) => {
                selectInstallation(e.target.value);
                list.reset();
                selectRepo("");
                setPage(1);
              }}
            >
              {status.installations.map((id) => (
                <option key={id} value={id}>
                  安装 {id}
                </option>
              ))}
            </select>
          </label>
          <label>
            关联业务项目
            <select
              value={project}
              onChange={(e) => {
                selectProject(e.target.value);
                selectRepo("");
              }}
            >
              <option value="">请选择项目</option>
              {[...projects].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <div className="rv-actions">
            <button type="button" disabled={list.isPending} onClick={() => list.mutate(1)}>
              {list.isPending ? "读取中…" : list.data ? "刷新私库列表" : "读取已授权私库"}
            </button>
          </div>
          {list.data && (
            <>
              <label>
                已授权的私有仓库
                <select value={repoId} onChange={(e) => selectRepo(e.target.value)}>
                  <option value="">{list.data.items.length ? "请选择私库" : "此页没有可用私库"}</option>
                  {list.data.items.map((r) => (
                    <option
                      key={r.repositoryId}
                      value={r.repositoryId}
                      disabled={rows.some((row) => row.project === project && row.repositoryId === r.repositoryId)}
                    >
                      {r.repo}
                    </option>
                  ))}
                </select>
              </label>
              <div className="rv-actions">
                {page > 1 && (
                  <button type="button" disabled={list.isPending} onClick={() => list.mutate(page - 1)}>
                    上一页
                  </button>
                )}
                {list.data.more && (
                  <button type="button" disabled={list.isPending} onClick={() => list.mutate(page + 1)}>
                    下一页
                  </button>
                )}
                <button type="button" disabled={!chosen || !project || list.isPending} onClick={add}>
                  添加到项目
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {ready && roster.data && !projects.size && <p>当前没有包含在职成员的业务项目。</p>}
      {(list.error || roster.error) && <p role="alert">{list.error?.message ?? roster.error?.message}</p>}
      {bindings === null && !!status.bindings?.length && (
        <div className="revision-row">
          <div>服务端已有绑定 · {status.bindings.map((b) => b.repo).join("、")}</div>
          <button type="button" onClick={() => onChange([])}>
            停止使用这些绑定
          </button>
        </div>
      )}
      {rows.map((row, index) => (
        <div className="company-binding" key={row.project + "/" + row.repositoryId}>
          <div className="revision-row">
            <div>
              <b>{row.repo}</b>
              <small>
                {projects.get(row.project) ?? "核对项目状态"} · 已关联 {Object.keys(row.accounts).length} 人
              </small>
            </div>
            <button type="button" onClick={() => onChange(rows.filter((_, i) => i !== index))}>
              解除绑定
            </button>
          </div>
          <div className="rv-grid">
            {roster.data?.items
              .filter((r) => r.id === row.project)
              .map((r) => (
                <label key={r.member}>
                  {r.label}
                  <input
                    value={row.accounts[r.member] ?? ""}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="GitHub 用户名，留空不核验"
                    maxLength={39}
                    onChange={(e) => setAccount(index, r.member, e.target.value)}
                  />
                </label>
              ))}
          </div>
        </div>
      ))}
      {(!!rows.length || dirty || !!status.repos) && (
        <div className="rv-actions">
          <label className="rv-switch">
            <input
              type="checkbox"
              role="switch"
              checked={enabled}
              onChange={(event) => onToggle(event.target.checked)}
            />
            核验已授权的外链
          </label>
          <button type="button" className="rv-primary" disabled={pending || !dirty} onClick={onConfirm}>
            核对授权变更
          </button>
        </div>
      )}
    </details>
  );
}
