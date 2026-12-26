import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import type { Me } from "../api.js";
import { annualSelection, audience, period, sessionKey } from "./scope.js";
import "./annual.css";

function marker(me: Me, y: number) {
  return [
    "year-in-review",
    me.user.organizationId,
    me.user.membershipId,
    y,
  ].join(":");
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
}: {
  me: Me;
  year: number;
  onExit: () => void;
  automatic?: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null),
    box = useRef<HTMLDialogElement>(null);
  const [ready, setReady] = useState(false);
  const [frameFailed, setFrameFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const query = useQuery({
    queryKey: ["annual", sessionKey(me), year],
    gcTime: 0,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const { loadYear } = await import("./load.js");
      signal.throwIfAborted();
      return loadYear(me, year, signal);
    },
    refetchOnWindowFocus: "always",
    refetchInterval: 120_000,
    refetchIntervalInBackground: false,
  });
  // A background invitation must never take over the workspace with a
  // spinner or an error. A deliberate visit always has a visible retry path.
  const waiting = automatic && !query.data;
  useEffect(() => {
    if (waiting && query.isError) onExit();
  }, [waiting, query.isError, onExit]);
  useEffect(() => {
    if (waiting) return;
    const modal = box.current!;
    if (automatic && !canInvite()) {
      onExit();
      return;
    }
    modal.showModal();
    const origin = window.location.origin;
    const receive = (e: MessageEvent) => {
      if (
        e.origin !== origin ||
        !frame.current ||
        e.source !== frame.current.contentWindow
      )
        return;
      if (e.data?.type === "annual:exit") onExit();
      if (e.data?.type === "annual:ready") setReady(true);
    };
    window.addEventListener("message", receive);
    return () => {
      window.removeEventListener("message", receive);
      modal.close();
    };
  }, [onExit, automatic, waiting]);
  useEffect(() => {
    if (waiting || ready || query.isError) return;
    const t = window.setTimeout(() => setFrameFailed(true), 20_000);
    return () => window.clearTimeout(t);
  }, [waiting, ready, query.isError, attempt]);
  useEffect(() => {
    if (ready && query.data && !query.isError) {
      frame.current?.contentWindow?.postMessage(
        { type: "annual:render", view: query.data },
        window.location.origin,
      );
      mark(me, year);
    }
  }, [query.data, query.isError, ready, year, me]);
  if (waiting) return null;
  return createPortal(
    <dialog
      className="annual-screen"
      ref={box}
      onCancel={onExit}
      aria-label={year + " 年度报告"}
    >
      {query.isError || frameFailed ? (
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
            title={year + " 年度报告"}
            ref={frame}
            src="/yearbook/index.html"
            onLoad={() =>
              frame.current?.contentWindow?.postMessage(
                { type: "annual:hello" },
                window.location.origin,
              )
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
  return !document.hidden && document.hasFocus() &&
    !document.querySelector('dialog[open], [aria-modal="true"], .app-utility-popover') &&
    (!document.activeElement || document.activeElement === document.body);
}

export function AnnualEntry({ me, busy = false }: { me: Me; busy?: boolean }) {
  const { seasonal, year } = annualSelection(me.user.timezone, new Date());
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
      document.addEventListener(name, interrupt, { capture: true, passive: true, signal: controller.signal });
    }
    return () => controller.abort();
  }, [seasonal, close]);
  useEffect(() => {
    if (!seasonal || busy || interacted.current) return;
    const t = window.setTimeout(() => {
      if (interacted.current || !canInvite()) return;
      try {
        if (sessionStorage.getItem(marker(me, year))) return;
      } catch {
        return;
      }
      mark(me, year);
      setShown(true);
    }, 3_000);
    return () => window.clearTimeout(t);
  }, [me, busy, seasonal, year]);
  return (
    <>
      <Link
        className="annual-entry"
        to={"/annual/" + year}
        onClick={() => mark(me, year)}
      >
        <b>{year}</b>
        <span>
          打开{audience(me) === "organization" ? "团队" : "我的"}年度报告
        </span>
        <span aria-hidden>↗</span>
      </Link>
      {shown && !busy && (
        <Overlay automatic key={sessionKey(me)} me={me} year={year} onExit={close} />
      )}
    </>
  );
}
export function AnnualRoute({ me }: { me: Me }) {
  const { year: chosen } = useParams(),
    navigate = useNavigate();
  const [close] = useState(() => () => navigate("/", { replace: true }));
  let year = Number(chosen);
  try {
    year = period(me.user.timezone, new Date(), chosen ? year : undefined).year;
  } catch {
    return <Navigate to="/" replace />;
  }
  return (
    <Overlay
      key={sessionKey(me) + ":" + year}
      year={year}
      me={me}
      onExit={close}
    />
  );
}
