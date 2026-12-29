import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewCapacity } from "./recovery.js";
import { materialPlan } from "./material-plan.js";
import { github, readMaterial, readWebPayload, type Item } from "./evidence.js";
import { gitMarker, submittedGitMarkers, submittedUrls } from "./submitted-references.js";
import { privateRepositories, verifyCompanyRepository } from "./company-github.js";
import type { Database } from "@workbench/db";
import type { ServerConfig } from "../config.js";
import { anonymousReference, contentGaps, linkedClaim, pinnedCommit, branchSnapshot } from "./corroboration.js";
import { describe, expect, it, vi } from "vitest";
import { githubReference, MaterialUnavailable, publicV4, type Reading } from "./evidence.js";
import { packets } from "./engine.js";
import { verifyAnchors, InvalidAssessment } from "./assessment.js";

describe("authorised review material", () => {
  it.each([
    "127.0.0.1",
    "169.254.0.1",
    "10.2.0.1",
    "192.168.0.1",
    "172.16.20.1",
    "100.100.0.1",
    "192.0.2.1",
    "224.0.0.1",
  ])("does not request private or reserved address %s", (ip) => {
    expect(publicV4(ip)).toBe(false);
  });
  it("reads only a specific GitHub object, never navigates to another host or accepts user credentials", () => {
    expect(githubReference(new URL("https://github.com/team/tasks/pull/14"))).toMatchObject({
      repo: "team/tasks",
      kind: "pull",
      ref: "14",
    });
    expect(githubReference(new URL("https://github.com/team/tasks/commit/cafebabe"))).toMatchObject({
      kind: "commit",
      ref: "cafebabe",
    });
    expect(githubReference(new URL("https://github.com/team/tasks/"))).toEqual({repo:"team/tasks",kind:"repository",ref:""});
    for (const url of [
      "https://example.org/team/tasks/pull/14",
      "https://github.com/team/tasks?access_token=secret",
      "http://github.com/team/tasks/issues/1",
      "https://github.com/team/tasks/commit/a",
      "https://github.com/team/tasks/issues/32?token=private",
      "https://guest@github.com/team/tasks/pull/2",
    ]) {
      expect(() => githubReference(new URL(url))).toThrow(MaterialUnavailable);
    }
  });
  it("rejects misleading, redacted, partial, repeated and misplaced citations", () => {
    const make = (id: string): Reading => ({
      id,
      source: "github.com",
      version: 1,
      weak: false,
      fingerprint: "fixture",
      parts: [
        { at: "原文", text: "自述已上线" },
        { at: "github.com #1", text: "已通过回归测试 [已隐去]" },
      ],
    });
    const files = [make("345e4fed-c74b-46c7-9c4c-a9105ec2e868"), make("35bf392a-057b-458a-8095-e4447786f780")];
    const checks = files.map((f) => ({
      id: f.id,
      quote: "已通过回归测试",
      at: "github.com #1",
      status: "supports" as const,
    }));
    const read = (values: (typeof checks)[number][]) => verifyAnchors(values, files);
    expect(() => read(checks)).not.toThrow();
    for (const first of [
      { at: "原文", quote: "自述已上线" },
      { quote: "[已隐去]" },
      { quote: "已上线" },
      { at: "p2" },
    ]) {
      expect(() => read([{ ...checks[0]!, ...first }, checks[1]!])).toThrow(InvalidAssessment);
    }
    expect(() => read([checks[0]!])).toThrow(InvalidAssessment);
    expect(() => read([checks[0]!, checks[0]!])).toThrow(InvalidAssessment);
  });
});

it("resolves an installation-scoped read-only object, file evidence and activity without exposing patches", async () => {
  const folder = await mkdtemp(join(tmpdir(), "review-app-"));
  const keyPath = join(folder, "fixture.pem");
  try {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const org = crypto.randomUUID(),
      project = crypto.randomUUID(),
      member = crypto.randomUUID(),
      sha = "cafebabe".repeat(5);
    vi.stubEnv(
      "REVIEW_GITHUB_BINDINGS",
      JSON.stringify([
        { org, project, repo: "team/tasks", installation: "9876", accounts: { [member]: "alice" } },
      ]),
    );
    vi.stubEnv("REVIEW_GITHUB_APP_ID", "1234");
    vi.stubEnv("REVIEW_GITHUB_KEY_PATH", keyPath);
    const when = "2026-12-20T01:00:00Z";
    let moved = false;
    let branchLookups = 0;
    const api = vi.fn(async (url: string, init: RequestInit) => {
      expect(url.startsWith("https://api.github.com/")).toBe(true);
      expect(init.redirect).toBe("error");
      if (url.endsWith("/access_tokens")) {
        expect(JSON.parse(String(init.body))).toEqual({
          repositories: ["tasks"],
          permissions: { contents: "read", checks: "read" },
        });
        return Response.json({ token: "test-only", permissions: { contents: "read", checks: "read" } });
      }
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-only");
      if (url.endsWith("/repos/team/tasks"))
        return Response.json({ id: 1, full_name: "team/tasks", private: true, archived: false, disabled: false });
      if (url.endsWith("/git/ref/heads/feature/forms")) {
        branchLookups++;
        return Response.json({
          ref: "refs/heads/feature/forms",
          object: { type: "commit", sha: moved && branchLookups % 2 === 0 ? "e".repeat(40) : sha },
        });
      }
      if (url.includes("/check-runs"))
        return Response.json({ total_count: 1, check_runs: [{ conclusion: "success" }] });
      if (url.includes("commits?"))
        return Response.json([{ author: { login: "alice" }, commit: { author: { date: when } } }]);
      return Response.json({
        sha,
        author: { login: "alice" },
        commit: { message: "修复订单空值提示", author: { date: when } },
        files: [{ filename: "order.ts", status: "modified", patch: "PRIVATE_PATCH", additions: 4, deletions: 2 }],
      });
    });
    vi.stubGlobal("fetch", api);
    const url = new URL("https://github.com/team/tasks/commit/cafebabe");
    await expect(github(url, org, [], member)).rejects.toThrow();
    expect(api).not.toHaveBeenCalled();
    const proof = await github(url, org, [project], member, {
      startAt: new Date("2026-12-20T00:00Z"),
      endAt: new Date("2026-12-20T02:00Z"),
    });
    expect(proof.weak).toBe(false);
    expect(JSON.parse(proof.text)).toMatchObject({
      activity: { inWindow: 1 },
      changes: [{ file: "order.ts", added: 4 }],
      checks: ["success"],
    });
    expect(proof.text).not.toContain("PRIVATE_PATCH");
    const outOfWindow = await github(url, org, [project], member, {
      startAt: new Date("2026-12-20T01:30Z"),
      endAt: new Date("2026-12-20T02:00Z"),
    });
    expect(JSON.parse(outOfWindow.text).activity.inWindow).toBe(0);
    expect(outOfWindow.weak).toBe(true);
    expect((await github(url, org, [project], "other")).weak).toBe(true);
    const branch = new URL("https://github.com/team/tasks/tree/feature/forms");
    const branchProof = await github(branch, org, [project], member, {
      startAt: new Date("2026-12-20T00:00Z"),
      endAt: new Date("2026-12-20T02:00Z"),
    });
    expect(JSON.parse(branchProof.text)).toMatchObject({
      kind: "branch",
      branch: "feature/forms",
      head: sha,
      activity: { inWindow: 1 },
    });
    expect(branchProof.location).toContain("时段内本人提交 1 次");
    expect(branchProof.location).toContain("检查通过 1/1");
    expect(branchLookups).toBe(2);
    expect(branchProof.branchGuard?.head).toBe(sha);
    const work = { content: "复测表单", result: "分支：feature/forms", blockers: "", nextStep: "" };
    expect(branchSnapshot(work, sha)).toContain(sha);
    expect(branchSnapshot(work)).toBeNull();
    expect(branchSnapshot({ ...work, result: "分支：无" }, sha)).toBeNull();
    expect(branchSnapshot({ ...work, result: "https://docs.qq.com/doc/Did" }, sha)).toBeNull();
    expect(branchSnapshot({ ...work, result: branch.href }, sha)).toContain(sha);
    expect(branchSnapshot({ ...work, result: branch.href + " https://docs.qq.com/doc/Did" }, sha)).toBeNull();
    expect(api.mock.calls.map((v) => v[0])).toContain("https://api.github.com/repos/team/tasks/commits/" + sha);
    moved = true;
    await expect(branchProof.branchGuard!.confirm()).resolves.toBeUndefined();
    await expect(branchProof.branchGuard!.confirm()).rejects.toThrow("分支已有新提交");
    await expect(github(branch, org, [project], member)).rejects.toThrow("分支已有新提交");
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(folder, { recursive: true, force: true });
  }
});
it("flags empty templates and rejects unrelated citations even with a positive model classification", () => {
  expect(contentGaps("测试测试测试", "已完成", 3600)).not.toHaveLength(0);
  expect(contentGaps("订单搜索表单联调", "空输入提示已经显示", 3600)).toHaveLength(0);
  expect(linkedClaim("订单搜索表单联调", "空输入提示已经显示", ["订单搜索表单联调已完成"])).toBe(false);
  expect(linkedClaim("订单搜索表单联调", "空输入提示已经显示", ["订单搜索表单新增空输入提示已验证"])).toBe(true);
});

it("suppresses thin cohorts and weights members equally, not by submission volume", () => {
  const sample = [1000, 1100, 1200, 1300].map((typical) => ({ typical, samples: 3 }));
  expect(anonymousReference([...sample, { typical: 4000, samples: 2 }])).toBeNull();
  expect(anonymousReference([...sample, { typical: 4000, samples: 400 }])).toEqual({
    people: 5,
    samples: 412,
    medianSeconds: 1200,
  });
});

it("recognizes only a single complete immutable commit in an inline claim", () => {
  const content = "复查订单回归";
  const check = (result: string) => pinnedCommit({ content, result, blockers: "", nextStep: "" });
  const link = "https://github.com/team/tasks/commit/" + "af".repeat(20);
  expect(check("参考 " + link + "。")).toBe(link);
  for (const url of [
    link.slice(0, -1),
    link + "?token=a",
    link + " https://example.org",
    link.replace("github.com", "github.com.invalid"),
  ]) {
    expect(check(url)).toBeNull();
  }
});

it("only explicit links or branch markers qualify as repository evidence", () => {
  for (const text of [
    "20261228",
    "12345678",
    "deadbeef",
    "上次的分支没有合并",
    "用腾讯文档跟进进度",
    "普通的提交说明",
    "分支：无",
    "分支：未提交",
    "branch: none",
    "branch n/a",
    "分支：无分支",
    "分支：本次没有提交分支",
    "分支：未提交代码，本次仅腾讯文档",
    "分支：不涉及GitHub",
    "分支：暂时没有",
    "分支：请填写分支名",
    "分支：仅腾讯文档",
    "branch: not-applicable",
    "提交哈希：无",
    "issue-1234",
    "表格.xlsx",
  ]) {
    expect(gitMarker(text)).toBeNull();
    expect(submittedGitMarkers(text)).toEqual([]);
  }
  expect(gitMarker("分支：feature/无障碍支持")).toBe("/tree/feature/" + encodeURIComponent("无障碍支持"));
  expect(gitMarker("分支：feature/bugfix")).toEqual("/tree/feature/bugfix");
  expect(gitMarker("refs/heads/task/123")).toEqual("/tree/task/123");
  expect(gitMarker("commit 0123abcd")).toEqual("/commit/0123abcd");
  expect(submittedGitMarkers("已完成\n分支：feature/bugfix\n明天交付")).toEqual(["分支：feature/bugfix"]);
  expect(submittedUrls("文档 https://docs.qq.com/doc/Dexample。")).toEqual(["https://docs.qq.com/doc/Dexample"]);
  expect(githubReference(new URL("https://github.com/business/billing/tree/feat%2Flogin"))).toMatchObject({
    ref: "feat/login",
    kind: "branch",
  });
  for (const invalid of ["a..b", "a%2Fb%3Ftoken", "a//b", "a.lock", "a%5Cb", "-.dev"]) {
    expect(() => githubReference(new URL("https://github.com/team/tasks/tree/" + invalid))).toThrow();
  }
});
it("opens only the submitted Tencent document or selected sheet, never GitHub or links within their contents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-docs-"));
  const org = crypto.randomUUID(),
    project = crypto.randomUUID(),
    member = crypto.randomUUID();
  const get = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(new URL(url).hostname).toBe("docs.qq.com");
    expect(url).not.toContain("private-share");
    expect(new Headers(init.headers).get("Access-Token")).toBe("docs-fixture");
    if (url.includes("/converter?")) return Response.json({ ret: 0, data: { fileID: "123$A123" } });
    if (url.includes("/doc/v3/"))
      return Response.json({
        version: 14,
        document: {
          type: "Document",
          children: [
            {
              type: "Paragraph",
              children: [
                { type: "Text", text: "业务回归说明 https://github.com/example/ignored/commit/cafebabe" },
              ],
            },
          ],
        },
      });
    if (url.endsWith("/sheets-info"))
      return Response.json({
        ret: 0,
        data: {
          getSheet: [
            { sheetID: "sheet1", title: "无关", rowCount: 10, columnCount: 1 },
            { sheetID: "sheet2", title: "费用核对", rowCount: 3, columnCount: 2 },
          ],
        },
      });
    if (url.endsWith("/sheet2/A1:B3"))
      return Response.json({
        ret: 0,
        data: {
          gridData: { rows: [{ values: [{ cellValue: { text: "已核金额" } }, { cellValue: { number: 0 } }] }] },
        },
      });
    throw Error("Unrequested network access");
  });
  const read = (url: string | null, text: string | null = null, tenant = org) =>
    readMaterial(
      {} as Database,
      {} as ServerConfig,
      {
        id: crypto.randomUUID(),
        organizationId: tenant,
        kind: url ? "url" : "text",
        externalUrl: url,
        textContent: text,
        visibility: "management_only",
        version: 1,
        status: "available",
        objectKey: null,
        sizeBytes: null,
        sha256: null,
      },
      [project],
      member,
      true,
      undefined,
      ["docs.qq.com"],
    );
  try {
    const path = join(dir, "docs.json");
    await writeFile(
      path,
      JSON.stringify([{ org, clientId: "client", openId: "open", accessToken: "docs-fixture" }]),
    );
    vi.stubEnv("REVIEW_TENCENT_DOCS_FILE", path);
    vi.stubEnv("REVIEW_GITHUB_BINDINGS", "this would fail if parsed");
    vi.stubGlobal("fetch", get);
    const ordinary = await read(null, "20261228");
    expect(ordinary.source).toBe("本人提供的文字");
    expect(get).not.toHaveBeenCalled();
    await expect(read("https://docs.qq.com/doc/Dexample", null, crypto.randomUUID())).rejects.toThrow(
      "该组织尚未配置",
    );
    expect(get).not.toHaveBeenCalled();
    const doc = await read("https://docs.qq.com/doc/Dexample?scode=private-share");
    expect(doc.parts[0]).toMatchObject({ at: "版本 14 · 第 1 段" });
    expect(get).toHaveBeenCalledTimes(2);
    const table = await read("https://docs.qq.com/sheet/Dexample?tab=sheet2");
    expect(table.parts[0]).toEqual({ at: "费用核对 · 第 1 行", text: "A1=已核金额 | B1=0" });
    expect(get).toHaveBeenCalledTimes(5);
    await expect(read("https://docs.qq.com/sheet/Dexample")).rejects.toThrow("子表");
    expect(get).toHaveBeenCalledTimes(7);
    get.mockImplementationOnce(async () => new Response("<html>请登录</html>"));
    await expect(read("https://docs.qq.com/doc/Dexample")).rejects.toThrow(MaterialUnavailable);
    expect(get.mock.calls.every(([url]) => url.startsWith("https://docs.qq.com/openapi/"))).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});

it("lists only permitted private company repositories, pins numeric identities and rejects installation or project substitution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-install-"));
  const org = crypto.randomUUID(),
    project = crypto.randomUUID(),
    member = crypto.randomUUID(),
    installation = "555";
  try {
    const path = join(dir, "app.pem");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await writeFile(path, privateKey.export({ type: "pkcs8", format: "pem" }));
    vi.stubEnv("REVIEW_GITHUB_APP_ID", "88");
    vi.stubEnv("REVIEW_GITHUB_KEY_PATH", path);
    vi.stubEnv("REVIEW_GITHUB_INSTALLATIONS", JSON.stringify([{ org, installation }]));
    const repository = { id: 45, private: true, archived: false, disabled: false, full_name: "corp/dispatch" };
    const sha = "a".repeat(40);
    const when = "2026-12-27T15:00:00Z";
    const actor = { login:"alice", id:91, type:"User" };
    const activity = { id:76, ref:"refs/heads/fix/import", timestamp:when, actor, after:sha, activity_type:"push" };
    const api = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/access_tokens")) {
        const params = JSON.parse(String(init.body));
        if (params.permissions.contents) {
          expect(params).toEqual({repository_ids:[45],permissions:{contents:"read",checks:"read"}});
          return Response.json({token:"repo-only",permissions:params.permissions});
        }
        expect(params.permissions).toMatchObject({ metadata: "read" });
        if (params.repository_ids) expect(params.repository_ids).toEqual([45]);
        return Response.json({ token: "app-only", permissions: { metadata: "read" } });
      }
      if (url.includes("/installation/repositories"))
        return Response.json({
          total_count: 3,
          repositories: [
            repository,
            { ...repository, id: 46, private: false },
            { ...repository, id: 47, archived: true },
          ],
        });
      if (url.endsWith("/repos/corp/dispatch")) return Response.json(repository);
      if (url.includes("/activity?")) {
        const query=new URL(url).searchParams;
        expect(query.get("ref")).toBe(activity.ref);
        expect(query.get("actor")).toBe(actor.login);
        return Response.json([activity]);
      }
      if (url.endsWith("/commits/"+sha)) return Response.json({sha,author:actor,commit:{message:"读取导入列",author:{date:when}},
        files:[{filename:"import.ts",status:"modified",patch:"+readColumn()",additions:1,deletions:0}]});
      if (url.includes("/check-runs?")) return Response.json({total_count:0,check_runs:[]});
      if (url.includes("/commits?")) return Response.json([{author:actor,commit:{author:{date:when}}}]);
      if (url.endsWith("/collaborators/alice/permission"))
        return Response.json({ permission: "read", user: { login: "alice", id: 91 } });
      throw new Error("unexpected call");
    });
    vi.stubGlobal("fetch", api);
    await expect(privateRepositories(crypto.randomUUID(), installation, 1)).rejects.toThrow(MaterialUnavailable);
    await expect(privateRepositories(org, "111", 1)).rejects.toThrow(MaterialUnavailable);
    expect(api).not.toHaveBeenCalled();
    expect((await privateRepositories(org, installation, 1)).items).toEqual([
      { repositoryId: 45, repo: "corp/dispatch" },
    ]);
    const row = await verifyCompanyRepository(org, {
      repo: "corp/dispatch",
      repositoryId: 45,
      installation,
      project,
      accounts: { [member]: "alice" },
    });
    expect(row.accountIds).toEqual({ [member]: 91 });
    const link = new URL("https://github.com/corp/dispatch/tree/fix/import");
    api.mockClear();
    await expect(github(link, org, [crypto.randomUUID()], member, undefined, [row])).rejects.toThrow(
      MaterialUnavailable,
    );
    await expect(github(link, crypto.randomUUID(), [project], member, undefined, [row])).rejects.toThrow(
      MaterialUnavailable,
    );
    expect(api).not.toHaveBeenCalled();
    const work={startAt:new Date("2026-12-27T14:00:00Z"),endAt:new Date("2026-12-27T16:00:00Z")};
    const past=await github(link,org,[project],member,work,[row],true);
    expect(past.branchGuard?.head).toBe(sha);
    expect(JSON.parse(past.text).branchActivity.events).toEqual([{at:"2026-12-27T15:00:00.000Z",operation:"push",version:sha.slice(0,12)}]);
    expect(past.weak).toBe(true);
    expect(api.mock.calls.some(([url]) => url.includes("/git/ref/") || url.includes("/branches?"))).toBe(false);
    await expect(past.branchGuard?.confirm()).resolves.toBeUndefined();
    activity.after="b".repeat(40);
    await expect(past.branchGuard?.confirm()).rejects.toThrow("活动发生变化");
    repository.private = false;
    await expect(verifyCompanyRepository(org, row)).rejects.toThrow("不再可用");
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});

it("plans only submitted material, deduplicates exact links and isolates failed references", () => {
  const organizationId = crypto.randomUUID();
  const github = "https://github.com/company/another/tree/feature/login";
  const doc = "https://docs.qq.com/doc/Ddemo";
  const sheet = "https://docs.qq.com/sheet/Ddemo";
  const work = { content: "记录接口验收\n分支：无", result: doc, nextStep: github, blockers: github };
  const text: Item = {
    organizationId,
    id: crypto.randomUUID(),
    kind: "text",
    status: "available",
    version: 1,
    visibility: "management_only",
    textContent: "核对清单 " + doc + "。\n" + sheet,
    externalUrl: null,
    objectKey: null,
    sizeBytes: null,
    sha256: null,
  };
  const materials = materialPlan({
    organizationId,
    version: 1,
    work,
    evidence: [
      text,
      { ...text, visibility: "private", textContent: github },
      { ...text, id: crypto.randomUUID(), kind: "file", textContent: null },
    ],
  });
  expect(materials.sources.map((r) => r.externalUrl)).toEqual([doc, sheet, null, null]);
  expect(materials.sources.map((r) => r.kind)).toEqual(["url", "url", "file", "text"]);
  expect(JSON.stringify(materials)).not.toContain("github");
  expect(materials.sources.at(-1)?.textContent).toContain("核对清单");
  expect(materials.referenceCount).toBe(2);
  const explicit = materialPlan({
    organizationId,
    version: 1,
    work: { ...work, result: "分支：feature/orders\n" + doc },
    evidence: [],
  });
  expect(explicit.sources.map((r) => r.externalUrl ?? r.textContent)).toEqual([doc, "分支：feature/orders"]);
  const quiet = materialPlan({
    organizationId,
    version: 1,
    work: { ...work, result: "已审阅材料" },
    evidence: [],
  });
  expect(quiet.sources).toEqual([]);
});

it("rejects login shells, fake PDF and incomplete HTML instead of reporting them as evidence", async () => {
  for (const page of [
    '<input type="password">',
    "<div>请先登录，点击这里可以快速登录。</div>",
    "<script>const secret = 'ok'</script><div id='root'></div>",
  ]) {
    await expect(readWebPayload(Buffer.from(page), "text/html")).rejects.toThrow(MaterialUnavailable);
  }
  await expect(readWebPayload(Buffer.from("not a PDF"), "application/pdf")).rejects.toThrow(MaterialUnavailable);
  await expect(
    readWebPayload(Buffer.from("<html>unauthorized</html>"), "application/octet-stream"),
  ).rejects.toThrow(MaterialUnavailable);
  const doc = await readWebPayload(
    Buffer.from("<script>bad</script>本次回归已验收登录提示与错误状态，详情见原始记录。"),
    "text/html",
  );
  expect(doc[0]?.text).not.toContain("bad");
  expect(doc[0]?.text).toContain("登录提示");
});

it("splits long Chinese documents without clipping a byte or accepting unchecked pages", () => {
  const content = '订单🚀"\\\n'.repeat(330);
  const first: Reading = {
    id: crypto.randomUUID(),
    version: 1,
    source: "原件",
    weak: false,
    fingerprint: "a",
    parts: [
      { at: "p1", text: content },
      { at: "p2", text: "核对记录" },
    ],
  };
  const second = { ...first, id: crypto.randomUUID(), parts: [{ at: "p3", text: "小结" }] };
  const groups = packets([first, second], 512);
  expect(groups.length).toBeGreaterThan(3);
  expect(groups.every((g) => Buffer.byteLength(JSON.stringify(g)) <= 512)).toBe(true);
  expect(groups.every((g) => new Set(g.map((v) => v.id)).size === g.length)).toBe(true);
  expect(
    groups
      .flat()
      .flatMap((v) => v.parts.map((row) => row.text))
      .join(""),
  ).toBe(content + "核对记录小结");
  expect(() => packets([first], 8)).toThrow(ReviewCapacity);
});
