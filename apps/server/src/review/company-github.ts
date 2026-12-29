import { sign } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { companyRepository, type CompanyRepository, type ReviewPolicy } from "@workbench/shared";
import { MaterialUnavailable } from "./material-unavailable.js";

const fail = (reason: string): never => {
  throw new MaterialUnavailable(reason);
};

export const githubRequest = async (path: string, token: string, body?: object, signal?:AbortSignal) => {
  const res = await fetch("https://api.github.com" + path, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "User-Agent": "workbench-review",
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 429 || res.status >= 500 || (res.status === 403 &&
        (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0")))
      throw Object.assign(new Error("仓库暂不可用"), { retryable: true });
    fail("仓库或版本不可读，请核对 GitHub App 安装授权和项目绑定");
  }
  const bytes: Uint8Array[] = [];
  let n = 0;
  const reader = res.body!.getReader();
  for (;;) {
    const v = await reader.read();
    if (v.done) break;
    n += v.value.length;
    if (n > 3000000) {
      await reader.cancel();
      fail("仓库响应过大");
    }
    bytes.push(v.value);
  }
  return JSON.parse(Buffer.concat(bytes).toString("utf8"));
};

const installations = z.array(z.object({ org: z.uuid(), installation: z.string().regex(/^[1-9]\d{0,15}$/) }));
const deployment = z.array(companyRepository.extend({ org: z.uuid() }));
const forOrg = (org: string) =>
  installations
    .parse(JSON.parse(process.env.REVIEW_GITHUB_INSTALLATIONS || "[]"))
    .filter((row) => row.org === org)
    .map((row) => row.installation);

// An organization may authorize one default repository on the server. An
// explicit project mapping (including a deliberate empty list) takes priority.
export function tenantRepository(org: string) {
  if (!process.env.REVIEW_GITHUB_TENANT) return null;
  const tenant = companyRepository.omit({project:true,accounts:true,accountIds:true})
    .extend({org:z.uuid(),repositoryId:z.int().positive()}).parse(JSON.parse(process.env.REVIEW_GITHUB_TENANT));
  if (tenant.org !== org || !forOrg(org).includes(tenant.installation)) return null;
  return { repo:tenant.repo, repositoryId:tenant.repositoryId, installation:tenant.installation, project:org, accounts:{} } satisfies CompanyRepository;
}

export function resolveBindings(org: string, configured: ReviewPolicy["githubBindings"]): CompanyRepository[] {
  if (configured === null) {
    const defaults = deployment
      .parse(JSON.parse(process.env.REVIEW_GITHUB_BINDINGS || "[]"))
      .filter((row) => row.org === org)
      .map((binding) => companyRepository.parse(Object.fromEntries(Object.entries(binding).filter(([key])=>key!=="org"))));
    const tenant = tenantRepository(org);
    return defaults.length || !tenant ? defaults : [tenant];
  }
  const allowed = forOrg(org);
  return configured.filter((binding) => binding.repositoryId && allowed.includes(binding.installation));
}

const publicLinks = z.array(companyRepository.pick({ repo: true }).extend({
  repositoryId: z.int().positive(), identityRepositoryId: z.int().positive(),
})).max(50);
// A site may pin a public repository to one existing tenant identity map.
// A server-only marker prevents a request or a saved policy from switching
// the credential path. No default lookup, alias, OCR or fuzzy branch uses it.
const publicIdentity = Symbol("public-link-identity");
type BoundRepo = CompanyRepository & { [publicIdentity]?: number };
export function submittedBindings(org: string, configured: ReviewPolicy["githubBindings"], requested?: string): BoundRepo[] {
  const bindings = resolveBindings(org, configured);
  if (!requested) return bindings;
  const exact = bindings.filter(row => row.repo.toLowerCase() === requested.toLowerCase());
  if (exact.length || configured !== null || !process.env.REVIEW_GITHUB_PUBLIC_LINKS) return exact;
  const links = publicLinks.parse(JSON.parse(process.env.REVIEW_GITHUB_PUBLIC_LINKS))
    .filter(row => row.repo.toLowerCase() === requested.toLowerCase());
  const link = links[0], tenant = tenantRepository(org);
  if (!link || links.length !== 1 || !tenant || tenant.repositoryId !== link.identityRepositoryId) return [];
  const identity = bindings.filter(b => b.project === org && b.repositoryId === tenant.repositoryId &&
    b.installation === tenant.installation && b.repo.toLowerCase() === tenant.repo.toLowerCase());
  if (identity.length !== 1 || !identity[0]?.accountIds) return [];
  return [{ ...identity[0], repo: link.repo, repositoryId: link.repositoryId, [publicIdentity]: tenant.repositoryId }];
}

export function tenantScope(binding: BoundRepo, org: string) {
  if (binding.project !== org) return false;
  const tenant = tenantRepository(org);
  return !!tenant && binding.installation === tenant.installation &&
    (binding[publicIdentity] === tenant.repositoryId ||
     (binding.repositoryId === tenant.repositoryId && binding.repo.toLowerCase() === tenant.repo.toLowerCase()));
}

export function githubStatus(org: string, configured: ReviewPolicy["githubBindings"]) {
  const slug = process.env.REVIEW_GITHUB_APP_SLUG ?? "";
  const installUrl = /^[a-z0-9-]{1,100}$/.test(slug)
    ? "https://github.com/apps/" + slug + "/installations/new"
    : null;
  try {
    const bindings = resolveBindings(org, configured);
    return {
      configured:
        !!process.env.REVIEW_GITHUB_APP_ID &&
        (!!process.env.REVIEW_GITHUB_APP_KEY_BASE64 ||
          (!!process.env.REVIEW_GITHUB_KEY_PATH && existsSync(process.env.REVIEW_GITHUB_KEY_PATH))),
      serverRepository: configured === null ? tenantRepository(org)?.repo : undefined,
      organizationId: org,
      installUrl,
      installations: [...new Set(forOrg(org))],
      projects: new Set(bindings.map((b) => b.project)).size,
      repos: new Set(bindings.map((b) => b.repo)).size,
      accounts: new Set(bindings.flatMap((b) => Object.keys(b.accounts))).size,
      bindings: bindings.map((b) => ({
        project: b.project,
        repo: b.repo,
        mappedMembers: Object.keys(b.accounts).length,
      })),
    };
  } catch {
    return {
      configured: false,
      organizationId: org,
      installUrl,
      installations: [],
      projects: 0,
      repos: 0,
      accounts: 0,
      bindings: [],
    };
  }
}

// The deployment assigns each App installation to a tenant. Browser input can
// narrow that authorization but can never supply another tenant's installation.
async function installationToken(installation: string, permissions: Record<string, "read">, scope: object) {
  const app = process.env.REVIEW_GITHUB_APP_ID,
    key = process.env.REVIEW_GITHUB_KEY_PATH;
  const privateKey = key ? await readFile(key) : process.env.REVIEW_GITHUB_APP_KEY_BASE64
    ? Buffer.from(process.env.REVIEW_GITHUB_APP_KEY_BASE64, "base64") : null;
  if (!app || !privateKey) return fail("尚未配置公司的只读 GitHub App。");
  const now = Math.floor(Date.now() / 1000);
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: now - 30, exp: now + 300, iss: app });
  const jwt = input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  const result = await githubRequest("/app/installations/" + installation + "/access_tokens", jwt, {
    ...scope,
    permissions,
  });
  if (
    typeof result.token !== "string" ||
    !result.token ||
    !result.permissions ||
    Object.values(result.permissions).some((v) => v !== "read") ||
    Object.keys(permissions).some((k) => result.permissions[k] !== "read")
  )
    return fail("GitHub App 缺少对应的只读权限。");
  return result.token as string;
}

const repository = z.object({
  id: z.int().positive(),
  full_name: z.string(),
  private: z.boolean(),
  archived: z.boolean(),
  disabled: z.boolean(),
});
export async function privateRepositories(org: string, installation: string, page: number) {
  if (!forOrg(org).includes(installation)) return fail("此安装未授权给当前组织。");
  const token = await installationToken(installation, { metadata: "read" }, {});
  const list = z
    .object({ total_count: z.int(), repositories: z.array(repository) })
    .parse(await githubRequest("/installation/repositories?per_page=50&page=" + page, token));
  return {
    more: page * 50 < list.total_count,
    items: list.repositories
      .filter((r) => r.private && !r.archived && !r.disabled)
      .map((r) => ({ repositoryId: r.id, repo: r.full_name })),
  };
}

export async function repositoryAccess(binding: BoundRepo, kind: string | undefined) {
  const identity = binding[publicIdentity];
  if (kind === "actions" && (identity || !binding.repositoryId))
    return fail("只读取已授权私库的测试记录。");
  if (identity) {
    const token = await installationToken(binding.installation, { metadata: "read" }, { repository_ids: [identity] });
    const repo = repository.parse(await githubRequest("/repos/" + binding.repo, token));
    if (repo.private || repo.disabled || repo.archived || repo.id !== binding.repositoryId ||
        repo.full_name.toLowerCase() !== binding.repo.toLowerCase())
      return fail("公开仓库已更名、停用或转为私有，需重新核对权限");
    return token;
  }
  const permissions: Record<string, "read"> =
    kind === "commit" || kind === "branch"
      ? { contents: "read", checks: "read" }
      : kind === "pull"
        ? { pull_requests: "read", contents: "read", checks: "read" }
        : kind === "actions" ? { actions: "read" }
        : kind === "issues"
          ? { issues: "read" }
          : { metadata: "read" };
  const token = await installationToken(
    binding.installation,
    permissions,
    binding.repositoryId
      ? { repository_ids: [binding.repositoryId] }
      : { repositories: [binding.repo.split("/")[1]] },
  );
  const repo = repository.parse(await githubRequest("/repos/" + binding.repo, token));
  if (
    !repo.private ||
    repo.disabled ||
    repo.archived ||
    repo.full_name.toLowerCase() !== binding.repo.toLowerCase() ||
    (binding.repositoryId && repo.id !== binding.repositoryId)
  )
    return fail("公司私库已变更或不再可用，请重新核对授权。");
  return token;
}

// Actions are optional and scoped to the deployment's pinned private repository.
// A public link, an arbitrary repo from a form or another tenant never opts in.
export function permitsJobLogs(org:string,b:CompanyRepository) {
  const tenant=tenantRepository(org);
  return !!tenant && !!b.repositoryId && b.repositoryId===tenant.repositoryId &&
    b.repo.toLowerCase()===tenant.repo.toLowerCase() && b.installation===tenant.installation;
}

export async function verifyCompanyRepository(org: string, row: CompanyRepository) {
  if (!row.repositoryId || !forOrg(org).includes(row.installation)) return fail("请选择本组织已安装的私库。");
  const token = await repositoryAccess(row, "metadata");
  const accountIds: Record<string, number> = {};
  const seen = new Set<number>();
  for (const [member, login] of Object.entries(row.accounts)) {
    const r = await githubRequest("/repos/" + row.repo + "/collaborators/" + login + "/permission", token);
    if (
      !Number.isSafeInteger(r.user?.id) ||
      r.user?.login?.toLowerCase() !== login.toLowerCase() ||
      !["read", "write", "admin", "maintain", "triage"].includes(r.permission) ||
      seen.has(r.user.id)
    ) {
      return fail("请检查成员的 GitHub 用户名、私库权限和重复绑定。");
    }
    accountIds[member] = r.user.id;
    seen.add(r.user.id);
  }
  return { ...row, accountIds };
}
