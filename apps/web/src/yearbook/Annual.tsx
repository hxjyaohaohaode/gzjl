import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { annual2026, annualPhase } from "@workbench/shared";
import { ApiError, type Me } from "../api.js";
import { audience, sessionKey } from "./scope.js";
import "./annual.css";

function useEdition(me: Me) {
  const client = useQueryClient();
  const [phase, setPhase] = useState<ReturnType<typeof annualPhase>>(() =>
    annualPhase(me.serverNow ?? Date.now()),
  );
  useEffect(() => {
    const local = client.getQueryState(["me"])?.dataUpdatedAt ?? Date.now();
    const offset = me.serverNow === undefined ? 0 : me.serverNow - local;
    let timer: number;
    function sync() {
      clearTimeout(timer);
      const now = Date.now() + offset;
      setPhase(annualPhase(now));
      const next = [annual2026.opens, annual2026.freeze, annual2026.closes].find((t) => t > now);
      if (next) timer = window.setTimeout(sync, Math.min(next - now + 1, 2147483647));
    }
    timer = window.setTimeout(sync, 0);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pageshow", sync);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pageshow", sync);
    };
  }, [me.serverNow, client]);
  return phase;
}
function marker(me: Me, y: number) {
  return ["year-in-review", me.user.organizationId, me.user.membershipId, y].join(":");
}
function mark(me: Me, y: number) {
  try {
    sessionStorage.setItem(marker(me, y), "1");
  } catch {
    /* Private windows still get a manual entry. */
  }
}
function Overlay({
  me,
  year,
  onExit,
  automatic = false,
  phase,
}: {
  me: Me;
  year: number;
  onExit: () => void;
  automatic?: boolean;
  phase: "live" | "sealed";
}) {
  const frame = useRef<HTMLIFrameElement>(null),
    box = useRef<HTMLDialogElement>(null);
  const [ready, setReady] = useState(false);
  const [frameFailed, setFrameFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const canSwitch = audience(me) === "organization";
  const [scope, setScope] = useState(() => audience(me));
  const leaving = useRef(false);
  const dismiss = useCallback(() => {
    if (leaving.current) return;
    const modal = box.current,
      target = document.querySelector<HTMLElement>(".annual-entry");
    if (!modal || !target || matchMedia("(prefers-reduced-motion: reduce)").matches || !modal.animate)
      return onExit();
    leaving.current = true;
    const end = target.getBoundingClientRect(),
      x = end.x + end.width / 2 - innerWidth / 2,
      y = end.y + end.height / 2 - innerHeight / 2;
    modal.classList.add("leaving");
    const animation = modal.animate(
      [
        { transform: "none", opacity: 1 },
        {
          transform: `translate3d(${x * 0.32}px,${y * 0.65}px,0) scale(.46)`,
          offset: 0.54,
          opacity: 0.95,
        },
        { transform: `translate3d(${x}px,${y}px,0) scale(.045)`, opacity: 0 },
      ],
      { duration: 400, easing: "cubic-bezier(.35,0,.27,1)", fill: "forwards" },
    );
    animation.onfinish = () => {
      onExit();
      target.animate([{ scale: "1" }, { scale: "1.13" }, { scale: "1" }], { duration: 300 });
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
    };
  }, [onExit]);
  const query = useQuery({
    queryKey: ["annual", sessionKey(me), year, scope],
    gcTime: 0,
    retry: false,
    staleTime: phase === "sealed" ? Infinity : 3000,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const { loadYear } = await import("./load.js");
      signal.throwIfAborted();
      return loadYear(me, year, signal, scope);
    },
    refetchOnWindowFocus: "always",
    refetchInterval: (q) => (q.state.data?.phase === "sealed" ? false : 15000),
    refetchIntervalInBackground: false,
  });
  // A background invitation must never take over the workspace with a
  // spinner or an error. A deliberate visit always has a visible retry path.
  const denied = query.error instanceof ApiError && [401, 403, 410].includes(query.error.status);
  const waiting = automatic && !query.data && scope === audience(me) && !attempt;
  const { refetch } = query;
  useEffect(() => {
    if (denied) onExit();
    if (phase === "sealed" && query.data?.phase === "live") void refetch();
  }, [phase, query.data?.phase, denied, onExit, refetch]);
  useEffect(() => {
    if (waiting && query.isError) onExit();
  }, [waiting, query.isError, onExit]);
  useEffect(() => {
    if (waiting || !box.current) return;
    const modal = box.current;
    if (automatic && !canInvite()) {
      onExit();
      return;
    }
    modal.showModal();
    const origin = window.location.origin;
    const receive = (e: MessageEvent) => {
      if (e.origin !== origin || !frame.current || e.source !== frame.current.contentWindow) return;
      if (e.data?.type === "annual:exit") dismiss();
      if (e.data?.type === "annual:reading") modal.classList.add("reading");
      if (e.data?.type === "annual:scope" && canSwitch) {
        setReady(false);
        setAttempt((v) => v + 1);
        setScope((current) => (current === "organization" ? "self" : "organization"));
      }
      if (e.data?.type === "annual:ready") setReady(true);
    };
    window.addEventListener("message", receive);
    return () => {
      window.removeEventListener("message", receive);
      modal.close();
    };
  }, [onExit, automatic, waiting, dismiss, canSwitch]);
  useEffect(() => {
    if (waiting || ready || query.isError) return;
    const t = window.setTimeout(() => setFrameFailed(true), 20_000);
    return () => window.clearTimeout(t);
  }, [waiting, ready, query.isError, attempt]);
  useEffect(() => {
    if (ready && query.data && !denied && !leaving.current) {
      frame.current?.contentWindow?.postMessage(
        { type: "annual:render", view: { ...query.data, canSwitch } },
        window.location.origin,
      );
      mark(me, year);
    }
  }, [query.data, denied, canSwitch, ready, year, me]);
  if (waiting || denied) return null;
  return createPortal(
    <dialog
      className="annual-screen"
      ref={box}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      aria-label={year + " 年度报告"}
    >
      {(query.isError && !query.data) || frameFailed ? (
        <section role="alert">
          <h2>这次没能取回记录</h2>
          <p>等数据连上再读，你的报告还在。</p>
          <button
            onClick={() => {
              setReady(false);
              setFrameFailed(false);
              setAttempt((v) => v + 1);
              void query.refetch();
            }}
          >
            重新读取
          </button>
          <button onClick={onExit}>先回工作台</button>
        </section>
      ) : (
        <>
          {(!query.data || !ready) && (
            <section role="status">
              正在核对这一年的记录…<button onClick={onExit}>返回</button>
            </section>
          )}
          <iframe
            key={scope}
            title={year + " 年度报告"}
            ref={frame}
            src="/yearbook/index.html"
            onLoad={() =>
              frame.current?.contentWindow?.postMessage({ type: "annual:hello" }, window.location.origin)
            }
            allow="autoplay"
          />
        </>
      )}
    </dialog>,
    document.body,
  );
}
function canInvite() {
  return (
    !document.hidden &&
    document.hasFocus() &&
    !document.querySelector('dialog[open], [aria-modal="true"], .app-utility-popover') &&
    (!document.activeElement || document.activeElement === document.body)
  );
}

export function AnnualEntry({ me, home }: { me: Me; home: boolean }) {
  const phase = useEdition(me),
    year = annual2026.year;
  const seasonal = phase !== "closed";
  const timer = useQuery<{ timer: unknown }>({ queryKey: ["timer"], enabled: false });
  const inviteKey = marker(me, year);
  const busy = !home || !!timer.data?.timer || !timer.isSuccess;
  const [shown, setShown] = useState(false);
  const interacted = useRef(false);
  const [close] = useState(() => () => setShown(false));
  useEffect(() => {
    if (!seasonal) return;
    const controller = new AbortController();
    const interrupt = () => {
      if (document.querySelector(".annual-screen[open]")) return;
      interacted.current = true;
      close();
      controller.abort();
    };
    // Listen even while the timer status or the annual records are in flight.
    for (const name of ["pointerdown", "keydown", "wheel", "touchstart", "visibilitychange"]) {
      document.addEventListener(name, interrupt, {
        capture: true,
        passive: true,
        signal: controller.signal,
      });
    }
    return () => controller.abort();
  }, [seasonal, close]);
  useEffect(() => {
    if (!seasonal || busy || interacted.current) return;
    const t = window.setTimeout(() => {
      if (interacted.current || !canInvite()) return;
      try {
        if (sessionStorage.getItem(inviteKey)) return;
      } catch {
        return;
      }
      setShown(true);
    }, 1400);
    return () => window.clearTimeout(t);
  }, [inviteKey, busy, seasonal]);
  if (!seasonal) return null;
  return (
    <>
      <Link
        className="annual-entry"
        aria-label={"打开" + year + (audience(me) === "organization" ? "团队" : "我的") + "年度报告"}
        to={"/annual/" + year}
        onClick={() => mark(me, year)}
      >
        <b aria-hidden>{year}</b>
        <em aria-hidden>年报</em>
        <span>{audience(me) === "organization" ? "团队" : "我的"}年度报告</span>
      </Link>
      {shown && !busy && (
        <Overlay automatic phase={phase} key={sessionKey(me)} me={me} year={year} onExit={close} />
      )}
    </>
  );
}
export function AnnualRoute({ me }: { me: Me }) {
  const { year: chosen } = useParams(),
    navigate = useNavigate();
  const [close] = useState(() => () => navigate("/", { replace: true }));
  const phase = useEdition(me);
  const year = annual2026.year;
  if (phase === "closed" || (chosen && chosen !== String(year))) return <Navigate to="/" replace />;
  return <Overlay key={sessionKey(me)} phase={phase} year={year} me={me} onExit={close} />;
}
