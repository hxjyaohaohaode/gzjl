import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { expenseCheck, referenceCurrencies, validCurrencyAmount } from "@workbench/shared";
import { api } from "./api.js";

type Conversion = { original: string; from: string; to: string; converted: string; rate: string; date: string;
  source: string; fetchedAt: string; fromPerEuro: string; toPerEuro: string };
export type Finance = { date: string; claimCurrency: string; amount: string; accountingCurrency: string;
  accounting?: Conversion | null; issue: string; originalAmount?: string; currency?: string; balance?: string | null;
  debit?: string; rate?: Conversion | null; comparison?: { difference: string; matches: boolean } | null;
  receipt?: { refund: string; allocated: string } | null };

function Quote({ value: q, date }: { value: Conversion; date: string }) {
  const url = URL.parse(q.source);
  const allowed = url?.protocol === "https:" && ["www.ecb.europa.eu","data-api.ecb.europa.eu"].includes(url.hostname);
  return <div className="rv-quote">
    <strong>{q.original} {q.from} ≈ {q.converted} {q.to}</strong>
    <small>{date === q.date ? "费用日" : "费用日 " + date + " · 采用此前报价"} {q.date} · 1 {q.from} ≈ {q.rate.replace(/(\.\d+?)0+$/, "$1")} {q.to}</small>
    <details><summary>查看欧洲央行报价依据</summary>
      <p>1 EUR = {q.fromPerEuro} {q.from} · 1 EUR = {q.toPerEuro} {q.to}</p>
      <small>按原始报价交叉折算，最后按目标币种取整。查询于 {new Date(q.fetchedAt).toLocaleString("zh-CN")}</small>
      {allowed && <a href={q.source} target="_blank" rel="noopener noreferrer">欧洲央行原始数据 ↗</a>}
    </details>
  </div>;
}
export function FinanceResult({ finance: f }: { finance: Finance }) {
  return <section className="rv-amounts">
    <h4>本笔费用核对</h4>
    <p>申请 {f.amount} {f.claimCurrency} · 费用日 {f.date}</p>
    {f.originalAmount && <p>原件 {f.originalAmount} {f.currency}
      {f.receipt && <> − 退款 {f.receipt.refund} − 已分摊 {f.receipt.allocated} = {f.balance} {f.currency}</>}</p>}
    {f.debit && <p>同笔实际扣款 {f.debit} {f.claimCurrency}</p>}
    {f.rate && <Quote value={f.rate} date={f.date}/>}
    {f.comparison && <p>{f.comparison.matches ? "申请与核对金额一致" : "申请减去核对金额为 " + f.comparison.difference + " " + f.claimCurrency}</p>}
    {f.accounting && <><small>入账币种参考 · 未执行兑换</small><Quote value={f.accounting} date={f.date}/></>}
    <small>{f.issue}</small>
  </section>;
}
export function ExpensePreview({ amount, currency, date }: { amount: string; currency: string; date: string }) {
  const [total, setTotal] = useState("");
  const [refund, setRefund] = useState("0");
  const [allocated, setAllocated] = useState("0");
  const [unit, setUnit] = useState("");
  const from = unit || currency;
  const foreign = from !== currency;
  const preview = useMutation({
    mutationFn: async (input: { amount: string; date: string; from: string; to: string }) =>
      api<{result: Conversion | null}>("/api/review/exchange-preview", { method:"POST", body:input }),
  });
  const valid = [total, refund, allocated].every(v => validCurrencyAmount(v, from));
  const net = valid ? expenseCheck(total, refund, allocated, "0").balance : "";
  const eligible = !!net && !net.startsWith("-") && Number(net) > 0;
  const last = preview.variables;
  const current = last && last.from === from && last.to === currency && last.date === date && last.amount === net;
  const result = foreign && current ? preview.data?.result : null;
  const balance = foreign ? result?.converted : net;
  let msg = "填入凭证金额后，可核对退款和已分摊部分。";
  if (total && !eligible) msg = "请检查币种精度与扣减后的余额。";
  else if (eligible) {
    msg = "原币净额 " + net + " " + from;
    if (balance && validCurrencyAmount(balance, currency) && validCurrencyAmount(amount, currency)) {
      const diff = expenseCheck(balance, "0", "0", amount);
      msg += diff.matches ? " · 与本次申请一致" : " · 申请差额 " + diff.difference + " " + currency;
    }
  }
  return <details className="rv reimbursement-wide">
    <summary>提交前核算 · {msg}</summary>
    <div className="rv-grid">
      <label>凭证原币<select value={unit} onChange={e => setUnit(e.target.value)}>
        <option value="">同申报币种（{currency}）</option>
        {referenceCurrencies.map(code => <option key={code}>{code}</option>)}
      </select></label>
      <label>凭证合计<input inputMode="decimal" value={total} onChange={e => setTotal(e.target.value)}/></label>
      <label>退款<input inputMode="decimal" value={refund} onChange={e => setRefund(e.target.value)}/></label>
      <label>已分摊<input inputMode="decimal" value={allocated} onChange={e => setAllocated(e.target.value)}/></label>
    </div>
    {foreign && <>
      <button type="button" disabled={preview.isPending || !eligible || !date}
        onClick={() => preview.mutate({amount: net, date, from, to:currency})}>
        {preview.isPending ? "查询中…" : "按费用日核对汇率"}
      </button>
      {current && preview.error && <p role="alert">{preview.error.message}</p>}
      {result && <Quote value={result} date={date}/>}
      {current && preview.data?.result === null && <p>未查到可用报价，请保留实扣凭证供财务核对。</p>}
      <small>仅作核对，申请金额和入账币种保持原值。</small>
    </>}
  </details>;
}
