import { annual2026 } from "@workbench/shared";
import { ApiError, api, hasGrant, type Me } from "../api.js";
import type { YearInput, YearView } from "./model.js";
import { audience, sessionKey } from "./scope.js";

type Edition = Omit<YearInput, "me"> & {
  story?: Omit<YearView, "calendar"> & { sharedDay?: YearView["calendar"][number] };
  name: string;
  organizationId: string;
  membershipId: string;
  permissions: Me["permissions"];
  isOwner: boolean;
  phase: "live" | "sealed";
};

function validCutoff(value: string, year: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !value.startsWith(year + "-")) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function hasPersonalNotes(story: NonNullable<Edition["story"]>) {
  const moment = story.moment;
  return Boolean(
    story.picks?.length ||
    story.firstNote ||
    story.closing ||
    story.gain ||
    story.sharedDay?.detail ||
    (moment && ("detail" in moment || "result" in moment)),
  );
}

export async function loadYear(me: Me, chosen: number, signal: AbortSignal, scope = audience(me)) {
  if (chosen !== annual2026.year || (scope === "organization" && audience(me) !== scope))
    throw Error("报告范围无效");
  const data = await api<Edition>(`/api/annual/${chosen}?scope=${scope}`, {
    signal,
    cache: "no-store",
    timeoutMs: 8000,
    // A v1 server sends its authorised raw projection for an unknown format.
    // This keeps unsubmitted/returned counts and the current copy intact
    // across upgrades without making a second request for the same period.
    headers: { "x-yearbook-format": "story-v2" },
  });
  signal.throwIfAborted();
  const user = {
    ...me.user,
    organizationId: data.organizationId,
    membershipId: data.membershipId,
    isOwner: data.isOwner,
  };
  if (
    sessionKey(me) !== sessionKey({ user, permissions: data.permissions }) ||
    (data.story ?? data).year !== chosen ||
    (data.story ?? data).org !== (scope === "organization") ||
    (!data.story && data.summary.range.timezone !== annual2026.zone) ||
    !validCutoff((data.story ?? data).cutoff, chosen) ||
    (data.story?.pay && (data.story.org || !hasGrant(me, "payroll.view_own"))) ||
    (data.story && hasPersonalNotes(data.story) && (data.story.org || !hasGrant(me, "work.view_own"))) ||
    (data.pay && (data.org || !hasGrant(me, "payroll.view_own"))) ||
    (data.work && (data.org || !hasGrant(me, "work.view_own")))
  )
    throw new ApiError(403, "yearbook_scope_changed", "登录范围已变化");
  return {
    // Rolling upgrades can temporarily return the earlier full projection.
    ...(data.story ??
      (await import("./model.js")).makeYear({
        ...data,
        me: { ...me, user: { ...user, displayName: data.name } },
      })),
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
