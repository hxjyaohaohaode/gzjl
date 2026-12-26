import { annual2026 } from "@workbench/shared";
import { api, hasGrant, type Me } from "../api.js";
import { makeYear, type YearInput } from "./model.js";
import { audience, sessionKey } from "./scope.js";

type Edition = Omit<YearInput, "me"> & {
  name: string;
  organizationId: string;
  membershipId: string;
  permissions: Me["permissions"];
  isOwner: boolean;
  phase: "live" | "sealed";
};

export async function loadYear(me: Me, chosen: number, signal: AbortSignal, scope = audience(me)) {
  if (chosen !== annual2026.year || (scope === "organization" && audience(me) !== scope))
    throw Error("报告范围无效");
  const data = await api<Edition>("/api/annual/2026?scope=" + scope, { signal, cache: "no-store" });
  signal.throwIfAborted();
  const user = {
    ...me.user,
    organizationId: data.organizationId,
    membershipId: data.membershipId,
    isOwner: data.isOwner,
  };
  if (
    sessionKey(me) !== sessionKey({ user, permissions: data.permissions }) ||
    data.year !== chosen ||
    data.org !== (scope === "organization") ||
    data.summary.range.timezone !== annual2026.zone ||
    !/^2026-\d\d-\d\d$/.test(data.cutoff) ||
    (data.pay && (data.org || !hasGrant(me, "payroll.view_own"))) ||
    (data.work && (data.org || !hasGrant(me, "work.view_own")))
  )
    throw Error("登录范围已变化");
  return {
    ...makeYear({ ...data, me: { ...me, user: { ...user, displayName: data.name } } }),
    phase: data.phase,
    expiry:
      new Intl.DateTimeFormat("zh-CN", {
        timeZone: annual2026.zone,
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(annual2026.closes) + " 截止（北京时间）",
  };
}
