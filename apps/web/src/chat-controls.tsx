import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FoldSend, type Delivery } from "./fold-send.js";
import { AnimatePresence, motion } from "motion/react";
import { useMotionPreference } from "./motion-preference.js";
import { FloatingPanel } from "./motion-surfaces.js";
import {
  BrainCog,
  ChevronsDown,
  CircleChevronDown,
  SquareChevronDown,
  WandSparkles,
} from "lucide-react";
import type { AiEffort } from "@workbench/shared";
import type { useChatEffort } from "./use-chat-effort.js";

type EffortPicker = ReturnType<typeof useChatEffort>;
const names: Record<AiEffort, string> = { low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高" };

function Effort({ choice }: { choice: EffortPicker }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const levels = [undefined, ...choice.levels];
  const index = Math.max(0, levels.indexOf(choice.effort));
  const label = choice.effort ? names[choice.effort] : "默认";
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  if (!choice.levels.length) return null;
  return <div className="effort" ref={container}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    }}>
    <button ref={trigger} type="button" aria-expanded={open} aria-controls={id} className="effort-trigger"
      aria-label={`思考强度，${label}`} onClick={() => setOpen(value => !value)}>
      <BrainCog size={15} /><span className="effort-prefix">思考 · </span>{label}<CircleChevronDown size={12} />
    </button>
    <AnimatePresence>{open && <FloatingPanel className="effort-panel" id={id}>
      <div><b>思考强度</b><span key={label}>{choice.effort ? label : "按问题自动调整"}</span></div>
      <div className="effort-stops" data-max={index === levels.length - 1}
        style={{ "--level": index / (levels.length - 1) } as React.CSSProperties}>
        <div aria-hidden="true"><span className="effort-fill" />{levels.map((value, i) => <i key={value ?? "auto"} data-lit={i <= index} />)}
          <span className="effort-thumb" />
        </div>
        <input type="range" min={0} max={levels.length - 1} step={1} value={index}
          aria-label="思考强度" aria-valuetext={label} onChange={event => choice.select(levels[event.currentTarget.valueAsNumber])} />
      </div>
      <div className="effort-names">{levels.map((value, i) => <button key={value ?? "auto"} type="button"
        aria-pressed={index === i} onClick={() => { choice.select(value); setOpen(false); trigger.current?.focus(); }}>
        {value ? names[value] : "默认"}
      </button>)}</div>
    </FloatingPanel>}</AnimatePresence>
  </div>;
}

function fitDraft(area: HTMLTextAreaElement) {
  area.style.height = "auto";
  if (area.value) area.style.height = area.scrollHeight + "px";
}

export function PromptBar({ jump, question, onChange, conversationId, placeholder, label, choice, delivery }: {
  jump?: ReactNode;
  question: string; onChange: (text: string) => void; conversationId: string;
  placeholder: string; label: string; choice: EffortPicker; delivery: Delivery;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const area = input.current!;
    fitDraft(area);
  }, [question]);
  useLayoutEffect(() => {
    const area = input.current!;
    let width = area.clientWidth;
    const compactHint = () => { area.placeholder = area.clientWidth < 235 ? "提问…" : placeholder; };
    compactHint();
    const observer = new ResizeObserver(() => {
      if (width === area.clientWidth) return;
      width = area.clientWidth;
      compactHint();
      fitDraft(area);
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, [placeholder]);
  return <div className="ai-chat-input-surface" data-draft={!!question.trim()}
    data-boost={!!choice.effort && choice.effort === choice.levels.at(-1)}>
    <textarea ref={input} aria-label={label} rows={1}
      value={question} placeholder={placeholder} onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.currentTarget.form?.requestSubmit();
      }} />
    <div className="ai-chat-compose-footer">
      <Effort choice={choice} key={conversationId} />
      <span className="prompt-hint">{question.length >= 1600 ? `${question.length} 字` : "Ctrl / ⌘ + Enter 发送"}</span>
      {jump}
      <FoldSend question={question} delivery={delivery} conversationId={conversationId} />
    </div>
  </div>;
}

interface Activity {
  status: string;
  queuedAt?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  scope: {
    effort?: AiEffort; scope?: "self" | "team"; chatMode?:string; historyPool?: number;
    windowTokens?: number;
    usageDetails?: {cachedInputTokens?:number;reasoningTokens?:number;effort?:AiEffort|"off"};
  };
  sourceSummary?: {
    conversationHistory?: unknown[]; inputTruncated?: boolean; sources?: unknown[];
    historyCount?: number; sourceCount?:number; coverage?:{computed:number;details:number};
  };
}

function duration(start: number, end: number) {
  const elapsed = Math.max(0, end - start);
  return Number.isFinite(elapsed) ? (elapsed / 1000).toFixed(1) + " 秒" : "";
}

function Elapsed({ start }: { start: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 1000);
    return () => clearInterval(interval);
  }, []);
  return <time aria-hidden="true">{duration(start, now)}</time>;
}

function Meter({ job }: { job: Activity }) {
  const [open, setOpen] = useState(false);
  const [part, setPart] = useState<number | null>(null);
  const { reduced } = useMotionPreference();
  const input = job.inputTokens, output = job.outputTokens;
  const history = job.sourceSummary?.historyCount ?? job.sourceSummary?.conversationHistory?.length;
  const receipt=job.scope.usageDetails;
  const coverage=job.sourceSummary?.coverage;
  const actual=receipt?.effort??job.scope.effort;
  const total = input != null && output != null ? input + output : null;
  const sources = job.sourceSummary?.sourceCount ?? job.sourceSummary?.sources?.length;
  if (history == null && sources == null && input == null && output == null) return null;
  const ratio = total ? input! / total : 0;
  const segments = 32;
  return <div className="chat-meter" data-open={open}>
    <button type="button" aria-expanded={open} onClick={() => { setOpen(value => !value); setPart(null); }}>
      <svg viewBox="0 0 40 40" width="21" height="21" aria-hidden>
        {Array.from({ length: segments }, (_, index) => {
          const group = index < Math.round(ratio * segments) ? 0 : 1;
          const lit = total && part === group;
          return <g key={index} transform={`rotate(${360 * index / segments} 20 20)`}>
            <motion.line x1="20" y1="2" x2="20" strokeWidth="2.1" strokeLinecap="round"
              stroke={total ? group === 0 ? "var(--accent)" : "var(--positive)" : "var(--text-subtle)"}
              initial={reduced ? false : { opacity: 0, y2: 2 }}
              animate={{ opacity: part == null || lit ? 1 : .24, y2: lit ? 11 : open ? 7 : 9 }}
              transition={{ duration: reduced ? 0 : .18, delay: reduced ? 0 : index * .003 }} />
          </g>;
        })}
      </svg>
      {total != null ? total.toLocaleString() + " tokens" : "上下文"}<ChevronsDown size={12} />
    </button>
    <AnimatePresence>{open && <motion.div className="chat-breakdown"
      initial={reduced ? false : { opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: reduced ? "auto" : 0 }} transition={reduced ? { duration: 0 } : { type: "spring", bounce: 0, duration: .36 }}>
      {[input,output].map((value,i) => <span key={i}
        onPointerEnter={() => { if (total) setPart(i); }} onPointerLeave={() => setPart(null)}>
        {i ? "输出" : "输入"} {value?.toLocaleString() ?? "未返回"}
        {total ? <i aria-hidden><b style={{ width: (i ? 1 - ratio : ratio) * 100 + "%" }} /></i> : null}
      </span>)}
      {receipt?.cachedInputTokens != null && <span>输入中缓存命中 {receipt.cachedInputTokens.toLocaleString()}</span>}
      {receipt?.reasoningTokens != null && <span>输出中推理 {receipt.reasoningTokens.toLocaleString()}</span>}
      {history != null && <span>引用历史 {history} 轮{job.scope.historyPool!=null && job.scope.historyPool>history ? " / 可选 "+job.scope.historyPool+" 轮" : ""}</span>}
      {coverage && coverage.computed>0 && <span>核算 {coverage.computed} 条 · 附明细 {coverage.details} 条</span>}
      {actual && <span>{actual==="off"?"快速回答":"思考强度 · "+names[actual]}</span>}
      {job.scope.windowTokens && <span>上下文上限 {job.scope.windowTokens.toLocaleString()}</span>}
      {sources != null && <span>提供来源 {sources} 条</span>}
      {job.sourceSummary?.inputTruncated && <span>输入已精简</span>}
      {total!=null && <small className="chat-token-note">{receipt?.reasoningTokens==null
        ? "按供应商回执统计。输出包含结构化回答，可能含推理用量，本轮未返回分项。"
        : "按供应商回执统计。缓存与推理已包含在总数中。"}</small>}
    </motion.div>}</AnimatePresence>
  </div>;
}

export function ChatActivity({ job, answered }: { job: Activity; answered: boolean }) {
  const { reduced } = useMotionPreference();
  const pending = !answered && (job.status === "queued" || job.status === "running");
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? pending;
  const queued = Date.parse(job.queuedAt ?? "");
  const started = Date.parse(job.startedAt ?? "");
  const completed = Date.parse(job.completedAt ?? "");
  const endState = "已生成";
  if (!pending && !answered) return null;
  if (job.scope.chatMode==="local") return <small className="chat-ack">本地确认 · 0 Token</small>;
  return <div className="chat-activity">
    <button type="button" className="thought-line" aria-expanded={open} onClick={() => setExpanded(!open)}>
      {pending ? <span className="lattice" aria-hidden>{[0,1,2,7,-1,3,6,5,4].map((n,i) => <i key={i} style={{ animationDelay: (n - 8) * 108 + "ms" }} />)}</span> : <WandSparkles size={14} />}
      <span className={pending ? "thought-working" : "thought-complete"}>{pending ? job.status === "queued" ? "等待生成" : "正在生成回答" : endState}</span>
      {pending && Number.isFinite(queued) ? <Elapsed start={queued} /> : <time>{duration(queued, completed)}</time>}
      <SquareChevronDown size={13} />
    </button>
    {!pending && <Meter job={job} />}
    <AnimatePresence>{open && <motion.ol className="chat-steps"
      initial={reduced ? false : { opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: reduced ? "auto" : 0 }} transition={{ duration: reduced ? 0 : .28, ease: [.22,.76,.25,1] }}>
      <li>{job.scope.scope === "team" ? "团队范围" : "本人范围"}{job.scope.effort && ` · 思考强度${names[job.scope.effort]}`}</li>
      {Number.isFinite(started) && <li>排队 {duration(queued, started)}</li>}
      <li>{pending ? job.status === "queued" ? "已进入队列，正在等待生成…" : "正在结合授权工作事实生成回答…" : endState + " " + duration(started, completed)}</li>
    </motion.ol>}</AnimatePresence>
  </div>;
}
