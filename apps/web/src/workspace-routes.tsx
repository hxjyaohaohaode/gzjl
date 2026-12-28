import { lazy, Suspense } from "react";
import { LoadingBlock } from "./workspace-primitives.js";
import { ReviewCenter } from "./review-center.js";
import { AnnualRoute } from "./yearbook/Annual.js";
import { Navigate, Route, Routes } from "react-router-dom";
import type { Me } from "./api.js";
import type { RealtimeSyncStatus } from "./realtime.js";
import { AppShell } from "./shell.js";
import {
  AiPage,
  AiConfigurationPage,
  AnalyticsPage,
  ApprovalsPage,
  CalendarPage,
  HomePage,
  ImportPage,
  InvitationPage,
  LoginPage,
  NotFoundPage,
  NotificationPreferencesPage,
  OrganizationPage,
  PasswordResetPage,
  PasswordResetRequestPage,
  PayrollPage,
  PayrollManagementPanel,
  ProjectDetailPage,
  ProjectsPage,
  SecurityPage,
  SetupPage,
  TeamPage,
  VerifyContactPage,
  WorkPage,
} from "./pages.js";
import { AccessUnavailable, ApprovalWorkspace, PersonalPayrollWorkspace, PayrollHandoffPage, PayrollManagementWorkspace, ReimbursementsPage, WorkPolicyPage } from "./payroll-workspace.js";
import { hasGrant } from "./api.js";
import { hasOrganizationGrant } from "./api.js";
import { AdminWorkBackfillPage } from "./admin-work-backfill.js";

const Spaces = lazy(()=>import("./work-spaces.js"));
function SpaceRoute({me}:{me:Me}) {
  return <Suspense fallback={<LoadingBlock/>}><Spaces me={me}/></Suspense>;
}

export default function WorkspaceRoutes({me, syncStatus}: {me: Me | null; syncStatus: RealtimeSyncStatus}) {
  return (
    <Routes>
      <Route
        path="/login"
        element={me ? <Navigate replace to="/" /> : <LoginPage />}
      />
      <Route
        path="/forgot-password"
        element={
          me ? <Navigate replace to="/" /> : <PasswordResetRequestPage />
        }
      />
      <Route
        path="/reset-password"
        element={<PasswordResetPage currentSession={me} />}
      />
      <Route path="/verify-contact" element={<VerifyContactPage />} />
      <Route
        path="/setup"
        element={me ? <Navigate replace to="/" /> : <SetupPage />}
      />
      <Route
        path="/invite"
        element={<InvitationPage currentSession={me} />}
      />
      <Route
        element={
          me ? (
            <AppShell key={me.user.membershipId} me={me} syncStatus={syncStatus} />
          ) : (
            <Navigate replace to="/login" />
          )
        }
      >
        <Route index element={<HomePage me={me!} />} />
        <Route path="annual/:year?" element={<AnnualRoute me={me!} />} />
        <Route path="work" element={<WorkPage />} />
        <Route path="calendar" element={<CalendarPage />} />
        <Route path="projects" element={<ProjectsPage me={me!} />} />
        <Route
          path="projects/:projectId"
          element={<ProjectDetailPage me={me!} />}
        />
        <Route path="team" element={<TeamPage me={me!} />} />
        <Route path="analytics" element={<AnalyticsPage me={me!} />} />
        <Route path="payroll" element={<PersonalPayrollWorkspace me={me!} />}>
          <Route index element={<PayrollPage key="current" view="current" />} />
          <Route path="breakdown" element={<PayrollPage key="breakdown" view="breakdown" />} />
          <Route path="hours" element={<PayrollPage key="hours" view="hours" />} />
          <Route path="trends" element={<PayrollPage key="trends" view="trends" />} />
          <Route path="history" element={<PayrollPage key="history" view="history" />} />
        </Route>
        <Route path="payroll-management" element={<PayrollManagementWorkspace me={me!} />}>
          <Route index element={<PayrollManagementPanel me={me!} key="overview" section="overview" />} />
          <Route path="plans" element={<PayrollManagementPanel me={me!} key="plans" section="plans" />} />
          <Route path="periods" element={<PayrollManagementPanel me={me!} key="periods" section="periods" />} />
          <Route path="settings" element={<PayrollManagementPanel me={me!} key="settings" section="settings" />} />
          <Route path="runs/:runId" element={<PayrollHandoffPage me={me!} />} />
        </Route>
        <Route path="reimbursements" element={<ReimbursementsPage me={me!} />} />
        {["library","library/team","ai/memory","ai/memory/team"].map(path=>
          <Route key={path} path={path} element={<SpaceRoute me={me!}/>}/>)}
        <Route path="ai" element={<AiPage me={me!} />} />
        <Route path="ai/reports" element={<AiPage me={me!} view="reports" />} />
        <Route path="ai/reports/:reportId" element={<AiPage me={me!} view="reports" />} />
        <Route path="ai/compose" element={<AiPage me={me!} view="compose" />} />
        <Route path="ai/settings" element={me?.user.isOwner ? <AiConfigurationPage /> : <AccessUnavailable />} />
        <Route path="approvals" element={<ApprovalWorkspace me={me!} />}>
          <Route path="backfill" element={<AdminWorkBackfillPage me={me!} />} />
          <Route index element={me && hasGrant(me, "work.review") ? <ApprovalsPage /> : me && hasOrganizationGrant(me, "payroll.settle") ? <Navigate replace to="/approvals/reimbursements" /> : <AccessUnavailable />} />
          <Route path="returned" element={<ReviewCenter/>}/>
          <Route path="recheck" element={<ReviewCenter filter="manual"/>}/>
          <Route path="trail" element={<ReviewCenter filter="history"/>}/>
          <Route path="reimbursements" element={<ReimbursementsPage me={me!} reviewOnly />} />
          <Route path="reimbursements/history" element={<ReimbursementsPage me={me!} reviewOnly reviewHistory />} />
        </Route>
        <Route path="organization" element={<OrganizationPage me={me!} />} />
        <Route path="organization/work-policy" element={<WorkPolicyPage me={me!} />} />
        <Route path="security" element={<SecurityPage />} />
        <Route
          path="notification-preferences"
          element={<NotificationPreferencesPage />}
        />
        <Route path="imports" element={<ImportPage me={me!} />} />
      </Route>
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}
