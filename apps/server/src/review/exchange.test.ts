import { expect, it, vi } from "vitest";
import { convertCurrency, ecbRates, exchangeQuote, ExchangeUnavailable, selectQuote } from "./exchange.js";
import { receiptReview } from "./receipts.js";
import type { Reading } from "./evidence.js";
import type { Result } from "./assessment.js";

const now = new Date("2026-12-28T18:00Z");
const xml = "<gesmes:Envelope>European Central Bank<Cube><Cube time='2026-12-28'>"+
  "<Cube currency='USD' rate='1.2'/><Cube currency='CNY' rate='8.00484'/><Cube currency='JPY' rate='165.348'/>"+
  "</Cube><Cube time='2026-12-24'><Cube currency='USD' rate='1.2'/><Cube currency='CNY' rate='8.2'/></Cube>"+
  "<Cube time='2026-12-25'><Cube currency='USD' rate='1.3'/></Cube></Cube></gesmes:Envelope>";
const claim = {amount:"1334.14",currency:"CNY",expenseDate:"2026-12-28"};
const bill = {invoice:"A-1009",date:claim.expenseDate,currency:"USD",total:"200",refund:"0",allocated:"0"};
const answer = {bill} as Result;
const file = (text: string): Reading => ({id:"receipt",weak:false,source:"附件正文或识别结果",fingerprint:"a",
  parts:[{at:"第 1 页",text}],version:1});
const data = "日期:2026-12-28\n票号:A-1009\n币种:USD\n价税合计:200";
const full = data+"\n退款:0\n已分摊:0";
const online = async () => new Response(xml);

it("uses one same-date EUR fixing for both legs and rounds only at the destination",async()=>{
  const q=await exchangeQuote(claim.expenseDate,"USD","CNY",now,online);
  expect(convertCurrency("200",q!)).toMatchObject({converted:"1334.14",rate:"6.6707000000",date:claim.expenseDate});
  expect(convertCurrency("200",{...q!,to:"JPY",toPerEuro:"165.348"}).converted).toBe("27558");
  expect(convertCurrency("2",{...q!,fromPerEuro:"3",toPerEuro:"1"}).converted).toBe("0.67");
  expect(()=>convertCurrency("2.01",{...q!,from:"JPY"})).toThrow();
  expect(()=>convertCurrency("2",{...q!,fromPerEuro:"0"})).toThrow();
});
it("never borrows the following business day or combines two days, including a zero fallback limit",()=>{
  const rates=ecbRates(xml,"xml");
  expect(selectQuote(rates,"2026-12-27","USD","CNY","test",now)?.date).toBe("2026-12-24");
  expect(selectQuote(rates,"2026-12-27","USD","CNY","test",now,0)).toBeNull();
  expect(selectQuote(rates,"2026-12-27","USD","CNY","test",now,2)).toBeNull();
  expect(selectQuote(rates,"2026-12-23","USD","EUR","test",now)).toBeNull();
  expect(()=>ecbRates(xml.replace("JPY","USD"),"xml")).toThrow();
  expect(()=>ecbRates("<html>Sign in</html>","xml")).toThrow();
});
it("uses the ECB archive for older expenses and sends only dates and currencies",async()=>{
  const request=vi.fn(async(url:RequestInfo|URL)=>{
    expect(String(url)).toMatch(/^https:\/\/data-api\.ecb\.europa\.eu\/service\/data\/EXR\/D\.CNY\+USD\.EUR\.SP00\.A\?/);
    expect(String(url)).not.toContain(bill.invoice);
    return new Response("KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS,extra\n"+
      "EXR.D.CNY.EUR.SP00.A,D,CNY,EUR,SP00,A,2025-12-01,8.00484,A,\nEXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,2025-12-01,1.2,A,");
  });
  expect(await exchangeQuote("2025-12-01","USD","CNY",now,request)).toMatchObject({date:"2025-12-01"});
  expect(request).toHaveBeenCalledOnce();
  expect(await exchangeQuote("2025-12-01","XXX","CNY",now,request)).toBeNull();
  expect(request).toHaveBeenCalledOnce();
  expect(await exchangeQuote("2025-12-07","USD","CNY",now,async()=>new Response("",{status:404}),0)).toBeNull();
  await expect(exchangeQuote("2026-12-28","USD","CNY",now,async()=>new Response("",{status:504}))).rejects.toThrow(ExchangeUnavailable);
});
it("reports a reference difference without granting currency conversion or approval",async()=>{
  const check=await receiptReview([file(full)],{...claim,amount:"1398.42"},"CNY",[answer],[answer],now,online);
  expect(check).toMatchObject({auto:false,basis:"ECB",rate:{converted:"1334.14"},comparison:{difference:"64.28",matches:false}});
  const noId=await receiptReview([file(full.replace("票号:A-1009",""))],claim,"CNY",[answer],[answer],now,online);
  expect(noId).toMatchObject({auto:false,comparison:null,rate:{converted:"1334.14"}});
  const unconfirmed=await receiptReview([file(data)],claim,"CNY",[],[],now,online);
  expect(unconfirmed).toMatchObject({auto:false,comparison:null,rate:{converted:"1334.14"}});
});
it("a verified debit has priority, unrelated transactions, disputed fees and refunded balances never clear",async()=>{
  const request=vi.fn(online);
  const review=(text:string)=>receiptReview([file(text)],claim,"CNY",[answer],[answer],now,request);
  const debit=await review(full+"\n人民币实扣:1334.14");
  expect(debit).toMatchObject({auto:false,basis:"debit",comparison:{matches:true}});
  expect(request).toHaveBeenCalledOnce();
  expect("rate" in debit ? debit.rate?.converted : null).toBe("1334.14");
  const offline = await receiptReview([file(full+"\n人民币实扣:1334.14")],claim,"CNY",[answer],[answer],now,
    async()=>new Response("",{status:504}));
  expect(offline).toMatchObject({auto:false,basis:"debit",rate:null,comparison:{matches:true}});
  expect(await review(full+"\n人民币实扣:1334.14\n手续费:5")).toMatchObject({auto:false,basis:"ECB"});
  const refund={bill:{...bill,refund:"20",allocated:"10"}} as Result;
  const check=await receiptReview([file(data+"\n退款:20\n已分摊:10\n实扣:CNY 1334.14")],claim,"CNY",[refund],[refund],now,request);
  expect(check).toMatchObject({auto:false,balance:"170.00",rate:{converted:"1134.02"},basis:"ECB"});
});
