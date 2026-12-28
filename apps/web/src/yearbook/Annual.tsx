import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { annual2026, annualPhase } from "@workbench/shared";
import { ApiError, type Me } from "../api.js";
import { audience, sessionKey, invitationKey, invitationSeen, rememberInvitation } from "./scope.js";
import { loadYear } from "./load.js";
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
  const inviteKey = invitationKey(me, year);
  const client = useQueryClient();
  const frame = useRef<HTMLIFrameElement>(null),
    box = useRef<HTMLDialogElement>(null);
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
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
    modal.classList.add("leaving");
    const animation = modal.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 145,
      easing: "ease-in",
      fill: "forwards",
    });
    animation.onfinish = () => {
      onExit();
      target.animate([{ scale: "1" }, { scale: "1.13" }, { scale: "1" }], { duration: 300 });
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
    };
  }, [onExit]);
  const query = useQuery({
    queryKey: ["annual", sessionKey(me), year, scope],
    gcTime: 45000,
    retry: (n, error) => n < 1 && !(error instanceof ApiError && error.status < 500),
    retryDelay: 280,
    staleTime: phase === "sealed" ? Infinity : 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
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
    if (denied) {
      onExit();
      if (query.error instanceof ApiError && query.error.status === 403)
        void client.invalidateQueries({ queryKey: ["me"], exact: true });
      return;
    }
    if (phase === "sealed" && query.data?.phase === "live") void refetch();
  }, [phase, query.data?.phase, denied, onExit, refetch, client, query.error]);
  useEffect(() => {
    if (waiting && query.isError) onExit();
  }, [waiting, query.isError, onExit]);
  useEffect(() => {
    if (waiting || !box.current) return;
    const modal = box.current;
    let disposed = false;
    const invite = () => {
      if (disposed) return;
      if (!canInvite() || invitationSeen(inviteKey) || !rememberInvitation(inviteKey)) {
        onExit();
        return;
      }
      modal.showModal();
    };
    if (!automatic) modal.showModal();
    else if (navigator.locks) {
      // A tab opened at the same instant must see the first tab's claim.
      void navigator.locks.request(inviteKey, invite).catch(() => {
        if (!disposed) onExit();
      });
    } else queueMicrotask(invite);
    const origin = window.location.origin;
    const receive = (e: MessageEvent) => {
      if (e.origin !== origin || !frame.current || e.source !== frame.current.contentWindow) return;
      if (e.data?.type === "annual:exit") dismiss();
      if (e.data?.type === "annual:reading") modal.classList.add("reading");
      if (e.data?.type === "annual:scope" && canSwitch) {
        setAttempt((v) => v + 1);
        setScope((current) => (current === "organization" ? "self" : "organization"));
      }
      if (e.data?.type === "annual:ready") setReady(true);
    };
    window.addEventListener("message", receive);
    return () => {
      disposed = true;
      window.removeEventListener("message", receive);
      modal.close();
    };
  }, [onExit, automatic, waiting, dismiss, canSwitch, inviteKey]);
  useEffect(() => {
    if (waiting || ready || query.isError) return;
    const t = window.setTimeout(() => setFrameFailed(true), 12000);
    return () => window.clearTimeout(t);
  }, [waiting, ready, query.isError, attempt]);
  useEffect(() => {
    if (ready && query.data && !denied && !leaving.current) {
      frame.current?.contentWindow?.postMessage(
        { type: "annual:render", view: { ...query.data, canSwitch } },
        window.location.origin,
      );
      if (!automatic) rememberInvitation(inviteKey);
    }
  }, [query.data, denied, canSwitch, ready, automatic, inviteKey]);
  const loading = !query.data || !ready;
  useEffect(() => {
    if (!loading || waiting) return;
    const timer = window.setTimeout(() => setSlow(true), 600);
    return () => {
      window.clearTimeout(timer);
      setSlow(false);
    };
  }, [loading, waiting]);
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
          <h2>年报暂时无法打开</h2>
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
          {slow && loading && (
            <div className="annual-wait" role="status" aria-label="正在打开年报">
              <span>{year}</span>
              <button onClick={onExit} aria-label="关闭年报">
                ×
              </button>
            </div>
          )}
          <iframe
            key={frameFailed ? "failed" : "viewer"}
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

// Only observe the timer owned by Home/Work. A second useQuery with skipToken
// replaces its fetcher on invalidation and can make active timer controls disappear.
function useIdleHomeTimer(enabled: boolean) {
  const client = useQueryClient();
  const subscribe = useCallback((notify: () => void) => {
    if (!enabled) return () => undefined;
    return client.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey.length === 1 && query.queryKey[0] === "timer") notify();
    });
  }, [client, enabled]);
  return useSyncExternalStore(subscribe, () => {
    if (!enabled) return false;
    const state = client.getQueryState<{ timer: unknown }>(["timer"]);
    return state?.status === "success" && state.data?.timer === null;
  }, () => false);
}

export function AnnualEntry({ me, home }: { me: Me; home: boolean }) {
  const phase = useEdition(me),
    year = annual2026.year;
  const seasonal = phase !== "closed";
  const client = useQueryClient();
  const key = sessionKey(me);
  // Only the overlay should fetch private data. Keep ordinary workspace visits
  // and background account refreshes free of annual requests.
  useEffect(
    () => () => {
      client.removeQueries({ queryKey: ["annual", key], type: "inactive" });
    },
    [key, client, seasonal],
  );
  const inviteKey = invitationKey(me, year);
  const busy = !useIdleHomeTimer(home && seasonal);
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
      if (invitationSeen(inviteKey)) return;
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
      >
        <i className="annual-sparks" aria-hidden>
          <i />
          <i />
          <i />
        </i>
        <b aria-hidden>
          {String(year)
            .split("")
            .map((digit, index) => (
              <svg key={index} viewBox="0 0 92 110">
                <use href={"/yearbook/media/ink.svg#n" + digit} />
              </svg>
            ))}
        </b>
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
