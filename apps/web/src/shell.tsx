import { StreamingReply } from "./streaming-reply.js";
import { HouseHeart, Clock11, FolderGit, ChartLine, WalletMinimal, BadgeDollarSign } from "lucide-react";
import { chatRange } from "./chat-range.js";
import { ChatActivity, PromptBar } from "./chat-controls.js";
import { useChatEffort } from "./use-chat-effort.js";
import type { AiEffort } from "@workbench/shared";
import { AnimatePresence } from "motion/react";
import { FloatingPanel, SidePanel } from "./motion-surfaces.js";
import { GlassRail, GlassSidebar } from "./glass-rail.js";
import { AiFactAnswer } from "./lifecycle-workbench.js";
import { workspacePage } from "./workspace-pages.js";
import { WorkspaceTransition } from "./workspace-transition.js";
import { workspaceRouteFamily } from "./workspace-route-family.js";
import { CollectionPager, SmoothReveal } from "./reference-primitives.js";
import { pageSlice, shiftVisualDay } from "./work-visualization-model.js";
import { getOrganizationTimezone, zonedInputToDate } from "./timezone.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlarmClockCheck,
  ArrowUpRight,
  Bell,
  BellDot,
  Bot,
  BrainCircuit,
  BriefcaseBusiness,
  CalendarDays,
  ChartNoAxesCombined,
  CircleDollarSign,
  Clock3,
  Crown,
  FileCheck2,
  FileInput,
  FolderKanban,
  GalleryVerticalEnd,
  Gem,
  Home,
  LayoutGrid,
  LogOut,
  Menu,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PenLine,
  ReceiptText,
  RotateCcw,
  ScanSearch,
  SearchCheck,
  Settings,
  ShieldCheck,
  Sparkles,
  Users,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { AnnualEntry } from "./yearbook/Annual.js";
import { BrandMark } from "./brand-mark.js";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { Button, cn } from "@workbench/ui";

import {
  api,
  hasGrant,
  type Me,
} from "./api.js";
import type { RealtimeSyncStatus } from "./realtime.js";
import { AccentPicker } from "./accent-picker.js";
import { useAccountAppearance } from "./use-account-appearance.js";
import { endCurrentSession } from "./session.js";
import { readPreference, readRecentPaths, writePreference } from "./browser-preferences.js";
import { useDialogFocus } from "./dialog-focus.js";
import { WorkspaceErrorBoundary } from "./error-boundary.js";
import { hasOrganizationGrant } from "./api.js";
import { MotionSettings, WorkspaceStatus } from "./interaction-system.js";
import { reducedMotion } from "./motion-preference.js";
import { CommandPalette } from "./command-palette.js";
import { useAdaptiveTopbar } from "./use-adaptive-topbar.js";

interface NavigationItem {
  label: string;
  shortLabel: string;
  to: string;
  icon: LucideIcon;
  section: "workspace" | "management" | "personal";
  permission?: string;
  organizationPermission?: string;
  approvalEntry?: boolean;
  ownerOnly?: boolean;
}
interface NotificationItem {
  id: string;
  title: string;
  body: string;
  severity: string;
  actionUrl: string | null;
  readAt: string | null;
  createdAt: string;
}

interface PendingOwnershipTransfer {
  id: string;
  requestedAt: string;
  fromDisplayName: string;
}

type AiPageArea =
  | "home"
  | "work"
  | "calendar"
  | "projects"
  | "project"
  | "team"
  | "analytics"
  | "payroll"
  | "approvals"
  | "organization"
  | "security"
  | "notifications"
  | "imports"
  | "ai";

interface PageCopilotContext {
  area: AiPageArea;
  label: string;
  conversationId: string;
  suggestions: [string, string];
  allowTeam: boolean;
  entityId?: string;
}

interface CopilotReportRecord {
  job: {
    id: string;
    taskType: string;
    status: string;
    errorSummary: string | null;
    queuedAt?: string;
    startedAt?: string | null;
    completedAt?: string | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    sourceSummary?: { conversationHistory?: unknown[]; inputTruncated?: boolean; sources?: unknown[] };
    scope: {
      chatMode?: string;
      effort?: AiEffort;
      scope: "self" | "team";
      question?: string;
      conversationId?: string;
    };
  };
  report: { id: string; summary: string } | null;
}

const pageCopilotDefaults: Record<
  Exclude<AiPageArea, "project">,
  Omit<PageCopilotContext, "conversationId" | "entityId">
> = {
  home: {
    area: "home",
    label: "今日工作台",
    suggestions: ["今天最需要我推进的是什么？", "哪些事项有阻塞或待处理？"],
    allowTeam: true,
  },
  work: {
    area: "work",
    label: "工作记录",
    suggestions: ["总结最近的工作事实", "哪些记录还需要补充或核对？"],
    allowTeam: true,
  },
  calendar: {
    area: "calendar",
    label: "日历",
    suggestions: ["本周时间主要投入在哪里？", "日程中有哪些冲突或空档？"],
    allowTeam: true,
  },
  projects: {
    area: "projects",
    label: "项目列表",
    suggestions: ["哪些项目当前最需要关注？", "梳理项目阻塞和下一步"],
    allowTeam: true,
  },
  team: {
    area: "team",
    label: "团队动态",
    suggestions: ["总结团队最近的进展", "哪些协作事项需要跟进？"],
    allowTeam: true,
  },
  analytics: {
    area: "analytics",
    label: "数据分析",
    suggestions: ["解释当前时间范围的关键变化", "有哪些异常值得进一步核对？"],
    allowTeam: true,
  },
  payroll: {
    area: "payroll",
    label: "我的薪资",
    suggestions: ["解释我最近一期工资及状态", "哪些薪资项仍待确认？"],
    allowTeam: false,
  },
  approvals: {
    area: "approvals",
    label: "审批",
    suggestions: ["哪些审批最需要优先处理？", "归纳待审记录中的异常"],
    allowTeam: true,
  },
  organization: {
    area: "organization",
    label: "组织与人员",
    suggestions: ["组织当前有哪些协作风险？", "哪些成员状态需要跟进？"],
    allowTeam: true,
  },
  security: {
    area: "security",
    label: "账户安全",
    suggestions: ["说明当前账号可见的安全事项", "我还需要完成哪些账号操作？"],
    allowTeam: false,
  },
  notifications: {
    area: "notifications",
    label: "通知设置",
    suggestions: ["哪些工作提醒值得保留？", "按我的工作情况建议提醒重点"],
    allowTeam: false,
  },
  imports: {
    area: "imports",
    label: "导入工时",
    suggestions: ["导入前最需要核对哪些事实？", "解释当前导入数据的风险"],
    allowTeam: true,
  },
  ai: {
    area: "ai",
    label: "AI 工作洞察",
    suggestions: ["总结当前可见的关键事实", "告诉我下一步最值得分析什么"],
    allowTeam: true,
  },
};

function resolvePageCopilotContext(pathname: string): PageCopilotContext {
  if (pathname.startsWith("/payroll-management")) return {
    area: "payroll", label: "薪资管理", conversationId: "page_payroll_management",
    suggestions: ["解释当前薪资核对中需要关注的事项", "结算前需要核对哪些工作依据？"], allowTeam: true,
  };
  if (pathname.startsWith("/reimbursements")) return {
    area: "payroll", label: "我的报销", conversationId: "page_reimbursements",
    suggestions: ["报销与薪资账单是什么关系？", "报销提交前需要准备哪些凭证？"], allowTeam: false,
  };
  const projectMatch = pathname.match(/^\/projects\/([0-9a-f-]{36})(?:\/|$)/i);
  if (projectMatch?.[1]) {
    const entityId = projectMatch[1].toLowerCase();
    return {
      area: "project",
      label: "项目详情",
      conversationId: `page_project_${entityId.replaceAll("-", "")}`,
      suggestions: ["这个项目当前进展和阻塞是什么？", "下一步应优先处理哪些节点？"],
      allowTeam: true,
      entityId,
    };
  }
  const area: Exclude<AiPageArea, "project"> =
    pathname === "/"
      ? "home"
      : pathname.startsWith("/work")
        ? "work"
        : pathname.startsWith("/calendar")
          ? "calendar"
          : pathname.startsWith("/projects")
            ? "projects"
            : pathname.startsWith("/team")
              ? "team"
              : pathname.startsWith("/analytics")
                ? "analytics"
                : pathname.startsWith("/payroll")
                  ? "payroll"
                  : pathname.startsWith("/approvals")
                    ? "approvals"
                    : pathname.startsWith("/organization")
                      ? "organization"
                      : pathname.startsWith("/security")
                        ? "security"
                        : pathname.startsWith("/notification-preferences")
                          ? "notifications"
                          : pathname.startsWith("/imports")
                            ? "imports"
                            : "ai";
  return {
    ...pageCopilotDefaults[area],
    conversationId: `page_${area}`,
  };
}

const navigation: NavigationItem[] = [
  {
    label: "今日工作台",
    shortLabel: "今日",
    to: "/",
    icon: Home,
    section: "workspace",
  },
  {
    label: "工作记录",
    shortLabel: "记录",
    to: "/work",
    icon: Clock3,
    section: "workspace",
  },
  {
    label: "日历",
    shortLabel: "日历",
    to: "/calendar",
    icon: CalendarDays,
    section: "workspace",
  },
  {
    label: "项目",
    shortLabel: "项目",
    to: "/projects",
    icon: FolderKanban,
    section: "workspace",
  },
  {
    label: "团队动态",
    shortLabel: "团队",
    to: "/team",
    icon: Users,
    section: "workspace",
  },
  {
    label: "资料空间",
    shortLabel: "资料",
    to: "/library",
    icon: GalleryVerticalEnd,
    section: "workspace",
  },
  {
    label: "数据分析",
    shortLabel: "分析",
    to: "/analytics",
    icon: ChartNoAxesCombined,
    section: "workspace",
  },
  {
    label: "AI 工作洞察",
    shortLabel: "AI",
    to: "/ai",
    icon: Bot,
    section: "workspace",
  },
  {
    label: "审批",
    shortLabel: "审批",
    to: "/approvals",
    icon: FileCheck2,
    section: "management",
    approvalEntry: true,
  },
  {
    label: "薪资管理",
    shortLabel: "薪资管理",
    to: "/payroll-management",
    icon: CircleDollarSign,
    section: "management",
    organizationPermission: "payroll.configure",
  },
  {
    label: "工时提交规则",
    shortLabel: "提交规则",
    to: "/organization/work-policy",
    icon: AlarmClockCheck,
    section: "management",
    ownerOnly: true,
  },
  {
    label: "AI 模型配置",
    shortLabel: "模型配置",
    to: "/ai/settings",
    icon: BrainCircuit,
    section: "management",
    ownerOnly: true,
  },
  {
    label: "组织与人员",
    shortLabel: "组织",
    to: "/organization",
    icon: BriefcaseBusiness,
    section: "management",
    permission: "members.manage",
  },
  {
    label: "导入工时",
    shortLabel: "导入",
    to: "/imports",
    icon: FileInput,
    section: "management",
    organizationPermission: "import.scope",
  },
  {
    label: "我的薪资",
    shortLabel: "薪资",
    to: "/payroll",
    icon: Wallet,
    section: "personal",
    permission: "payroll.view_own",
  },
  {
    label: "我的报销",
    shortLabel: "报销",
    to: "/reimbursements",
    icon: ReceiptText,
    section: "personal",
    permission: "payroll.view_own",
  },
  {
    label: "账户安全",
    shortLabel: "安全",
    to: "/security",
    icon: ShieldCheck,
    section: "personal",
  },
  {
    label: "通知设置",
    shortLabel: "通知",
    to: "/notification-preferences",
    icon: BellDot,
    section: "personal",
  },
];

const sectionNames: Record<NavigationItem["section"], string> = {
  workspace: "工作空间",
  management: "管理工作",
  personal: "个人事务",
};


const syncStatusPresentation: Record<
  RealtimeSyncStatus,
  { compact: string; detailed: string; tone: "positive" | "warning" }
> = {
  offline: {
    compact: "离线",
    detailed: "离线，恢复后自动同步",
    tone: "warning",
  },
  connecting: {
    compact: "连接中",
    detailed: "正在连接同步服务",
    tone: "warning",
  },
  connected: {
    compact: "已同步",
    detailed: "数据实时同步中",
    tone: "positive",
  },
  reconnecting: {
    compact: "重连中",
    detailed: "同步中断，正在自动恢复",
    tone: "warning",
  },
};

export function AppShell({
  me,
  syncStatus,
}: {
  me: Me;
  syncStatus: RealtimeSyncStatus;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const [drawerLayout, setDrawerLayout] = useState(() => window.matchMedia("(width < 64rem)").matches);
  useEffect(() => {
    const layout = window.matchMedia("(width < 64rem)");
    const update = () => {
      setDrawerLayout(layout.matches);
      if (!layout.matches) setSidebarOpen(false);
    };
    update();
    layout.addEventListener("change", update);
    return () => layout.removeEventListener("change", update);
  }, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => readPreference("workbench-sidebar-collapsed") === "true",
  );
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const stored = Number(readPreference("workbench-sidebar-width"));
    return Number.isFinite(stored) && stored >= 224 && stored <= 420
      ? stored
      : 272;
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notificationQuery, setNotificationQuery] = useState("");
  const [notificationFrom, setNotificationFrom] = useState("");
  const [notificationTo, setNotificationTo] = useState("");
  const [notificationRead, setNotificationRead] = useState("");
  const [notificationPage, setNotificationPage] = useState(1);
  const [commandOpen, setCommandOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const openCommand = useCallback(() => {
    // Fullscreen charts own their keyboard controls. Search would be hidden
    // behind the native fullscreen layer or the viewport fallback.
    if (document.fullscreenElement || document.querySelector(".analytics-chart-expanded")) return;
    setContextOpen(false);
    setSettingsOpen(false);
    setNotificationsOpen(false);
    setCommandOpen(true);
  }, []);
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({});
  const [contextScope, setContextScope] = useState<"self" | "team">("self");
  const [online, setOnline] = useState(() => navigator.onLine);
  const { theme, accent: selectedAccent, change, failed, retry, saving } = useAccountAppearance(me);
  const [density, setDensity] = useState<"comfortable" | "compact">(() =>
    readPreference("workbench-density") === "compact" ? "compact" : "comfortable",
  );
  const queryClient = useQueryClient();
  const location = useLocation();
  const topbar = useAdaptiveTopbar(location.pathname, location.pathname === "/notification-preferences" || settingsOpen || notificationsOpen || commandOpen || contextOpen || sidebarOpen);
  const navigate = useNavigate();
  const utilityMenuRef = useRef<HTMLDivElement>(null);
  const sidebarTouchStartX = useRef<number | null>(null);
  const contextPanelRef = useRef<HTMLElement>(null);
  useDialogFocus(contextPanelRef, contextOpen);
  const contextScrollRef = useRef<HTMLDivElement>(null);
  const pageCopilot = useMemo(
    () => resolvePageCopilotContext(location.pathname),
    [location.pathname],
  );
  const contextQuestion = contextDrafts[pageCopilot.conversationId] ?? "";
  const setContextQuestion = (value: string) =>
    setContextDrafts((current) => ({
      ...current,
      [pageCopilot.conversationId]: value,
    }));
  const canAnalyzeTeam = me.permissions.some(
    (grant) =>
      grant.permission === "ai.team_analysis" &&
      grant.scopeKind === "organization",
  );
  const canUseTeamCopilot = pageCopilot.allowTeam && canAnalyzeTeam;
  const visibleNavigation = useMemo(
    () =>
      navigation.filter(
        (item) =>
          (!item.permission || hasGrant(me, item.permission)) &&
          (!item.ownerOnly || me.user.isOwner) &&
          (!item.approvalEntry || hasGrant(me, "work.review") || hasOrganizationGrant(me, "payroll.settle")) &&
          (!item.organizationPermission ||
            me.permissions.some(
              (grant) =>
                grant.permission === item.organizationPermission &&
                grant.scopeKind === "organization",
            )),
      ),
    [me],
  );
  const mobileGlyphs = new Map([
    ["/", HouseHeart], ["/work", Clock11], ["/projects", FolderGit],
    ["/analytics", ChartLine], ["/payroll", WalletMinimal], ["/payroll-management", BadgeDollarSign],
  ]);
  const mobileNavigation = ["/", "/work", "/projects", "/analytics", hasOrganizationGrant(me, "payroll.configure") ? "/payroll-management" : "/payroll"]
    .map((path) => visibleNavigation.find((item) => item.to === path))
    .filter((item): item is NavigationItem => Boolean(item));
  const logout = useMutation({
    mutationFn: () => endCurrentSession(queryClient),
    onSuccess: () => navigate("/login", { replace: true }),
    onError: () => setSidebarOpen(false),
  });
  const notifications = useQuery({
    queryKey: ["notifications"],
    queryFn: () => api<{ items: NotificationItem[] }>("/api/notifications"),
    refetchInterval: 30_000,
  });
  const notificationParams = new URLSearchParams();
  if (notificationQuery.trim()) notificationParams.set("q", notificationQuery.trim());
  if (notificationRead) notificationParams.set("read", notificationRead);
  if (notificationFrom) notificationParams.set("from", zonedInputToDate(`${notificationFrom}T00:00`, getOrganizationTimezone()).toISOString());
  if (notificationTo) notificationParams.set("to", zonedInputToDate(`${shiftVisualDay(notificationTo, 1)}T00:00`, getOrganizationTimezone()).toISOString());
  const notificationSearch = notificationParams.toString();
  const notificationRangeInvalid = Boolean(notificationFrom && notificationTo && notificationFrom > notificationTo);
  const filteredNotifications = useQuery({ queryKey: ["notifications", notificationSearch], queryFn: () => api<{ items: NotificationItem[] }>(`/api/notifications?${notificationSearch}`), enabled: notificationsOpen && Boolean(notificationSearch) && !notificationRangeInvalid });
  const notificationResults = notificationSearch ? filteredNotifications : notifications;
  const notificationItems = notificationRangeInvalid ? [] : notificationResults.data?.items ?? [];
  const pendingOwnershipTransfer = useQuery({
    queryKey: ["pending-ownership-transfer"],
    queryFn: () =>
      api<{ transfer: PendingOwnershipTransfer | null }>(
        "/api/organization/ownership-transfers/pending-for-me",
      ),
    refetchInterval: 30_000,
  });
  const copilotReports = useQuery({
    queryKey: ["ai-reports"],
    queryFn: () =>
      api<{ items: CopilotReportRecord[] }>("/api/ai/reports"),
    enabled: contextOpen,
    refetchInterval: (query) =>
      query.state.data?.items.some((item) =>
        ["queued", "running"].includes(item.job.status),
      )
        ? 5_000
        : false,
  });
  const copilotItems = (copilotReports.data?.items ?? [])
    .filter(
      (item) =>
        item.job.taskType === "assistant_chat" &&
        item.job.scope.conversationId === pageCopilot.conversationId,
    )
    .reverse();
  const copilotUpdateKey = copilotItems
    .map((item) => `${item.job.id}:${item.job.status}:${Boolean(item.report)}`)
    .join("|");
  const copilotChoice = useChatEffort(pageCopilot.conversationId, contextOpen);
  const sendCopilot = useMutation({
    mutationFn: (input: { question: string; conversationId: string }) => {
      return api("/api/ai/reports", {
        method: "POST",
        body: {
          taskType: "assistant_chat",
          ...(copilotChoice.effort ? { effort: copilotChoice.effort } : {}),
          scope: canUseTeamCopilot ? contextScope : "self",
          question: input.question.trim(),
          conversationId: input.conversationId,
          pageContext: {
            area: pageCopilot.area,
            ...(pageCopilot.entityId ? { entityId: pageCopilot.entityId } : {}),
          },
          ...chatRange(input.question),
        },
      });
    },
    onSuccess: async (_response, input) => {
      setContextDrafts((current) => current[input.conversationId] === input.question
        ? { ...current, [input.conversationId]: "" } : current);
      await queryClient.invalidateQueries({ queryKey: ["ai-reports"] });
    },
  });
  const retryCopilot = useMutation({
    mutationFn: (jobId: string) =>
      api(`/api/ai/jobs/${jobId}/retry`, { method: "POST" }),
    onSuccess: async () =>
      queryClient.invalidateQueries({ queryKey: ["ai-reports"] }),
  });
  const cancelCopilot = useMutation({
    mutationFn: (jobId: string) => api(`/api/ai/jobs/${jobId}/cancel`, { method: "POST" }),
    onSuccess: async () => queryClient.invalidateQueries({ queryKey: ["ai-reports"] }),
  });
  const copilotError =
    copilotReports.error ?? sendCopilot.error ?? retryCopilot.error ?? cancelCopilot.error;
  const updateNotification = useMutation({
    mutationFn: (action: { id: string; state: "read" | "unread" } | { state: "read-all" }) =>
      api(action.state === "read-all" ? "/api/notifications/read-all" : `/api/notifications/${action.id}/${action.state}`, { method: "POST" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
  const unreadCount =
    notifications.data?.items.filter((item) => !item.readAt).length ?? 0;
  const displayedSyncStatus = online ? syncStatus : "offline";
  const syncPresentation = syncStatusPresentation[displayedSyncStatus];
  useEffect(() => {
    document.documentElement.dataset.density = density;
    writePreference("workbench-density", density);
    return () => { delete document.documentElement.dataset.density; };
  }, [density]);
  useEffect(() => {
    const page = visibleNavigation.filter((item) => item.to === "/" ? location.pathname === "/" : location.pathname === item.to || location.pathname.startsWith(`${item.to}/`)).sort((a, b) => b.to.length - a.to.length)[0];
    if (!page) return;
    const next = [page.to, ...readRecentPaths(me.user.membershipId).filter((path) => path !== page.to)].slice(0, 5);
    writePreference(`workbench-recent:${me.user.membershipId}`, JSON.stringify(next));
  }, [location.pathname, me.user.membershipId, visibleNavigation]);
  useEffect(() => {
    writePreference(
      "workbench-sidebar-collapsed",
      String(sidebarCollapsed),
    );
  }, [sidebarCollapsed]);
  useEffect(() => {
    writePreference("workbench-sidebar-width", String(sidebarWidth));
  }, [sidebarWidth]);
  useEffect(() => {
    if (!sidebarOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [sidebarOpen]);
  useEffect(() => {
    const setStatus = () => setOnline(navigator.onLine);
    window.addEventListener("online", setStatus);
    window.addEventListener("offline", setStatus);
    return () => {
      window.removeEventListener("online", setStatus);
      window.removeEventListener("offline", setStatus);
    };
  }, []);
  useLayoutEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (document.querySelector('[data-workspace-dialog="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openCommand();
      }
      if (event.key === "Escape") {
        // Closing search also closes its mobile drawer. Restore keyboard focus
        // to the visible menu button, not the now off-screen search opener.
        if (sidebarOpen) sidebarToggle.current?.focus({ preventScroll: true });
        setCommandOpen(false);
        setSettingsOpen(false);
        setNotificationsOpen(false);
        setContextOpen(false);
        setSidebarOpen(false);
      }
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [openCommand, sidebarOpen]);
  useEffect(() => {
    if (!settingsOpen && !notificationsOpen) return;
    const closeUtilityMenus = (event: PointerEvent) => {
      if (
        utilityMenuRef.current?.contains(event.target as Node)
      )
        return;
      setSettingsOpen(false);
      setNotificationsOpen(false);
    };
    window.addEventListener("pointerdown", closeUtilityMenus);
    return () => window.removeEventListener("pointerdown", closeUtilityMenus);
  }, [notificationsOpen, settingsOpen]);
  useEffect(() => {
    if (!contextOpen) return;
    const closeContext = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        contextPanelRef.current?.contains(target) ||
        utilityMenuRef.current?.contains(target)
      )
        return;
      setContextOpen(false);
    };
    window.addEventListener("pointerdown", closeContext);
    return () => window.removeEventListener("pointerdown", closeContext);
  }, [contextOpen]);
  useEffect(() => {
    if (!contextOpen) return;
    const container = contextScrollRef.current;
    if (!container) return;
    container.scrollTo({ top: container.scrollHeight, behavior: reducedMotion() ? "instant" : "smooth" });
  }, [contextOpen, copilotUpdateKey]);
  return (
    <div
      className={cn(
        "app-shell min-h-dvh bg-[var(--canvas)] text-[var(--text)]",
        sidebarCollapsed && "app-shell--sidebar-collapsed",
      )}
      style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}
    >
      <a className="skip-link" href="#main-content">
        跳到主要内容
      </a>
      <AnimatePresence>{commandOpen ? (
        <CommandPalette
          items={visibleNavigation}
          membershipId={me.user.membershipId}
          currentPath={location.pathname}
          onAppearance={() => setSettingsOpen(true)}
          onClose={() => setCommandOpen(false)}
        />
      ) : null}</AnimatePresence>
      <aside
        aria-label="主导航"
        id="workspace-sidebar"
        aria-hidden={drawerLayout && !sidebarOpen}
        inert={drawerLayout && !sidebarOpen}
        className={cn(
          "app-sidebar fixed inset-y-0 left-0 z-40 flex w-[var(--sidebar-width)] max-w-[88vw] flex-col border-r border-[var(--border)] backdrop-blur-xl transition-[transform,width] duration-300 lg:max-w-none lg:translate-x-0",
          sidebarCollapsed && "lg:w-[76px]",
          sidebarOpen ? "translate-x-0" : "-translate-x-full",
        )}
        onTouchEnd={(event) => {
          const start = sidebarTouchStartX.current;
          const end = event.changedTouches[0]?.clientX;
          sidebarTouchStartX.current = null;
          if (start !== null && end !== undefined && start - end > 72) {
            setSidebarOpen(false);
          }
        }}
        onTouchStart={(event) => {
          sidebarTouchStartX.current = event.touches[0]?.clientX ?? null;
        }}
      >
        <div className="app-sidebar-brand flex h-[52px] items-center gap-2 px-4">
          <div className="app-brand-mark grid size-[29px] shrink-0 place-items-center rounded-[10px] bg-[var(--accent)] text-[var(--accent-foreground)]">
            <BrandMark size={19} />
          </div>
          <div className="app-sidebar-copy min-w-0">
            <p className="truncate text-[14px] font-bold tracking-[-0.035em]">
              时序 · 工作智能
            </p>
            <p className="app-brand-subtitle truncate text-[10px] font-medium">
              以事实，推进工作
            </p>
          </div>
          <Button
            aria-label="关闭导航"
            className="ml-auto lg:hidden"
            onClick={() => setSidebarOpen(false)}
            size="icon"
            variant="ghost"
          >
            <X size={20} />
          </Button>
        </div>
        <div className="px-4 pb-4">
          <button
            className="app-sidebar-search flex h-10 w-full items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-left text-xs text-[var(--text-muted)] transition"
            onClick={openCommand}
            type="button"
          >
            <ScanSearch size={16} />
            <span className="flex-1">搜索工作台</span>
            <kbd className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[10px]">
              ⌘ K
            </kbd>
          </button>
        </div>
        <GlassSidebar className="relative z-[1] flex-1 overflow-y-auto px-3 pb-4">
          {(["workspace", "management", "personal"] as const).map((section) => {
            const items = visibleNavigation.filter(
              (item) => item.section === section,
            );
            if (!items.length) return null;
            return (
              <div className="mb-5" key={section}>
                <p className="app-nav-section-label px-3 pb-2 text-[10px] font-extrabold tracking-[0.13em] uppercase">
                  {sectionNames[section]}
                </p>
                <div className="space-y-0.5">
                  {items.map((item) => {
                    const Icon = item.icon;
                    return (
                      <NavLink
                        aria-label={item.label}
                        className={({ isActive }) =>
                          cn(
                            "app-nav-link group flex min-h-10 items-center gap-3 rounded-xl px-3 text-[13px] font-semibold transition-all duration-200",
                            isActive && "app-nav-link--active",
                          )
                        }
                        end={item.to === "/" || item.to === "/organization" || (item.to === "/ai" && location.pathname.startsWith("/ai/settings"))}
                        key={item.to}
                        onClick={() => setSidebarOpen(false)}
                        title={item.label}
                        to={item.to}
                      >
                        {({ isActive }) => (
                          <>
                            <Icon
                              size={19}
                              strokeWidth={isActive ? 2.2 : 1.85}
                            />
                            <span className="app-nav-link-label">
                              {item.label}
                            </span>
                          </>
                        )}
                      </NavLink>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </GlassSidebar>
        <div className="relative z-[1] border-t border-white/10 p-3">
          <div className="app-user-card flex items-center gap-3 rounded-xl px-3 py-3">
            <div className="app-user-avatar grid size-8 place-items-center rounded-full text-xs font-bold">
              {me.user.displayName.slice(0, 1)}
            </div>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-bold">
                {me.user.displayName}
              </span>
              <span className="mt-0.5 flex items-center gap-1 text-[10px] text-[#96a0be]">
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    syncPresentation.tone === "positive"
                      ? "bg-[var(--positive)]"
                      : "bg-[var(--warning)]",
                  )}
                />
                {syncPresentation.detailed}
              </span>
            </span>
          </div>
          <Button
            className="mt-1.5 w-full justify-start text-[#aab3cc] hover:bg-white/8 hover:text-white"
            aria-label="退出登录"
            title="退出登录"
            disabled={logout.isPending}
            onClick={() => logout.mutate()}
            size="compact"
            variant="ghost"
          >
            <LogOut size={15} />
            <span className="app-logout-label">{logout.isPending ? "正在退出…" : "退出登录"}</span>
          </Button>
        </div>
        {!sidebarCollapsed ? (
          <div
            aria-label="调整侧边栏宽度"
            aria-orientation="vertical"
            aria-valuemax={420}
            aria-valuemin={224}
            aria-valuenow={sidebarWidth}
            className="app-sidebar-resize-handle"
            onKeyDown={(event) => {
              const increment = event.shiftKey ? 24 : 8;
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                setSidebarWidth((current) => Math.max(224, current - increment));
              }
              if (event.key === "ArrowRight") {
                event.preventDefault();
                setSidebarWidth((current) => Math.min(420, current + increment));
              }
              if (event.key === "Home") {
                event.preventDefault();
                setSidebarWidth(224);
              }
              if (event.key === "End") {
                event.preventDefault();
                setSidebarWidth(420);
              }
            }}
            onPointerDown={(event) => {
              const initialX = event.clientX;
              const initialWidth = sidebarWidth;
              event.currentTarget.setPointerCapture(event.pointerId);
              const resize = (moveEvent: PointerEvent) => {
                setSidebarWidth(
                  Math.min(
                    420,
                    Math.max(224, initialWidth + moveEvent.clientX - initialX),
                  ),
                );
              };
              const stopResize = () => {
                window.removeEventListener("pointermove", resize);
                window.removeEventListener("pointerup", stopResize);
                window.removeEventListener("pointercancel", stopResize);
              };
              window.addEventListener("pointermove", resize);
              window.addEventListener("pointerup", stopResize);
              window.addEventListener("pointercancel", stopResize);
            }}
            role="separator"
            tabIndex={0}
          />
        ) : null}
      </aside>
      {sidebarOpen ? (
        <button
          aria-label="关闭导航"
          className="fixed inset-0 z-30 bg-[#111629]/35 backdrop-blur-[2px] lg:hidden"
          onClick={() => setSidebarOpen(false)}
          type="button"
        />
      ) : null}
      <div
        className={cn(
          "min-h-dvh min-w-0 w-full lg:pl-[var(--sidebar-width)]",
          sidebarCollapsed && "lg:pl-[76px]",
        )}
      >
        {topbar.hidden && <div className="app-topbar-reveal" onPointerEnter={topbar.reveal} aria-hidden="true" />}
        <header className={cn("app-topbar sticky top-0 z-20 flex h-[76px] items-center gap-3 border-b border-[var(--border)] px-4 backdrop-blur-xl md:px-7", topbar.hidden && "is-auto-hidden")}>
          <Button
            aria-label="打开导航"
            ref={sidebarToggle}
            aria-controls="workspace-sidebar"
            aria-expanded={sidebarOpen}
            className="lg:hidden"
            onClick={() => setSidebarOpen(true)}
            size="icon"
            variant="ghost"
          >
            <Menu size={20} />
          </Button>
          <Button
            aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            className="hidden lg:inline-flex"
            onClick={() => setSidebarCollapsed((value) => !value)}
            size="icon"
            variant="ghost"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen size={18} />
            ) : (
              <PanelLeftClose size={18} />
            )}
          </Button>
          <div id="chat-toolbar-host" />
          <div className="app-breadcrumb hidden items-center gap-2 text-xs font-medium text-[var(--text-muted)] md:flex" aria-label="当前位置">
            <span className="grid size-7 place-items-center rounded-lg bg-[var(--surface-subtle)] text-[var(--accent-strong)]">
              <LayoutGrid size={15} />
            </span>
            <span>{sectionNames[visibleNavigation.filter((item) => location.pathname === item.to || (item.to !== "/" && location.pathname.startsWith(`${item.to}/`))).sort((a, b) => b.to.length - a.to.length)[0]?.section ?? "workspace"]}</span>
            <span aria-hidden="true" className="text-[var(--text-subtle)]">/</span>
            <strong className="text-[var(--text)]">{workspacePage(location.pathname).title}</strong>
          </div>
          <button
            className="app-topbar-search hidden h-10 max-w-md flex-1 items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-left text-xs text-[var(--text-muted)] transition md:flex"
            onClick={openCommand}
            type="button"
          >
            <SearchCheck size={16} />
            <span className="flex-1">快速打开页面</span>
            <kbd className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[10px]">
              Ctrl K
            </kbd>
          </button>
          <div
            className="relative ml-auto flex items-center gap-1.5"
            ref={utilityMenuRef}
          >
            <AnnualEntry me={me} home={location.pathname === "/"} />
            {pendingOwnershipTransfer.data?.transfer ? (
              <>
                <Button
                  aria-label="待确认组织所有权转移"
                  className="hidden sm:inline-flex"
                  onClick={() => navigate("/security")}
                  size="compact"
                  variant="secondary"
                >
                  <Crown size={15} />
                  确认 Owner
                </Button>
                <Button
                  aria-label="待确认组织所有权转移"
                  className="sm:hidden"
                  onClick={() => navigate("/security")}
                  size="icon"
                  variant="ghost"
                >
                  <Gem className="text-[var(--warning)]" size={18} />
                </Button>
              </>
            ) : null}
            <span className="hidden items-center gap-1.5 rounded-full bg-[var(--surface-subtle)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-muted)] sm:flex">
              <Zap
                size={13}
                className={
                  syncPresentation.tone === "positive"
                    ? "text-[var(--positive)]"
                    : "text-[var(--warning)]"
                }
              />
              {syncPresentation.compact}
            </span>
            <Button
              aria-label="快速记录工作"
              onClick={() => navigate("/work")}
              size="compact"
            >
              <PenLine size={15} />
              记录工作
            </Button>
            <div className="utility-buttons" role="group" aria-label="快捷工具"
              onKeyDown={event => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                const buttons = [...event.currentTarget.querySelectorAll("button")].filter(button=>button.getClientRects().length>0);
                const at = buttons.findIndex(button => button === event.target);
                const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
                  : (at + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
                event.preventDefault();
                buttons[next]?.focus();
              }}>
            <Button
              aria-expanded={contextOpen}
              aria-label="打开 AI 上下文"
              onClick={() => {
                if (!contextOpen && !canUseTeamCopilot) {
                  setContextScope("self");
                }
                setContextOpen((value) => !value);
                setNotificationsOpen(false);
                setSettingsOpen(false);
              }}
              size="icon"
              variant="ghost"
            >
              <MessagesSquare size={18} />
            </Button>
            <span className="relative">
              <Button
                aria-expanded={notificationsOpen}
                aria-label={`通知${unreadCount ? `，${unreadCount} 条未读` : ""}`}
                onClick={() => {
                  setNotificationsOpen((value) => !value);
                  setSettingsOpen(false);
                  setContextOpen(false);
                }}
                size="icon"
                variant="ghost"
              >
                <Bell size={18} />
              </Button>
              {unreadCount ? (
                <span className="absolute right-0 top-0 grid min-w-4 place-items-center rounded-full bg-[var(--danger)] px-1 text-[10px] font-bold text-[var(--danger-foreground)]">
                  {unreadCount > 99 ? "99+" : unreadCount}
                </span>
              ) : null}
            </span>
            <Button
              aria-expanded={settingsOpen}
              aria-label="外观设置"
              onClick={() => {
                setSettingsOpen((value) => !value);
                setNotificationsOpen(false);
                setContextOpen(false);
              }}
              size="icon"
              variant="ghost"
            >
              <Settings size={18} />
            </Button>
            </div>
            <AnimatePresence>{notificationsOpen ? (
              <FloatingPanel key="notifications" className="app-utility-popover fx-notification-center absolute right-0 top-12 z-50 w-[min(92vw,400px)] rounded-[18px] border border-[var(--border)] bg-[var(--surface-raised)] p-3 shadow-[var(--shadow-float)]">
                <div className="flex items-center justify-between gap-3 px-1 pb-2">
                  <p className="font-bold">通知中心</p>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-[var(--text-muted)]">
                      {notifications.isPending ? "读取中…" : notifications.isError && !notifications.data ? "未读数待确认" : `${unreadCount} 条未读`}
                    </span>
                    {unreadCount ? (
                      <Button
                        disabled={updateNotification.isPending}
                        onClick={() => updateNotification.mutate({ state: "read-all" })}
                        size="compact"
                        type="button"
                        variant="ghost"
                      >
                        {updateNotification.isPending && updateNotification.variables.state === "read-all" ? "处理中…" : "全部已读"}
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className="fx-notification-filters" aria-label="通知筛选">
                  <input type="search" aria-label="搜索通知内容" placeholder="搜索标题或通知内容" maxLength={200} value={notificationQuery} onChange={(event) => { setNotificationQuery(event.target.value); setNotificationPage(1); }} />
                  <select aria-label="通知已读状态" value={notificationRead} onChange={(event) => { setNotificationRead(event.target.value); setNotificationPage(1); }}><option value="">全部状态</option><option value="unread">未读</option><option value="read">已读</option></select>
                  <label>从<input type="date" aria-label="通知开始日期" max={notificationTo || undefined} value={notificationFrom} onChange={(event) => { setNotificationFrom(event.target.value); setNotificationPage(1); }} /></label>
                  <label>至<input type="date" aria-label="通知结束日期" min={notificationFrom || undefined} value={notificationTo} onChange={(event) => { setNotificationTo(event.target.value); setNotificationPage(1); }} /></label>
                  {notificationSearch && <button type="button" onClick={() => { setNotificationQuery(""); setNotificationFrom(""); setNotificationTo(""); setNotificationRead(""); setNotificationPage(1); }}>清除筛选</button>}
                </div>
                {notificationRangeInvalid && <p role="alert" className="fx-filter-error">结束日期不能早于开始日期。</p>}
                {updateNotification.error ? <p className="p-3 text-sm text-[var(--danger)]" role="alert">通知状态未能更新：{updateNotification.error.message} 请重试该操作。</p> : null}
                {notifications.error ? <div className="p-3 text-sm text-[var(--danger)]" role="alert">
                  <p>{notifications.error.message}{notifications.data ? " 下方保留上次读取的通知。" : ""}</p>
                  <Button className="mt-2" disabled={notifications.isFetching} onClick={() => void notifications.refetch()} variant="secondary" size="compact">重新加载通知</Button>
                </div> : null}
                {notificationResults.isPending && !notificationRangeInvalid ? (
                  <p className="p-3 text-sm text-[var(--text-muted)]" role="status">
                    正在读取通知…
                  </p>
                ) : notificationItems.length ? (
                  <div className="fx-notification-list space-y-1">
                    {pageSlice(notificationItems, notificationPage, 6).map((item) => (
                      <div
                        className={cn(
                          "fx-notification-item group relative w-full rounded-xl p-3 text-left transition hover:bg-[var(--surface-subtle)]",
                          !item.readAt && "bg-[var(--accent-soft)]",
                        )}
                        key={item.id}
                      >
                        <button
                          aria-label={`${item.title}：${item.body}`}
                          className="flex w-full gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                          onClick={() => {
                            if (!item.readAt && !updateNotification.isPending) updateNotification.mutate({ id: item.id, state: "read" });
                            if (item.actionUrl) {
                              setNotificationsOpen(false);
                              navigate(item.actionUrl);
                            }
                          }}
                          type="button"
                        >
                          <span
                            className={cn(
                              "mt-1.5 size-2 shrink-0 rounded-full",
                              item.severity === "critical"
                                ? "bg-[var(--danger)]"
                                : item.severity === "warning"
                                  ? "bg-[var(--warning)]"
                                  : "bg-[var(--accent)]",
                            )}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-semibold">
                              {item.title}
                            </span>
                            <span className="fx-notification-copy mt-1 block text-xs leading-5 text-[var(--text-muted)]">
                              {item.body}
                            </span>
                            <span className="mt-1 block text-[11px] text-[var(--text-subtle)]">
                              {new Intl.DateTimeFormat("zh-CN", {
                                month: "2-digit",
                                day: "2-digit",
                                hour: "2-digit",
                                minute: "2-digit",
                              }).format(new Date(item.createdAt))}
                            </span>
                          </span>
                        </button>
                        {item.body.length > 80 && <details className="fx-notification-detail"><summary>展开通知内容</summary><p>{item.body}</p></details>}
                        <Button
                          className="fx-notification-read mt-1 opacity-80 group-hover:opacity-100"
                          disabled={updateNotification.isPending}
                          onClick={() => {
                            updateNotification.mutate({ id: item.id, state: item.readAt ? "unread" : "read" });
                          }}
                          size="compact"
                          type="button"
                          variant="ghost"
                        >
                          {item.readAt ? "标未读" : "标已读"}
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : !notificationResults.error ? (
                  <p className="p-3 text-sm text-[var(--text-muted)]">
                    {notificationSearch ? "没有符合筛选条件的通知。" : "暂无通知。"}
                  </p>
                ) : null}
                {notificationResults.error && notificationSearch && <p role="alert" className="fx-filter-error">{notificationResults.error.message}</p>}
                <CollectionPager total={notificationItems.length} page={notificationPage} size={6} onChange={setNotificationPage} label="通知分页" />
                <p className="fx-notification-hint">按组织时区筛选，最多展示最近 100 条匹配通知。</p>
              </FloatingPanel>
            ) : null}
            {settingsOpen ? (
              <FloatingPanel key="appearance" className="app-utility-popover absolute right-0 top-12 z-50 w-[min(92vw,20rem)] rounded-[18px] border border-[var(--border)] bg-[var(--surface-raised)] p-4 shadow-[var(--shadow-float)]">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-bold">外观设置</p>
                  <span role="status" className="text-xs text-[var(--text-muted)]">
                    {failed ? <button type="button" className="text-[var(--danger)]" onClick={retry}>颜色未同步，重试</button>
                      : saving ? "正在同步…" : null}
                  </span>
                </div>
                <label className="mt-4 block text-xs font-semibold text-[var(--text-muted)]">
                  主题
                </label>
                <GlassRail role="group" className="setting-rail" aria-label="主题">
                  {(["system", "light", "dark"] as const).map((value) => (
                    <Button
                      key={value}
                      aria-pressed={theme === value}
                      onClick={() => change({ theme: value })}
                      size="compact"
                      variant={theme === value ? "primary" : "secondary"}
                    >
                      {value === "system"
                        ? "跟随系统"
                        : value === "light"
                          ? "浅色"
                          : "深色"}
                    </Button>
                  ))}
                </GlassRail>
                <p className="mt-3 text-xs font-semibold text-[var(--text-muted)]">信息密度</p>
                <GlassRail role="group" className="setting-rail" aria-label="信息密度">
                  {(["comfortable", "compact"] as const).map((value) => (
                    <Button key={value} aria-pressed={density === value} onClick={() => setDensity(value)} size="compact" variant={density === value ? "primary" : "secondary"}>
                      {value === "comfortable" ? "舒适" : "紧凑"}
                    </Button>
                  ))}
                </GlassRail>
                <MotionSettings />
                <div className="mt-4">
                  <p className="text-xs font-semibold text-[var(--text-muted)]">
                    强调色
                  </p>
                  <div className="mt-3">
                    <AccentPicker
                      onChange={(accent) => change({ accent })}
                      value={selectedAccent}
                    />
                  </div>
                </div>
              </FloatingPanel>
            ) : null}</AnimatePresence>
          </div>
          <WorkspaceStatus />
        </header>
        <main
          className="app-main w-full px-3 py-4 md:px-6 md:py-5 xl:px-7"
          id="main-content"
        >
          {logout.error ? <div className="mb-4 rounded-xl bg-[var(--danger-soft)] p-4 text-sm text-[var(--danger)]" role="alert">
            <p>{logout.error.message}</p>
            <Button className="mt-2" disabled={logout.isPending} onClick={() => logout.mutate()} variant="secondary" size="compact">重试退出</Button>
          </div> : null}
          <WorkspaceTransition render={(outlet) => <WorkspaceErrorBoundary key={workspaceRouteFamily(location.pathname)}>{outlet}</WorkspaceErrorBoundary>} />
        </main>
      </div>
      {contextOpen ? (
        <button
          aria-label="关闭 AI 上下文"
          className="app-context-backdrop fixed inset-0 z-40"
          onClick={() => setContextOpen(false)}
          type="button"
        />
      ) : null}
      <AnimatePresence>{contextOpen ? (
        <SidePanel
          aria-label="AI 上下文面板"
          className="app-context-panel fixed inset-x-0 bottom-0 top-[4.75rem] z-50 overflow-y-auto p-5 lg:inset-y-0 lg:left-auto lg:top-[76px] lg:w-[340px]"
          panelRef={contextPanelRef}
          role="dialog"
          aria-modal="true"
          tabIndex={-1}
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="app-section-label text-[var(--accent-strong)]">
                页面 Copilot
              </p>
              <h2 className="mt-2 text-lg font-extrabold tracking-[-0.035em]">
                {pageCopilot.label}
              </h2>
            </div>
            <Button
              aria-label="关闭 AI 上下文"
              onClick={() => setContextOpen(false)}
              size="compact"
              variant="ghost"
            >
              <PanelRightClose size={16} />
            </Button>
          </div>
          <div className="fx-copilot-body mt-5 flex flex-col">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-[var(--text-muted)]">
                仅使用当前授权事实
              </span>
              {canUseTeamCopilot ? (
                <select
                  aria-label="页面 AI 分析范围"
                  className="rounded-lg bg-[var(--surface-subtle)] px-2 py-1.5 text-xs font-semibold outline-none"
                  onChange={(event) =>
                    setContextScope(event.target.value as "self" | "team")
                  }
                  value={contextScope}
                >
                  <option value="self">本人</option>
                  <option value="team">团队</option>
                </select>
              ) : (
                <span className="rounded-full bg-[var(--surface-subtle)] px-2.5 py-1 text-xs font-semibold">
                  本人
                </span>
              )}
            </div>
            <div
              aria-live="polite"
              className="fx-copilot-transcript mt-4 flex-1 space-y-3 overflow-y-auto pr-1"
              ref={contextScrollRef}
            >
              {copilotReports.isPending ? (
                <p className="py-8 text-center text-sm text-[var(--text-muted)]">
                  正在读取对话…
                </p>
              ) : copilotItems.length ? (
                copilotItems.map((item) => (
                  <div className="space-y-2" key={item.job.id}>
                    <div className="ml-auto max-w-[92%] rounded-2xl rounded-br-md bg-[var(--accent)] px-3 py-2.5 text-sm leading-6 text-[var(--accent-foreground)]">
                      {item.job.scope.question || "页面分析"}
                    </div>
                    <div className="max-w-[94%] rounded-2xl rounded-bl-md bg-[var(--surface-subtle)] px-3 py-2.5 text-sm leading-6">
                      <ChatActivity key={item.job.status} job={item.job} answered={!!item.report} />
                      {!item.report && ["running", "queued"].includes(item.job.status) && <StreamingReply jobId={item.job.id}/> }
                      {(item.report ? item.job.scope.chatMode==="local" ? <span>{item.report.summary}</span> : <AiFactAnswer reportId={item.report.id} text={item.report.summary} conversationId={pageCopilot.conversationId} scope={contextScope} /> : null) ??
                        (item.job.status === "failed"
                          ? item.job.errorSummary || "本次回答生成失败。"
                          : item.job.status === "cancelled"
                            ? "本次对话已取消。"
                            : null)}
                      {!item.report &&
                      ["queued", "running"].includes(item.job.status) ? (
                        <Button className="mt-2" disabled={cancelCopilot.isPending} onClick={() => cancelCopilot.mutate(item.job.id)} size="compact" variant="secondary">取消生成</Button>
                      ) : null}
                      {!item.report &&
                      ["failed", "cancelled"].includes(item.job.status) ? (
                        <button
                          className="mt-2 flex items-center gap-1 text-xs font-bold text-[var(--accent-strong)]"
                          disabled={retryCopilot.isPending}
                          onClick={() => retryCopilot.mutate(item.job.id)}
                          type="button"
                        >
                          <RotateCcw size={13} />
                          重试
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))
              ) : (
                <div className="py-5 text-center">
                  <div className="mx-auto grid size-10 place-items-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-strong)]">
                    <Sparkles size={19} />
                  </div>
                  <p className="mt-3 text-sm text-[var(--text-muted)]">
                    直接询问当前页面中的工作事实。
                  </p>
                </div>
              )}
            </div>
            <SmoothReveal show={!contextQuestion} className="fx-ai-actions mt-4" label="页面快捷提问">
              {pageCopilot.suggestions.map((suggestion) => (
                <button
                  className="rounded-lg bg-[var(--surface-subtle)] px-2.5 py-2 text-left text-xs font-semibold transition hover:bg-[var(--accent-soft)]"
                  disabled={sendCopilot.isPending}
                  key={suggestion}
                  onClick={() => sendCopilot.mutate({ question: suggestion, conversationId: pageCopilot.conversationId })}
                  type="button"
                >
                  {suggestion}
                </button>
              ))}
            </SmoothReveal>
            <form
              className="mt-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (contextQuestion.trim().length && !sendCopilot.isPending) sendCopilot.mutate({ question: contextQuestion, conversationId: pageCopilot.conversationId });
              }}
            >
              <PromptBar label="向页面 AI 提问" question={contextQuestion} onChange={setContextQuestion}
                choice={copilotChoice} conversationId={pageCopilot.conversationId} delivery={sendCopilot}
                placeholder="询问本页进展或下一步" />
            </form>
            {copilotError ? (
              <div className="mt-3 text-sm leading-6 text-[var(--danger)]" role="alert">
                {copilotError instanceof Error
                  ? copilotError.message
                  : "页面 AI 暂时不可用。"}
                {copilotReports.error ? <Button className="mt-2" variant="secondary" size="compact" disabled={copilotReports.isFetching} onClick={() => void copilotReports.refetch()}>重新加载对话</Button> : null}
              </div>
            ) : null}
            <button
              className="mt-4 flex items-center justify-center gap-1 text-xs font-bold text-[var(--accent-strong)]"
              onClick={() => {
                const params = new URLSearchParams({
                  conversation: pageCopilot.conversationId,
                  area: pageCopilot.area,
                  ...(pageCopilot.entityId
                    ? { entity: pageCopilot.entityId }
                    : {}),
                });
                params.set("scope", canUseTeamCopilot ? contextScope : "self");
                navigate(`/ai?${params.toString()}`);
                setContextOpen(false);
              }}
              type="button"
            >
              在 AI 工作洞察中继续
              <ArrowUpRight size={13} />
            </button>
          </div>
        </SidePanel>
      ) : null}</AnimatePresence>
      <GlassRail as="nav"
        aria-label="移动端主导航"
        className="app-mobile-nav fixed z-20 grid lg:hidden"
        style={{
          gridTemplateColumns: `repeat(${mobileNavigation.length}, minmax(0, 1fr))`,
        }}
      >
        {mobileNavigation.map((item) => {
          const Icon = mobileGlyphs.get(item.to) ?? item.icon;
          return (
            <NavLink
              className={({ isActive }) =>
                cn(
                  "relative flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold",
                  isActive
                    ? "text-[var(--accent-strong)]"
                    : "text-[var(--text-muted)]",
                )
              }
              end={item.to === "/"}
              key={item.to}
              to={item.to}
            >
              {({ isActive }) => (
                <>
                  <span className="grid place-items-center">
                    <Icon size={23} strokeWidth={isActive ? 2.25 : 1.85} />
                  </span>
                  <span>{item.shortLabel}</span>
                </>
              )}
            </NavLink>
          );
        })}
      </GlassRail>
    </div>
  );
}
