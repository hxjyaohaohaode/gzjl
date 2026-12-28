import { useLayoutEffect, type ReactNode } from "react";
import { useLocation, useNavigationType, useOutlet } from "react-router-dom";
import { workspaceRouteFamily } from "./workspace-route-family.js";

// Swap the outlet atomically. An exiting route must never cover the new
// route, capture a second tap, or animate text through a transparent lens.
export function WorkspaceTransition({ render }: { render: (outlet: ReactNode) => ReactNode }) {
  const { pathname } = useLocation();
  const outlet = useOutlet();
  const navigationType = useNavigationType();
  const family = workspaceRouteFamily(pathname);
  useLayoutEffect(() => {
    if (navigationType !== "POP" && family !== "/annual") window.scrollTo({ top: 0, behavior: "instant" });
  }, [family, navigationType]);
  if (family === "/annual" || family.startsWith("/annual/")) return render(outlet);
  return <div key={family} className="fx-page-content" data-workspace={family}>{render(outlet)}</div>;
}

export function RegionTransition({ changeKey, children, className }: { changeKey: string; children: ReactNode; className?: string | undefined }) {
  return <div className="fx-region-host"><div key={changeKey} className={className}>{children}</div></div>;
}
