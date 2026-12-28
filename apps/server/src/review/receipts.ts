import { exactAmount, expenseCheck, validCurrencyAmount } from "@workbench/shared";
import { z } from "zod";
import type { Result } from "./assessment.js";
import type { Reading } from "./evidence.js";
import { convertCurrency, exchangeQuote, ExchangeUnavailable } from "./exchange.js";

type Invoice = NonNullable<Result["bill"]>;
type Claim = { amount: string; currency: string; expenseDate: string };
type Money = { amount: string; currency: string };
type Original = { currency: string; total: string; invoice: string; date: string };
const labels: Record<string, string> = {
  价税合计:"total", 总额:"total", 合计金额:"total", 订单金额:"total", 交易金额:"total", 原币金额:"total",
  total:"total", grandtotal:"total", amount:"total", subtotalamount:"subtotal", originalamount:"total",
  退款:"refund", 退款金额:"refund", refund:"refund", refunded:"refund",
  已分摊:"allocated", 分摊金额:"allocated", allocated:"allocated",
  票号:"invoice", 发票号码:"invoice", 发票号:"invoice", 交易号:"invoice", 订单编号:"invoice", 订单号:"invoice", 流水号:"invoice",
  invoice:"invoice", invoiceno:"invoice", receipt:"invoice", orderid:"invoice", transactionid:"invoice", order:"invoice",
  币种:"currency", 原币:"currency", currency:"currency", 开票日期:"date", 交易日期:"date", 付款日期:"date", 日期:"date", date:"date",
  人民币实扣:"debitCny", 实扣:"debit", 扣款金额:"debit", 实际扣款:"debit", settledamount:"debit",
  手续费:"fee", fee:"fee",
};

function labelled(text: string) {
  const fields = new Map<string, string[]>();
  for (const part of text.normalize("NFKC").split(/[;\n|]/)) {
    const match = /^\s*([^:]{1,26}?)\s*[:：]\s*(.{1,92}?)\s*$/.exec(part);
    if (!match) continue;
    const name = match[1]!.toLowerCase().replace(/[\s.#]/g, "");
    if (!Object.hasOwn(labels, name)) continue;
    const key = labels[name]!;
    fields.set(key, [...(fields.get(key) ?? []), match[2]!]);
  }
  const one = (key: string) => fields.get(key)?.length === 1 ? fields.get(key)![0] : undefined;
  return { fields, one };
}
function parseMoney(value: string | undefined, fallback?: string): Money | null {
  const match = value && /^(?:([A-Z]{3})\s*)?(\d{1,14}(?:\.\d{1,6})?)\s*([A-Z]{3})?$/.exec(value);
  if (!match || (match[1] && match[3])) return null;
  const currency = match[1] ?? match[3] ?? fallback;
  if (!currency || (fallback && currency !== fallback) || !validCurrencyAmount(match[2]!, currency)) return null;
  return { amount: match[2]!, currency };
}
const same = (a: Money | null, b: string, code: string) =>
  a?.currency === code && validCurrencyAmount(b, code) && exactAmount(a.amount) === exactAmount(b);

function original(text: string, allowMissingId = false) {
  const { one, fields } = labelled(text);
  const date = one("date"), invoice = one("invoice"), unit = one("currency");
  if ((unit && !/^[A-Z]{3}$/.test(unit)) || (fields.has("currency") && !unit) ||
      !date || !z.iso.date().safeParse(date).success ||
      (invoice ? !/^[A-Za-z0-9_.-]{5,64}$/.test(invoice) : !allowMissingId || fields.has("invoice"))) return;
  const total = parseMoney(one("total"), unit);
  if (!total || !exactAmount(total.amount)) return;
  return { date, invoice: invoice ?? "", total: total.amount, currency: total.currency };
}
export function matchesReceipt(text: string, bill: Invoice) {
  const header = original(text);
  if (!header || header.invoice !== bill.invoice || header.currency !== bill.currency ||
      header.date !== bill.date || exactAmount(header.total) !== exactAmount(bill.total)) return false;
  const { one } = labelled(text);
  return (["refund", "allocated"] as const).every(key => same(parseMoney(one(key), bill.currency), bill[key], bill.currency));
}

function matchedDebit(text: string, bill: Original, target: string) {
  const { one, fields } = labelled(text);
  if (one("invoice") !== bill.invoice || one("date") !== bill.date ||
      !same(parseMoney(one("total"), one("currency")), bill.total, bill.currency) ||
      fields.has("fee") || fields.has("debit") && fields.has("debitCny")) return;
  const debit = fields.has("debitCny") ? parseMoney(one("debitCny"), "CNY") : parseMoney(one("debit"));
  if (debit?.currency === target && exactAmount(debit.amount) > 0n) return debit.amount;
}

// Calculations require exact fields on the original. OCR assists the reviewer
// only. A self-written note, raw model number or bank amount on an unrelated
// screenshot cannot establish the exchange rate or authorize an adjustment.
export async function receiptReview(readings: Reading[], claim: Claim, accountingCurrency: string,
  primary: Result[], counter: Result[], now: Date, request: typeof fetch = fetch, maxDays = 7) {
  const materials = readings.filter(r => r.source === "附件正文或识别结果" || r.source === "腾讯文档" ||
    (!r.weak && r.source !== "github.com"));
  const originals = materials.map(r => ({
    r, text: r.parts.filter(p => p.score === undefined || p.score >= 0.93).map(p => p.text).join("\n"),
  }));
  const answers = [...primary, ...counter];
  const reported = answers.flatMap(r => r.bill ? [r.bill] : []);
  const first = reported[0];
  const agrees = !!first && !!counter.length && answers.length === reported.length &&
    reported.every(r => JSON.stringify(r) === JSON.stringify(first));
  const match = first && originals.filter(({ text }) => matchesReceipt(text, first));
  const identified = originals.flatMap(({text}) => original(text, originals.length === 1) ?? []);
  const bill = match?.length ? first : identified[0];
  const foreignClaim = claim.currency !== accountingCurrency;
  const reference = async (amount: string, from: string, to: string) => {
    if (from === to || !validCurrencyAmount(amount, from)) return null;
    const q = await exchangeQuote(claim.expenseDate, from, to, now, request, maxDays);
    return q ? convertCurrency(amount, q) : null;
  };
  const accounting = foreignClaim ? await reference(claim.amount, claim.currency, accountingCurrency) : null;
  const base = { date: claim.expenseDate, claimCurrency: claim.currency, amount: claim.amount, accountingCurrency, accounting };
  if (!bill || bill.date !== claim.expenseDate)
    return { ...base, auto: false, comparison: null, issue: bill ? "费用日与原始交易日期不同，请核对日期" : "尚未从凭证原文定位同笔交易、日期和原币总额" };
  const complete = first && match?.length === 1 ? first : null;
  const currency = bill.currency;
  const originalAmount = bill.total;
  const balance = complete ? expenseCheck(complete.total, complete.refund, complete.allocated, "0").balance : null;
  const duplicate = identified.some(r => r.invoice !== bill.invoice || r.date !== bill.date ||
    r.currency !== currency || exactAmount(r.total) !== exactAmount(originalAmount));
  const debits = originals.flatMap(({ text }) => matchedDebit(text, bill, claim.currency) ?? []);
  const debit = debits.length === 1 && !duplicate && (!balance || (!balance.startsWith("-") &&
    exactAmount(balance) === exactAmount(originalAmount))) ? debits[0] : undefined;
  const foreign = currency !== claim.currency;
  const valid = balance !== null && !balance.startsWith("-") && exactAmount(balance) > 0n;
  // Preserve a separately auditable ECB comparison even when the debit is known.
  const rate = foreign ? await reference(valid ? balance! : originalAmount, currency, claim.currency).catch(error => {
    if (debit && error instanceof ExchangeUnavailable) return null;
    throw error;
  }) : null;
  const eligible = valid ? (foreign ? debit ?? rate?.converted : balance) : null;
  const comparison = eligible ? expenseCheck(eligible, "0", "0", claim.amount) : null;
  const auto = !!(agrees && complete && match?.length === 1 && !match[0]?.r.weak &&
    !duplicate && originals.length === 1 && !foreign && !foreignClaim && valid &&
    !labelled(originals[0]!.text).fields.has("fee"));
  const issue = duplicate ? "存在多笔交易或原币金额不一致，需要逐笔核对" :
    !bill.invoice ? "原件可辨认费用日和原币金额，但没有唯一票号，仅展示参考折算，请财务确认同笔交易" :
    !complete ? "已定位原币金额，退款或分摊尚未核实，折算仅供参考" :
    !valid ? "退款和分摊后没有可报余额" :
    foreign && debit && !rate ? "已核对原始实扣，费用日参考汇率暂不可用，仍由财务确认" :
    foreign && !eligible ? "未取得有效的费用日报价或对应扣款，请财务核对" :
    foreignClaim && !accounting ? "未取得入账币种的费用日报价，请财务核对" :
    comparison && !comparison.matches ? "请核对本次差额、手续费、退款和分摊" :
    foreign || foreignClaim ? "异币种核对已完成，保留财务审批，未兑换或入账" :
    !auto ? "请核对原件、识别结果及同笔交易关系" : "原币、日期及净额已核对";
  return { ...base, issue, originalAmount, currency, balance, debit, rate, comparison, auto,
    basis: debit ? "debit" : rate ? "ECB" : foreign ? "unavailable" : "original",
    receipt: complete ? { refund: complete.refund, allocated: complete.allocated } : null };
}
