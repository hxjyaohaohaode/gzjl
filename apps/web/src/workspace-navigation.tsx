import { BookMarked, FolderHeart, LibraryBig, NotebookTabs, ChartNoAxesGantt, ClipboardClock, FileOutput, Search, Milestone, Pen, Ticket, Inbox, BookCheck, BanknoteCheck, SquareFunction, ListClock, BarChart, FolderBookmark, ChartPie, UserRoundPen, Clock, SlidersVertical, MessageCircle, ScrollText, FileChartColumnIncreasing, type LucideIcon } from "lucide-react";
import { NavLink } from "react-router-dom";
import { cn } from "@workbench/ui";
import { hasGrant, hasOrganizationGrant, type Me } from "./api.js";
import { GlassRail } from "./glass-rail.js";
import { canAdminBackfill } from "@workbench/shared";

const sectionIcons: Record<string, LucideIcon> = {
  "工时审批": ClipboardClock,
  "已退回": FileOutput,
  "待复核": Search,
  "审核轨迹": Milestone,
  "管理员补录": Pen,
  "报销审批": Ticket,
  "待审批": Inbox,
  "审批记录": BookCheck,
  "本月薪资": BanknoteCheck,
  "计算依据": SquareFunction,
  "工时明细": ListClock,
  "趋势与预测": BarChart,
  "历史工资单": FolderBookmark,
  "薪资总览": ChartPie,
  "成员方案": UserRoundPen,
  "周期结算": Clock,
  "结算设置": SlidersVertical,
  "对话": MessageCircle,
  "报告历史": ScrollText,
  "新建分析": FileChartColumnIncreasing,
  "工作记忆": BookMarked,
  "个人空间": FolderHeart,
  "团队空间": LibraryBig,
  "我的工作": NotebookTabs,
  "团队变化": ChartNoAxesGantt,
};

export function WorkspaceNavigation({ label, items }: {
  label: string;
  items: Array<{ to: string; label: string; end?: boolean }>;
}) {
  return <GlassRail as="nav" aria-label={label} className="workspace-section-nav">
    {items.map((item) => {
      const Icon = sectionIcons[item.label];
      return <NavLink key={item.to.split(/[?#]/)[0]} end={item.end ?? true} to={item.to}
      className={({ isActive }) => cn("workspace-section-link", isActive && "workspace-section-link--active")}>
      {Icon && <Icon aria-hidden="true" size={19} strokeWidth={1.9} />}
      <span className="workspace-selection-label">{item.label}</span>
    </NavLink>;
    })}
  </GlassRail>;
}

export function ApprovalNavigation({ me }: { me: Me }) {
  return <WorkspaceNavigation label="审批分类" items={[
    ...(hasGrant(me, "work.review") ? [{ to: "/approvals", label: "工时审批" }] : []),
    {to:"/approvals/returned",label:"已退回"},{to:"/approvals/recheck",label:"待复核"},{to:"/approvals/trail",label:"审核轨迹"},
    ...(canAdminBackfill(me.permissions) ? [{ to: "/approvals/backfill", label: "管理员补录" }] : []),
    ...(hasOrganizationGrant(me, "payroll.settle") ? [{ to: "/approvals/reimbursements", label: "报销审批", end: false }] : []),
  ]} />;
}
