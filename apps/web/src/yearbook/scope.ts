import { hasOrganizationGrant, type Me } from "../api.js";
import { annual2026, annualPhase } from "@workbench/shared";
import { toZonedInputValue } from "../timezone.js";

export function period(now: Date, chosen: number = annual2026.year) {
  if (chosen !== annual2026.year || annualPhase(now.getTime()) === "closed")
    throw new RangeError("年度报告未开放");
  const end = Math.min(now.getTime(), annual2026.freeze);
  return {
    year: chosen,
    from: new Date(annual2026.start).toISOString(),
    to: new Date(end).toISOString(),
    cutoff: toZonedInputValue(new Date(Math.min(end, annual2026.freeze - 1)), annual2026.zone).slice(0, 10),
    seasonal: true,
  };
}

export function audience(me: Me) {
  const org = me.user.isOwner && hasOrganizationGrant(me, "analytics.view_team");
  // AnalyticsService always grants access to self aggregates. Detail endpoints have independent grants.
  return org ? "organization" : "self";
}

export function sessionKey(me: Me) {
  return [
    me.user.organizationId,
    me.user.membershipId,
    me.user.isOwner,
    me.user.timezone,
    me.user.displayName,
    ...me.permissions.map((p) => [p.permission, p.scopeKind, p.scopeId].join("/")).sort(),
  ].join("|");
}

// localStorage is already partitioned by browser profile and exact origin
// (scheme, host and port). Keep only the seen bit here, never report data.
export function invitationKey(me: Me, year: number) {
  return ["year-in-review", me.user.organizationId, me.user.membershipId, year].join(":");
}
export function invitationSeen(key: string) {
  try {
    if (localStorage.getItem(key) === "1") return true;
    // Retain an earlier invitation seen in a tab open during the upgrade.
    if (sessionStorage.getItem(key) !== "1") return false;
    localStorage.setItem(key, "1");
    return true;
  } catch {
    return true;
  }
}
export function rememberInvitation(key: string) {
  try {
    localStorage.setItem(key, "1");
    return true;
  } catch {
    // Storage can be denied. The entry in the toolbar is always available.
    return false;
  }
}
