import { expect, it, vi } from "vitest";
import { branchHints, matchBranch, submittedGitMarkers } from "./submitted-references.js";
import { resolveBindings } from "./company-github.js";
import { materialPlan } from "./material-plan.js";

const org = "52a112b7-228c-4f0e-9830-b10a39ef8ae9";
it("resolves affirmative branch shorthand only within the selected repository", () => {
  const names=["course","feat/recommendation-intelligence","main","dependabot/course-fix"];
  for (const [text,branch] of [
    ["今天更新了课程分支","course"],["推荐分支已提交","feat/recommendation-intelligence"],
    ["新建了分支 course","course"],["已更新 recommendation 分支","feat/recommendation-intelligence"],
    ["已推送到主干分支","main"],["今天在推荐分支上提交了代码","feat/recommendation-intelligence"],
  ] as const) {
    const hints = branchHints(text);
    expect(hints,text).toHaveLength(1);
    expect(matchBranch(hints[0]!,names)).toBe(branch);
  }
  expect(()=>matchBranch("课程",["feat/course","test/course"])).toThrow("多项匹配");
  expect(()=>matchBranch("支付",names)).toThrow("找不到");
  for(const text of ["只提交腾讯文档","未更新课程分支","明天计划更新推荐分支","更新了一个分支","分支：无","这次没有提交分支"])
    expect(submittedGitMarkers(text),text).toEqual([]);
  expect(materialPlan({organizationId:org,version:1,evidence:[],work:{content:"更新了课程分支",result:"https://docs.qq.com/doc/ABC"}}).referenceCount).toBe(2);
  expect(materialPlan({organizationId:org,version:1,evidence:[],expense:"更新了课程分支"}).referenceCount).toBe(0);
});
it("restricts server bindings to the configured organization and respects explicit opt-out",()=>{
  try{
    const repo="test/private",installation="123";
    vi.stubEnv("REVIEW_GITHUB_TENANT",JSON.stringify({org,repo,installation,repositoryId:234}));
    vi.stubEnv("REVIEW_GITHUB_INSTALLATIONS",JSON.stringify([{org,installation}]));
    vi.stubEnv("REVIEW_GITHUB_BINDINGS","[]");
    expect(resolveBindings(org,null)[0]).toMatchObject({repo,installation,repositoryId:234});
    expect(resolveBindings(org,[])).toEqual([]);
    expect(resolveBindings("other",null)).toEqual([]);
  }finally{vi.unstubAllEnvs();}
});
