import type { ReviewPolicy } from "@workbench/shared";
import { duration } from "./review-utils.js";

import { sections } from "./review-rule-fields.js";
export function TimingSettings({ policy, change }: { policy: ReviewPolicy; change: (p: ReviewPolicy) => void }) {
  return <div className="rv-timing">
    {sections.map(([title, fields]) => <details key={title}>
      <summary>{title}</summary>
      <div className="rv-grid">
        {title === "系统中断与重试" && <label className="rv-wide">
          自动重试间隔（秒）
          <input value={policy.retrySeconds} onChange={e => change({ ...policy, retrySeconds: e.target.value.replace(/[，、]/g, ",").replace(/\s/g, "") })} />
          <small>用逗号分隔，10 秒至 7 天，按从短到长填写，最多 16 档。之后重复最后一档。另有最低等待时取较长者。</small>
        </label>}
        {fields.map(([key, label, min, max, hint]) => <label key={key}>{label}
          <input type="number" min={min} max={max} step="1" value={Number.isNaN(policy[key]) ? "" : policy[key]}
            onChange={e => change({ ...policy, [key]: e.target.valueAsNumber })}/>
          <small>{hint}</small>
        </label>)}
      </div>
    </details>)}
  </div>;
}

export function ReviewFlow({ policy: p }: { policy: ReviewPolicy }) {
  const live = p.mode === "active" && p.rollout > 0;
  const pause = p.pauseOnAppeal ? "暂停剩余时间" : "继续计时";
  const intervals = p.retrySeconds.split(",").map(Number);
  const node = (label: string, steps: string[]) => <li><b>{label}</b><div>
    {steps.map((step,i) => <span key={i}>{step}</span>)}</div></li>;
  return <details className="review-flow">
    <summary>查看当前生效的审核流程</summary>
    <ol>
      {node("新交或补交", ["原单开始本轮", p.mode === "off" ? "人工审批，AI 已停用" : "人工优先 " + p.delayMinutes + " 分钟", "人工已处理则结束"])}
      {p.mode !== "off" && <>
        {node("到期未处理", ["按到期时间逐单领取","核对原单、权限与版本","有变动则停止旧任务"])}
        {node("逐项核验", ["文字、截图、文档与链接","相关项目、活动与个人历史","必要时独立复查"])}
        {node("加查投入", ["本单满 " + p.workReviewMinutes + " 分钟，或连续 " + p.continuousHours + " 小时，或日内及滚动累计达 " + p.dailyHours + " 小时","核查重叠、休息和多日负荷","结合实际产出判断"])}
        {node("材料一致", ["任务和投入有依据", live && p.approve ? "授权范围内可自动通过" : "记录建议，人工决定"])}
        {node("确认缺口", ["两轮确认可补的具体差异", live && p.returnMissing ? "退至原单，保留 " + p.amendmentHours + " 小时补正" : "记录建议，人工决定","补交重新计时"])}
        {node("争议或申诉", ["矛盾未解、同一缺口仍存或已到补正上限","审批人核对，申诉时" + pause, "直接通过或维持退回"])}
        {node("技术中断", ["从失败时起等 " + intervals.map(duration).join(" / "),"最后一档循环，与分类下限取较长者","重验授权后从失败或变化处继续"])}
        {node("报销核对", ["原件、实扣、退款与分摊","异币按费用日欧洲央行参考汇率核对，财务审批",
          live && p.expense ? "授权范围内同币种可自动审批" : "保留人工财务审批"])}
      </>}
    </ol>
    {p.mode !== "off" && <small>{p.mode === "shadow" ? "模拟运行，只记录建议。" : "自动处理比例 " + p.rollout + "%。超出授权、证据不足或仍有争议的，保留人工审批。"} 审批与付款分开。</small>}
  </details>;
}
