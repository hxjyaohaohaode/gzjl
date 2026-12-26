import { hasOrganizationGrant, type Me } from "../api.js";
import { toZonedInputValue, zonedInputToDate } from "../timezone.js";

export function annualSelection(zone: string, now: Date) {
  const today = toZonedInputValue(now, zone);
  const localYear = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return {
    today, localYear,
    year: month <= 2 ? localYear - 1 : localYear,
    seasonal: month === 1 || (month === 12 && Number(today.slice(8, 10)) >= 15),
  };
}

export function period(zone: string, now: Date, chosen?: number) {
  const { today, localYear, year: suggested, seasonal } = annualSelection(zone, now);
  const year = chosen ?? suggested;
  if (year > localYear || year < 2000 || !Number.isInteger(year))
    throw new RangeError("无效年份");
  const from = zonedInputToDate(year + "-01-01T00:00:00", zone);
  const end = zonedInputToDate(year + 1 + "-01-01T00:00:00", zone);
  const to = new Date(Math.min(end.getTime(), now.getTime()));
  const cutoff = year === localYear ? today.slice(0, 10) : year + "-12-31";
  return {
    year,
    from: from.toISOString(),
    to: to.toISOString(),
    cutoff,
    seasonal,
  };
}

export function audience(me: Me) {
  const org =
    me.user.isOwner && hasOrganizationGrant(me, "analytics.view_team");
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
    ...me.permissions
      .map((p) => [p.permission, p.scopeKind, p.scopeId].join("/"))
      .sort(),
  ].join("|");
}
