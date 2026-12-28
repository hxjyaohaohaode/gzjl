import { ReviewCenter,ExpensePreview } from "./review-center.js";
import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { Button, Card, CardContent } from "@workbench/ui";
import { api } from "./api.js";
import { ErrorMessage, EvidencePanel, ReadOnlyEvidenceList } from "./pages.js";
import { HistoricalRangePicker, type HistoricalRange } from "./history-range.js";
import { toZonedInputValue } from "./timezone.js";
import { currencyDigits, referenceCurrencies, formatMoney } from "@workbench/shared";

interface Claim {
  reviewRound?: number | null;
  id: string; title: string; description: string; expenseDate: string; amount: string; currency: string;
  status: "draft" | "pending" | "approved" | "rejected" | "returned" | "cancelled";
  version: number; membershipId: string; memberName: string; reviewNote: string | null; payPeriodId: string | null;
  periodName?: string | null; periodStatus?: string | null;
}
interface ClaimsResponse {
  items: Claim[]; periods: Array<{ id: string; name: string }>; canReview: boolean; membershipId: string;
  nextCursor?: string | null; range?: { from: string; to: string; timezone: string };
}
const statusLabel = { draft: "草稿", pending: "待审批", approved: "已批准 · 待按周期结算", returned:"待补正",rejected: "已驳回", cancelled: "已撤回" };
const field = "reimbursement-input";
const amountLabel = (claim: Claim) => formatMoney(claim.currency, claim.amount);

export function ReimbursementPanel({ reviewOnly = false, reviewHistory = false }: { reviewOnly?: boolean; reviewHistory?: boolean }) {
  const client = useQueryClient();
  const location = useLocation(), navigate = useNavigate();
  const hashId = /^#reimbursement-([a-f0-9-]{36})$/i.exec(location.hash)?.[1] ?? null;
  const [history, setHistory] = useState<HistoricalRange | null>(null);
  const locatedId = hashId;
  const params = new URLSearchParams();
  if (reviewOnly && !reviewHistory) params.set("pendingOnly", "true");
  else {
    params.set(reviewHistory ? "reviewedOnly" : "ownOnly", "true");
    if (locatedId) params.set("id", locatedId);
    else if (history) { params.set("from", toZonedInputValue(history.from).slice(0, 10)); params.set("to", toZonedInputValue(history.to).slice(0, 10)); }
  }
  const query = params.toString();
  const claims = useInfiniteQuery({ queryKey: ["reimbursements", query], initialPageParam: "", queryFn: ({ pageParam, signal }) => {
    const requestParams = new URLSearchParams(query); if (pageParam) requestParams.set("before", pageParam);
    return api<ClaimsResponse>(`/api/reimbursements${requestParams.size ? `?${requestParams}` : ""}`, { signal });
  }, getNextPageParam: (page) => page.nextCursor ?? undefined });
  const data = claims.data?.pages[0];
  const [revision,revise]=useState<Claim|null>(null);
  const [uncommitted, setUncommitted] = useState(false);
  const [creating, setCreating] = useState(false);
  const [expandedSelection, setExpandedSelection] = useState({ hashId, id: hashId });
  const expanded = expandedSelection.hashId === hashId ? expandedSelection.id : hashId;
  const savingEvidence = useIsMutating({ mutationKey: ["evidence-write", "reimbursements", expanded] }) > 0;
  const setExpanded = (id: string | null) => setExpandedSelection({ hashId, id });
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    if (!claims.data || !expanded || revealed.current === expanded || !window.location.hash.startsWith("#reimbursement-")) return;
    revealed.current = expanded;
    document.getElementById(`reimbursement-${expanded}`)?.scrollIntoView({ block: "start" });
  }, [claims.data, expanded]);
  const [form, setForm] = useState({ title: "", description: "", expenseDate: "", amount: "", currency: "CNY" });
  const beginRevision = (claim: Claim) => {
    revise(claim);
    setForm({title:claim.title,description:claim.description,expenseDate:claim.expenseDate,currency:claim.currency,amount:claim.amount});
    setCreating(true);
  };
  const openedRevision = useRef("");
  useEffect(() => {
    const claim=data?.items.find(item=>item.id===locatedId);
    if (!reviewOnly && claim && claim.membershipId===data?.membershipId && ["returned","rejected","draft"].includes(claim.status)
      && new URLSearchParams(location.search).get("amend")==="1" && openedRevision.current!==claim.id) {
      openedRevision.current=claim.id;
      beginRevision(claim);
    }
  },[data,locatedId,location.search,reviewOnly]);
  const [reviews, setReviews] = useState<Record<string, { note: string; payPeriodId: string }>>({});
  const refresh = async () => {
    await Promise.all([client.invalidateQueries({ queryKey: ["review-cases"] }),client.invalidateQueries({ queryKey: ["notifications"] }),client.invalidateQueries({ queryKey: ["reimbursements"] }),
      client.invalidateQueries({ queryKey: ["payroll-me"] }), client.invalidateQueries({ queryKey: ["payroll-management"] })]);
  };
  const create = useMutation({ mutationFn: (resubmit: boolean) => api<{ request: Claim }>(revision?"/api/reimbursements/"+revision.id:"/api/reimbursements", { method: revision?"PUT":"POST", body: revision?{...form,expectedVersion:revision.version,resubmit}:form }),
    onSuccess: async ({ request }) => {
      // Seed the exact newly located scope before navigating. Otherwise the
      // id-filtered fetch briefly unmounts the evidence editor and can erase
      // text typed while its first refresh is still completing.
      if (data && !reviewOnly) {
        const locatedQuery = new URLSearchParams({ ownOnly: "true", id: request.id }).toString();
        client.setQueryData(["reimbursements", locatedQuery], { pages: [{ ...data, items: [request], nextCursor: null }], pageParams: [""] });
      }
      revise(null);setCreating(false); setExpanded(request.id);
      navigate(location.pathname+"#reimbursement-"+request.id, { replace: true });
      setForm({ title: "", description: "", expenseDate: "", amount: "", currency: "CNY" }); await refresh();
    } });
  const action = useMutation({ mutationFn: ({ claim, action }: { claim: Claim; action: "submit" | "cancel" | "approve" | "reject" | "return" }) =>
    api(`/api/reimbursements/${claim.id}/actions`, { method: "POST", body: { action, expectedVersion: claim.version,
      ...(reviews[claim.id]?.note ? { note: reviews[claim.id]!.note } : {}),
      ...(reviews[claim.id]?.payPeriodId ? { payPeriodId: reviews[claim.id]!.payPeriodId } : {}) } }), onSuccess: refresh });
  if (reviewOnly && data && !data.canReview) return null;
  const items = (claims.data?.pages.flatMap((page) => page.items) ?? []).filter((claim) => !reviewOnly || reviewHistory || claim.status === "pending");
  const chooseHistory = (range: HistoricalRange | null) => { setHistory(range); setExpanded(null); if (hashId) navigate(`${location.pathname}${location.search}`, { replace: true }); };
  const editForm = <form onSubmit={(event) => { event.preventDefault(); if (!create.isPending && !savingEvidence && !uncommitted) create.mutate(!!revision); }}><fieldset disabled={create.isPending} className="reimbursement-form" style={{ minWidth: 0 }}>
        <label>报销事项<input className={field} required minLength={2} maxLength={120} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></label>
        <label>发生日期<input className={field} required type="date" value={form.expenseDate} onChange={(e) => setForm({ ...form, expenseDate: e.target.value })} /></label>
        <label>报销金额<input className={field} required type="number" min={10 ** -currencyDigits(form.currency)} step={10 ** -currencyDigits(form.currency)} inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
        <label>币种<select className={field} value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })}>{Array.from(new Set([...referenceCurrencies, form.currency])).map((value) => <option key={value}>{value}</option>)}</select></label>
        <label className="reimbursement-wide">用途说明<textarea className={field} required minLength={2} maxLength={4000} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
        <ExpensePreview amount={form.amount} currency={form.currency} date={form.expenseDate}/>
        {revision && <Button variant="secondary" disabled={create.isPending || savingEvidence || uncommitted} type="button" onClick={()=>create.mutate(false)}>仅保存修改并补凭证</Button>}
        <Button disabled={create.isPending || savingEvidence || uncommitted} type="submit">{create.isPending ? "正在保存…" : revision?"补正并重新提交":"保存草稿并添加凭证"}</Button>
      </fieldset></form>;
  return <Card className="reimbursement-panel">
    <CardContent>
      <div className="reimbursement-heading"><div><h2>{reviewHistory ? "报销审批记录" : reviewOnly ? "报销审批" : "报销申请与进度"}</h2>
        <p>凭证核验后提交，由其他有薪资结算权限的人员审批，通过后计入选定周期的薪资调整。</p></div>
        {!reviewOnly && <Button aria-expanded={creating} disabled={create.isPending} onClick={() => {if(creating&&revision){revise(null);setForm({title:"",description:"",amount:"",currency:"CNY",expenseDate:""});}setCreating(!creating);}} variant="secondary" type="button">{creating ? revision ? "取消修改" : "收起申请" : "申请报销"}</Button>}
      </div>
      {(!reviewOnly || reviewHistory) && <>
        <p className="lifecycle-caption">{locatedId ? "当前定位指定报销单，可切换日期查看其他记录。" : `当前报销范围：${history ? toZonedInputValue(history.from).slice(0, 10) : data?.range?.from ?? toZonedInputValue(new Date()).slice(0, 7)} 至 ${history ? toZonedInputValue(history.to).slice(0, 10) : data?.range?.to ?? "下月月初"}（结束不含）。`}
          已批准报销按归属薪资周期的开始月份展示，未批准申请按费用日期展示；历史批准金额不会自动移入下个月。</p>
        <details className="reimbursement-history"><summary>选择报销历史月份或日期范围</summary><HistoricalRangePicker onChange={chooseHistory} description="只改变报销列表的查看范围，不会更改批准归属或已确认的导出文件。" /></details>
        {locatedId && <Button variant="ghost" onClick={() => chooseHistory(null)}>返回本月报销</Button>}
      </>}
      {reviewOnly && !reviewHistory && <p className="lifecycle-caption">待审批队列包含历月尚未处理的申请，已批准记录不进入待办。</p>}
      {reviewHistory && <p className="lifecycle-caption">查看所选范围内其他成员已批准或已驳回的申请，展开可核对凭证、审批说明和归属周期。</p>}
      {creating && !revision && editForm}
      {(create.error || action.error) && <p role="alert" className="reimbursement-error">{(create.error || action.error)?.message}</p>}
      <ErrorMessage error={claims.error} onRetry={() => void claims.refetch()} retrying={claims.isFetching} />
      {claims.isPending ? <p role="status">正在读取报销记录…</p> : !claims.isError && !items.length ? <p className="reimbursement-empty">{reviewHistory ? "所选范围内暂无报销审批记录。" : reviewOnly ? "暂无待审批报销。" : "暂无报销申请，可先填写事项，再上传发票或添加凭证链接。"}</p> : null}
      <div className="reimbursement-list">{items.map((claim) => {
        const own = claim.membershipId === data?.membershipId;
        const review = reviews[claim.id] ?? { note: "", payPeriodId: "" };
        return <article key={claim.id} id={`reimbursement-${claim.id}`}>
          <button className="reimbursement-summary" type="button" aria-expanded={expanded === claim.id} disabled={!!revision} onClick={() => setExpanded(expanded === claim.id ? null : claim.id)}>
            <span><strong>{claim.title}</strong><small>{claim.memberName} · {claim.expenseDate} · {claim.status === "approved" && ["locked", "settled"].includes(claim.periodStatus ?? "") ? claim.periodStatus==="locked"?"已批准 · 周期锁定":"已结算 · 到账待确认" : statusLabel[claim.status]}{claim.status==="pending" && claim.reviewRound ? claim.reviewRound===1 ? " · 首次提交" : " · 原单补交 · 第 "+claim.reviewRound+" 轮" : ""}{claim.periodName ? ` · ${claim.periodName}` : ""}</small></span><b>{amountLabel(claim)}</b>
          </button>
          {expanded === claim.id && <div className="reimbursement-detail">
            <p>{claim.description}</p>
            {own && claim.status==="returned" && <ReviewCenter mine entity={claim.id} filter="returned"/>}
            {reviewOnly && claim.status==="pending" && <ReviewCenter entity={claim.id} filter="active"/>}
            {claim.reviewNote && <p>审批说明：{claim.reviewNote}</p>}
            {own && !reviewOnly && ["draft","returned","rejected"].includes(claim.status) && (
              revision?.id===claim.id ? editForm :
              <button type="button" className="rv-edit" disabled={!!revision || create.isPending} onClick={()=>beginRevision(claim)}>修改原单</button>
            )}
            {own && claim.status === "draft" ? (
              <fieldset disabled={action.isPending} className="min-w-0">
                <EvidencePanel sessionId={claim.id} resource="reimbursements" defaultOpen onPendingChange={setUncommitted} />
              </fieldset>
            ) : <ReadOnlyEvidenceList sessionId={claim.id} resource="reimbursements" />}
            {own && !reviewOnly && <div className="reimbursement-actions">
              {claim.status === "draft" && revision?.id!==claim.id && <Button disabled={action.isPending || savingEvidence || uncommitted} onClick={() => action.mutate({ claim, action: "submit" })}>提交报销审批</Button>}
              {!revision && ["draft", "pending"].includes(claim.status) && <Button variant="secondary" disabled={action.isPending || savingEvidence} onClick={() => action.mutate({ claim, action: "cancel" })}>撤回申请</Button>}
            </div>}
            {reviewOnly && !own && data?.canReview && claim.status === "pending" && <fieldset disabled={action.isPending} className="reimbursement-form" style={{ minWidth: 0 }}>
              <label>计入薪资周期<select className={field} value={review.payPeriodId} onChange={(e) => setReviews({ ...reviews, [claim.id]: { ...review, payPeriodId: e.target.value } })}><option value="">请选择未结算周期</option>{data.periods.map((period) => <option key={period.id} value={period.id}>{period.name}</option>)}</select></label>
              <label>审批说明<input className={field} placeholder="驳回时必填" maxLength={2000} value={review.note} onChange={(e) => setReviews({ ...reviews, [claim.id]: { ...review, note: e.target.value } })} /></label>
              <div className="reimbursement-actions"><Button disabled={action.isPending || !review.payPeriodId} onClick={() => action.mutate({ claim, action: "approve" })}>批准并计入薪资</Button><Button variant="secondary" disabled={action.isPending||!review.note.trim()} onClick={()=>action.mutate({claim,action:"return"})}>退回补正</Button><Button variant="secondary" disabled={action.isPending || !review.note.trim()} onClick={() => action.mutate({ claim, action: "reject" })}>驳回申请</Button></div>
              {!data.periods.length && <p>暂无可用的未结算周期，请刷新重试。</p>}
            </fieldset>}
          </div>}
        </article>;
      })}</div>
      {claims.hasNextPage && <Button variant="secondary" disabled={claims.isFetchingNextPage} onClick={() => void claims.fetchNextPage()}>{claims.isFetchingNextPage ? "读取中…" : "加载更多报销"}</Button>}
      {!reviewOnly && !claims.isPending && !claims.isError && !items.length && <p className="lifecycle-caption">本范围暂无记录。以前月份的申请可通过上方历史日期入口查看。</p>}
    </CardContent>
  </Card>;
}
