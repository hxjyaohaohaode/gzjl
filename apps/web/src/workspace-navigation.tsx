import { NavLink } from "react-router-dom";
import { cn } from "@workbench/ui";
import { hasGrant, hasOrganizationGrant, type Me } from "./api.js";
import { GlassRail } from "./glass-rail.js";
import { canAdminBackfill } from "@workbench/shared";

export function WorkspaceNavigation({ label, items }: {
  label: string;
  items: Array<{ to: string; label: string; end?: boolean }>;
}) {
  return <GlassRail as="nav" aria-label={label} className="workspace-section-nav">
    {items.map((item) => <NavLink key={item.to.split(/[?#]/)[0]} end={item.end ?? true} to={item.to}
      className={({ isActive }) => cn("workspace-section-link", isActive && "workspace-section-link--active")}>
      <span className="workspace-selection-label">{item.label}</span>
    </NavLink>)}
  </GlassRail>;
}

export function ApprovalNavigation({ me }: { me: Me }) {
  return <WorkspaceNavigation label="审批分类" items={[
    ...(hasGrant(me, "work.review") ? [{ to: "/approvals", label: "工时审批" }] : []),
    ...(canAdminBackfill(me.permissions) ? [{ to: "/approvals/backfill", label: "管理员补录" }] : []),
    ...(hasOrganizationGrant(me, "payroll.settle") ? [{ to: "/approvals/reimbursements", label: "报销审批", end: false }] : []),
  ]} />;
}
