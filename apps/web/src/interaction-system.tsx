import { GlassRail } from "./glass-rail.js";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { animate } from "motion/mini";
import { useLocation } from "react-router-dom";
import { createInteractionController, type InteractionSnapshot } from "./interaction-controller.js";
import { useMotionPreference } from "./motion-preference.js";
import { workspacePage } from "./workspace-pages.js";
import { workspaceRouteFamily } from "./workspace-route-family.js";

const initial: InteractionSnapshot = { pending: 0, status: "idle", revision: 0 };
const InteractionContext = createContext(initial);
export function InteractionProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [snapshot, setSnapshot] = useState(initial);
  useMotionPreference();
  useEffect(() => createInteractionController(document.body, client, setSnapshot), [client]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (client.getQueryCache().findAll({ queryKey: ["workspace-draft"] }).some((query) => query.state.data != null)) {
        event.preventDefault(); event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [client]);
  return <InteractionContext.Provider value={snapshot}>{children}</InteractionContext.Provider>;
}

export function WorkspaceStatus() {
  const { pathname } = useLocation();
  const operation = useContext(InteractionContext);
  // Cached data stays usable during background polling. Announce only initial
  // reads so ordinary refreshes never keep the entire workspace in a busy state.
  const fetching = useIsFetching({ predicate: (query) => query.state.status === "pending" && query.queryKey[0] !== "me" && query.getObserversCount() > 0 });
  const { reduced } = useMotionPreference();
  const family = workspaceRouteFamily(pathname);
  useEffect(() => {
    document.title = `${workspacePage(pathname).title} · 时序工作台`;
  }, [pathname]);
  useEffect(() => {
    const header = document.querySelector<HTMLElement>(".app-page-header");
    if (!header || reduced) return;
    const animation = animate(header, { opacity: [0.6, 1] }, { duration: 0.22 });
    return () => animation.stop();
  }, [family, reduced]);
  const label = operation.pending ? `正在处理 ${operation.pending} 项操作`
    : operation.status === "error" ? "操作未完成，请查看页面提示"
    : operation.status === "success" ? "操作已完成"
    : fetching ? "正在更新页面数据" : "";
  return <>
    <span className="workspace-operation sr-only" role="status" aria-live="polite" aria-atomic="true">{label}</span>
    {(operation.pending > 0 || fetching > 0) && <span className="workspace-progress" aria-hidden="true" />}
  </>;
}

export function MotionSettings() {
  const { preference, reduced, setPreference } = useMotionPreference();
  return <fieldset className="motion-settings"><legend>交互动态</legend><GlassRail role="group" aria-label="交互动态" className="setting-rail">
    <button type="button" aria-pressed={preference === "full"} onClick={() => setPreference("full")}>完整响应</button>
    <button type="button" aria-pressed={preference === "reduced"} onClick={() => setPreference("reduced")}>减少动态</button>
  </GlassRail><p>{reduced ? "保留状态反馈，减少移动和过渡；同时遵循系统设置。" : "导航、操作与数据变化使用连续反馈，长时间工作也能随时调低。"}</p></fieldset>;
}
