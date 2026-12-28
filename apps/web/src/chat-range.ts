import { toZonedInputValue, zonedInputToDate } from "./timezone.js";

const day = 86_400_000;
const digits: Record<string,number> = {一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10,十一:11,十二:12};
const value = (s:string) => digits[s] ?? Number(s);
function priorMonths(end:number, count:number) {
  const d = new Date(end), n=d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth()+1-count);
  d.setUTCDate(0);
  d.setUTCDate(Math.min(d.getUTCDate(),n));
  return +d;
}

// Calendar arithmetic is done on civil dates. Convert both boundaries
// independently so a shift in the organization's UTC offset is respected.
export function chatRange(question: string, preset?:number, now = new Date()) {
  const today = Date.parse(toZonedInputValue(now).slice(0,10));
  const d = new Date(today);
  const tomorrow = today + day;
  const local = (value:number)=>zonedInputToDate(new Date(value).toISOString().slice(0,10)+"T00:00").toISOString();
  const interval = (from:number,to=tomorrow)=>({from:local(from),to:local(to)});
  if (preset) return interval(tomorrow - preset*day);
  const q=question.normalize("NFKC");
  const days=/(?:最近|近|过去的|过去|这)\s*(\d{1,3}|[一二两三四五六七八九十]+)\s*(天|日|周|个?月)/.exec(q);
  if(days){
    const n=value(days[1]!);
    if(days[2]!.includes("月")&&n>=1&&n<=12) return interval(priorMonths(tomorrow,n));
    const amount=days[2]==="周"?n*7:n;
    if (amount>=1&&amount<=366)return interval(tomorrow-amount*day);
  }
  if(/近半年|这半年|过去半年/.test(q))return interval(priorMonths(tomorrow,6));
  if(/近一年|过去一年|这一年/.test(q))return interval(priorMonths(tomorrow,12));
  const startMonth = (delta:number)=>Date.UTC(d.getUTCFullYear(), d.getUTCMonth()+delta,1);
  const startYear = (delta:number)=>Date.UTC(d.getUTCFullYear()+delta,0,1);
  if (/今年|本年度/.test(q)&&!/去年/.test(q)) return interval(startYear(0));
  if (/去年/.test(q)&&!/今年|本年/.test(q))return interval(startYear(-1),startYear(0));
  const thisMonth=/本月|这个?月|当月/.test(q);
  if(/上个?月|上一个月/.test(q))return interval(startMonth(-1),thisMonth||/现在|今天|至今|这次|最近/.test(q)?tomorrow:startMonth(0));
  if(thisMonth)return interval(startMonth(0));
  const monday=today-((d.getUTCDay()+6)%7)*day;
  if(/上周|上星期/.test(q)) return interval(monday-7*day,/本周|这周|现在|今天|至今/.test(q)?tomorrow:monday);
  if(/这周|本周|这星期/.test(q))return interval(monday);
  if(/昨天|昨日/.test(q))return interval(today-day,/今天|今日|现在|至今/.test(q)?tomorrow:today);
  if(/今天|今日/.test(q)&&!/之前|以前|过去|历史|一周|对比|平时/.test(q)) return interval(today);
  return interval(tomorrow-31*day);
}
