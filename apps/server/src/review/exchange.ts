import { currencyDigits, exactAmount, referenceCurrencies, validCurrencyAmount } from "@workbench/shared";
import { z } from "zod";

const source = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml";
const archive = "https://data-api.ecb.europa.eu/service/data/EXR/D.";
const day = 86400000;
const positive = (v: string) => /^\d{1,8}(\.\d{1,10})?$/.test(v) && /[1-9]/.test(v);
const units = (n: string) => BigInt(n.split(".")[0]!) * 10000000000n + BigInt((n.split(".")[1] ?? "").padEnd(10, "0"));
const rounded = (n: bigint, d: bigint) => (2n * n + d) / (d * 2n);
const decimal = (v: bigint, places: number) => {
  const digits = v.toString().padStart(places + 1, "0");
  return places ? digits.slice(0, -places) + "." + digits.slice(-places) : digits;
};
export type Quote = { date: string; from: string; to: string; fromPerEuro: string; toPerEuro: string;
  source: string; fetchedAt: string };
type DayRates = Map<string, Map<string, string>>;

// Both legs of the cross rate come from one ECB fixing. Never multiply by
// the truncated display rate. Round half up once, at destination precision.
export function convertCurrency(amount: string, q: Quote) {
  if (!validCurrencyAmount(amount, q.from) || !positive(q.fromPerEuro) || !positive(q.toPerEuro))
    throw new RangeError("原币金额精度或报价无效");
  const a = units(q.fromPerEuro), b = units(q.toPerEuro);
  const places = currencyDigits(q.to);
  return { ...q, original: amount, rate: decimal(rounded(b * 10000000000n, a), 10),
    converted: decimal(rounded(exactAmount(amount) * b * 10n ** BigInt(places), a * 1000000n), places) };
}

function record(days: DayRates, date: string, currency: string, value: string) {
  if (!z.iso.date().safeParse(date).success || !positive(value)) throw new Error("无效的汇率数据");
  const row = days.get(date) ?? new Map([["EUR", "1"]]);
  if (row.has(currency)) throw new Error("同日同币种存在多个报价");
  row.set(currency, value);
  days.set(date, row);
}

export function ecbRates(data: string, format: "xml" | "csv") {
  const days: DayRates = new Map();
  if (format === "xml") {
    if (!data.includes("European Central Bank") || !data.includes("</gesmes:Envelope>") || /<!DOCTYPE|<!ENTITY/i.test(data))
      throw new Error("汇率数据格式不符");
    for (const [, date, entries] of data.matchAll(/<Cube\s+time=['"](\d{4}-\d\d-\d\d)['"]\s*>([\s\S]*?)<\/Cube>/g)) {
      for (const [, currency, value] of entries!.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]\s*\/>/g))
        record(days, date!, currency!, value!);
    }
  } else {
    const [header, ...rows] = data.trim().split(/\r?\n/);
    if (!header?.startsWith("KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS,"))
      throw new Error("历史报价列无效");
    for (const row of rows) {
      const match = /^EXR\.D\.([A-Z]{3})\.EUR\.SP00\.A,D,\1,EUR,SP00,A,(\d{4}-\d\d-\d\d),([\d.]+),A,/.exec(row);
      if (match) record(days, match[2]!, match[1]!, match[3]!);
    }
  }
  if (!days.size) throw new Error("没有有效的欧洲央行报价");
  return days;
}

export function selectQuote(days: DayRates, date: string, from: string, to: string, url: string, now: Date, maxDays = 7): Quote | null {
  const last = [...days.keys()].filter(d => d <= date && Date.parse(date) - Date.parse(d) <= maxDays * day &&
    days.get(d)?.has(from) && days.get(d)?.has(to)).sort().at(-1);
  if (!last) return null;
  const row = days.get(last)!;
  return { date: last, from, to, fromPerEuro: row.get(from)!, toPerEuro: row.get(to)!, source: url, fetchedAt: now.toISOString() };
}

const known = new Set<string>(referenceCurrencies);
type Rates = { days: DayRates; now: Date };
const cache = new Map<string, { expires: number; value: Promise<Rates> }>();
async function load(url: string, now: Date, request: typeof fetch) {
  const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(14000),
    headers: { Accept: url === source ? "application/xml, text/xml" : "text/csv", "User-Agent": "workbench-reimbursement/1.0" } });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (url.startsWith(archive) && (response.status === 404 || response.status === 204))
      return { days: new Map<string, Map<string, string>>(), now };
    throw new Error("未获得汇率文件");
  }
  const reader = response.body.getReader();
  let size = 0;
  const parts: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > 512000) { await reader.cancel(); throw new Error("报价文件超出范围"); }
    parts.push(next.value);
  }
  return { days: ecbRates(Buffer.concat(parts).toString("utf8"), url === source ? "xml" : "csv"), now };
}
export class ExchangeUnavailable extends Error {}
export async function exchangeQuote(date: string, from: string, to: string, now = new Date(), request: typeof fetch = fetch, maxDays = 7) {
  if (!z.iso.date().safeParse(date).success || !known.has(from) || !known.has(to) ||
      Date.parse(date) > +now + day || date < "1999-01-04" || from === to) return null;
  const start = new Date(Date.parse(date) - maxDays * day).toISOString().slice(0, 10);
  const pair = [from, to].filter(code => code !== "EUR").sort().join("+");
  const past = archive + pair + ".EUR.SP00.A?startPeriod=" + start + "&endPeriod=" + date + "&format=csvdata";
  const urls = +now - Date.parse(date) < 83 * day ? [source, past] : [past];
  let available = false;
  for (const url of urls) {
    try {
      const cached = cache.get(url);
      const useCache = request === fetch;
      const entry = useCache && cached && cached.expires > +now ? cached :
        { expires: +now + 15 * 60000, value: load(url, now, request) };
      if (useCache) {
        if (cache.size >= 128) cache.delete(cache.keys().next().value!);
        cache.set(url, entry);
      }
      const rates = await entry.value;
      available = true;
      const quote = selectQuote(rates.days, date, from, to, url, rates.now, maxDays);
      if (quote) return quote;
    } catch {
      if (request === fetch) cache.delete(url);
    }
  }
  if (available) return null;
  throw new ExchangeUnavailable("暂时无法取得费用日的欧洲央行参考汇率");
}
