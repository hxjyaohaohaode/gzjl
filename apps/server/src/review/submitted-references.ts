import { MaterialUnavailable } from "./material-unavailable.js";

// Only direct evidence references are actionable. Do not follow links found
// in fetched pages, OCR output, a commit message, or a file's extracted text.
export function submittedUrls(text: string) {
  return [
    ...new Set(
      (text.match(/https?:\/\/[^\s，。；、）)】》<>"'\x60]+/gi) ?? []).map((link) =>
        link.replace(/[.,;!?！？”]+$/, ""),
      ),
    ),
  ];
}

export function branchName(raw: string) {
  let name: string;
  try {
    name = decodeURIComponent(raw).replace(/^refs\/heads\//, "");
  } catch {
    throw new MaterialUnavailable("分支名编码不完整。");
  }
  if (
    !name ||
    name.length > 240 ||
    name.startsWith("-") ||
    name === "@" ||
    name.includes("..") ||
    name.includes("@{") ||
    /[\s~^:?*[\]\\\p{Cc}#%]/u.test(name) ||
    name.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))
  ) {
    throw new MaterialUnavailable("请提交完整分支链接，或明确填写分支名。");
  }
  return name;
}

// Staff frequently write “分支：无” in a form that also accepts a URL.
// Only an affirmative, standalone identifier opts this record into a Git read.
function optOut(value: string) {
  if (/^(?:none|null|undefined|n\/a|na|no|nil|not[-_]applicable|[-—/]+)[。.!！]?$/i.test(value)) return true;
  // Treat negative declarations and form placeholders as non-references.
  // A real branch with an ambiguous name can still be submitted as a URL.
  return (
    /^(?:(?:这次|本次|本单|今日|今天|本人|当前|目前|暂时|本工作|本项目))*?(?:无(?:需|分支|代码|提交|变更|相关|对应|新建|仓库|可用|[。！,，]|$)|没(?:有|做|写|改|提|建|推|用|开)|暂无|暂不|不(?:适用|需要|涉及|存在|用|提供|提交|含|走|相关)|未(?:提供|提交|涉及|推送|上传|创建|新建|使用|改动|关联|填写|变更)|尚未|请(?:输入|填写|提供|选择)|待(?:定|填写|提交|补充)|仅(?:文档|腾讯文档))/.test(
      value,
    ) || /[，。；！？、]/u.test(value)
  );
}

function markerOf(line: string) {
  if (line.includes("://")) return null;
  const commit = /^(?:git\s+)?(?:commit|提交哈希)(?:[：:]\s*|\s+)([a-f\d]{7,40})$/i.exec(line);
  if (commit) return { kind: "commit", value: commit[1]! } as const;
  const branch = /^(?:(?:git(?:hub)?\s*)?(?:branch|分支)(?:[：:]\s*|\s+)|refs\/heads\/)([^\s]+)$/i.exec(line);
  if (!branch || optOut(branch[1]!)) return null;
  return { kind: "branch", value: branch[1]! } as const;
}

export function gitMarker(text: string) {
  const marker = markerOf(text.trim());
  if (!marker) return null;
  return marker.kind === "commit"
    ? "/commit/" + marker.value
    : "/tree/" + branchName(marker.value).split("/").map(encodeURIComponent).join("/");
}

// Parse form text only. A short SHA following “推送” is not a branch. Keep
// unmarked numbers (dates, ticket IDs), future plans, URLs and prose out.
const shortSha = /^[a-f0-9]{7,40}$/i;
export function submittedCommits(text: string) {
  const found = new Set<string>();
  const source = text.replace(/https?:\/\/[^\s，。；、）)】》<>"'\x60]+/gi, " ");
  const labelled = /(?:推送|提交|commit|pushed|哈希|SHA)[：:\s]+[a-f0-9]{7,40}\b/i.test(source);
  for (const segment of source.split(/[\n\r。；;!！?？]/u)) {
    for (const m of segment.matchAll(/(提交哈希|提交记录|提交版本|提交|推送|推了|\b(?:commit(?:s|ted)?|pushed|sha)\b|^送)(?:了)?[：:\s=]+((?:[a-f0-9]{7,40}\b[、,，\s]*)+)/gi)) {
      const prefix = segment.slice(0, m.index).split(/[，,]/u).at(-1) ?? "";
      if (/未|没|不|计划|明天|待|拟|请|将要|预计|准备|打算|稍后|上次|如果|可能要|\b(?:no|not|without|will)\b/i.test(prefix)) continue;
      if (m[1] === "送" && (!labelled || !m[2]!.includes("、"))) continue;
      if (/^(?:分支|branch|[-_/]|\.[\w-])/i.test(segment.slice(m.index + m[0].length))) continue;
      for (const raw of m[2]!.split(/[、,，\s]+/u)) {
        if (shortSha.test(raw) && (/[a-f]/i.test(raw) || /commit|sha|哈希/i.test(m[1]!)))
          found.add(raw.toLowerCase());
      }
    }
  }
  return [...found];
}

// An affirmative statement may name the branch without a URL. Never infer
// activity from plans, a generic project name, a denial or a third-party page.
export function branchHints(text: string) {
  const hints = new Set<string>();
  for (const line of text.split(/[\r\n。；，,;!！?？]/u)) {
    if (/https?:\/\/github\.com|未|没|不(?:会|曾|用|涉及|需要|是|要)|计划|明天|准备|打算|待提交|将要|稍后|上次|预计|如果|可能要|请(?:把|将|更新|提交)|拟于/i.test(line)) continue;
    const part = line.trim()
      .replace(/^(?:今天|今日|本次|刚刚|目前|我|本人|已经|已|又|刚才|这次)*(?:在|向|把|将)(?=.+分支)/u,"")
      .replace(/[“”「」‘’'"\x60《》【】]/gu,"");
    const verb = "(?:新建|创建|更新|推送|推到|提交到|提交|合并|修改|推了|推至|维护|同步|补充|修复|完成|切到|开了|push(?:ed)?|updat(?:e|ed)|creat(?:e|ed))";
    const name = "([\\p{L}\\p{N}_.\\/-]{2,120}?)";
    const candidate = [
      /(?:^|我|已|已经|刚刚|今日|完成后|并|\s)(?:推送|推至|git push|pushed)(?:了|至|到)?\s*(?:origin[ /])?((?!email\b|mail\b|sms\b|http\b|app\b|ai\b|pdf\b|word\b|ppt\b|github\b|通知)[a-z][\w.-]+(?:\/[\w.-]+)*)(?=$|\s*分支|\s*代码)/i,
      new RegExp(verb+"(?:了|至|到)?\\s*(?:那个|这个|名为)?\\s*"+name+"(?:的|那个|这个)?\\s*(?:分支|branch)(?:上|$|\\s|并|和|的|后)", "iu"),
      new RegExp(verb+"(?:了|至|到)?\\s*(?:分支|branch)\\s*[：:=]?\\s*(?:名为|叫做|叫)?\\s*"+name+"(?=\\s|$|并|完成|用于|的代码)","iu"),
      new RegExp("(?:^|在|把|将|向|\\s)"+name+"(?:的|那个|这个)?\\s*(?:分支|branch)(?:上|已经|已|又|刚|刚刚|\\s)*"+verb,"iu"),
      new RegExp("(?:^|\\s)(?:分支|branch)\\s*[：:]?\\s*"+name+"(?:已经|已|刚刚|刚|\\s)+"+verb,"iu"),
    ].map(r=>r.exec(part)?.[1]).find(Boolean);
    if (!candidate || optOut(candidate) || /^(?:一个|新的|新建|当前|对应|这个|那个|相关|原来|代码|本地|远程|我的|自己|一些|功能|开发|版本|所有|两个|多个|全部|其他|新的那个|本次|分支|工作)$/.test(candidate)) continue;
    if (shortSha.test(candidate) && !/分支|branch|origin[ /]/i.test(part)) continue;
    try { hints.add(branchName(candidate)); } catch { /* incomplete name */ }
  }
  return [...hints];
}
export function submittedGitMarkers(text: string) {
  const markers = text.split(/\r?\n/).map(v=>v.trim()).filter(line=>markerOf(line)!==null);
  const explicit = new Set(markers.map(v=>markerOf(v)?.value));
  for(const hint of branchHints(text)) if(!explicit.has(hint)) markers.push("分支："+hint);
  return [...new Set(markers)];
}

const aliasWords: Record<string,string> = {
  课程:"course",课程管理:"course",课程模块:"course",推荐:"recommendation",
  智能推荐:"recommendation",推荐系统:"recommendation",推荐算法:"recommendation",推荐智能:"recommendation",
  主线:"main",主干:"main",前端:"frontend",后端:"backend",登录:"login",支付:"payment",
};
export function matchBranch(hint: string, names: string[]) {
  const requested=branchName(hint);
  if (names.includes(requested)) return requested;
  const normalized=(s:string)=>s.normalize("NFKC").toLowerCase().replace(/[._ /-]+/g,"");
  const key=normalized(aliasWords[requested]??requested);
  if(key.length<2) throw new MaterialUnavailable("分支简称太短，请补充分支名。");
  const possible=[...new Set(names)].filter(n=>!/^dependabot\/|^renovate\//i.test(n) &&
    (normalized(n)===key || n.split("/").some(part=>normalized(part)===key ||
      (key.length>=4 && normalized(part).includes(key)))));
  if(possible.length===1)return branchName(possible[0]!);
  if(possible.length>1)throw new MaterialUnavailable("分支简称有多项匹配，请核对："+possible.slice(0,4).join("、"));
  throw new MaterialUnavailable("找不到对应分支，请核对名称、提交链接或提交哈希。");
}
