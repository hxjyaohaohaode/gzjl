import type { FactSource } from "@workbench/shared";
import type { WorkHistory } from "./work-history.js";

type Person = WorkHistory["people"][number];
type Anchor = Person["latest"];
const bytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
const names = (topics: Person["recentTopics"]) => topics.map((t) => t.name);
const compact = (row: Anchor | Person["related"][number]) => ({
  id: row.id,
  date: row.date,
  project: row.project || undefined,
  node: row.node || undefined,
  type: row.type || undefined,
  work: row.content,
  result: row.result,
  correction: row.correction,
  ...("match" in row ? { match: row.match, terms: row.words.slice(0,3) } : {}),
});

// Pack a person with their reference in one operation. A clipped example or
// an out-of-window anchor must never be counted in the selected report totals.
export function chatBackground(history: WorkHistory, maxBytes: number, question = "") {
  const sources: FactSource[] = [];
  const selected = new Set<string>();
  const people: Record<string, unknown>[] = [];
  const timeline: Record<string, unknown>[] = [];
  const context = {
    through: history.through,
    windowDays: history.windowDays,
    records: history.records,
    members: history.people.length,
    excluded: history.excluded,
    partial: false,
    people,
    timeline,
  };
  const add = (
    row: Anchor,
    label: string,
    target: Record<string, unknown>[],
    value: Record<string, unknown>,
  ) => {
    const source = {
      entityType: "work_session",
      entityId: row.id,
      entityVersion: String(row.version),
      label: `历史 · ${row.date} · ${label}`,
    };
    if (bytes([context, sources]) + bytes([value, source]) + 8 > maxBytes) {
      context.partial = true;
      return false;
    }
    target.push(value);
    if (!selected.has(row.id)) sources.push(source);
    selected.add(row.id);
    return true;
  };
  const order = history.people
    .slice()
    .sort(
      (a, b) =>
        Number(question.includes(b.name)) - Number(question.includes(a.name)) ||
        Number(!!b.related.length) - Number(!!a.related.length),
    );
  const details: Array<{ person: Person; examples: Record<string, unknown>[] }> = [];
  for (const person of order) {
    const { name, role, usual, recent, daily, recentTopics, earlierTopics, latest, related } = person;
    const startHours = person.startsByHour
      .map((count, hour) => ({ hour, count }))
      .filter((v) => v.count)
      .sort((a, b) => b.count - a.count)
      .slice(0, 3);
    const examples: Record<string, unknown>[] = [];
    const lead = related[0] ?? latest;
    const base = {
      name,
      role,
      from: person.from,
      to: person.to,
      usual,
      activeDays: daily.active,
      recentTopics: names(recentTopics),
      earlierTopics: names(earlierTopics),
      example: compact(lead),
      examples,
    };
    const weekdayHours = person.weekdays.map((d) => (d.active >= 4 ? d.medianSeconds : null));
    const full = {
      ...base,
      recent28: recent,
      daily,
      mondayToSundayMedianSeconds:
        usual.sufficient && weekdayHours.some((v) => v !== null) ? weekdayHours : undefined,
      topStartHours: usual.sufficient ? startHours : [],
      correctionCount: person.correctionCount,
      latestBlocker: lead === latest ? latest.blockers : undefined,
      latestPlan: lead === latest ? latest.nextStep : undefined,
    };
    const choice = bytes(full) + 260 <= maxBytes / Math.max(1, order.length) ? full : base;
    if (add(lead, name, people, choice)) details.push({ person, examples });
  }
  // Reserve a cross-month comparison for the topic before adding unrelated
  // monthly examples. A cited row must remain attached to the right person.
  for (const {person, examples} of details) {
    const comparison = person.related.find(v => v.date.slice(0,7) !== person.related[0]?.date.slice(0,7));
    if (comparison && !selected.has(comparison.id)) add(comparison,person.name,examples,compact(comparison));
  }
  // Monthly change is based on recorded activity, not headcount or a claim
  // that a project has been shipped. Keep old months even after large bursts.
  for (const m of history.months)
    add(m.example, m.month, timeline, {
      month: m.month,
      records: m.records,
      activeMembers: m.members,
      topics: names(m.topics),
      example: compact(m.example),
    });
  for (const { person, examples } of details) {
    for (const ref of [person.latest, ...person.related, ...person.corrections]) {
      if (!selected.has(ref.id))
        add(ref, person.name, examples, { ...compact(ref), blocker: ref.blockers, plan: ref.nextStep });
    }
  }
  return sources.length ? { context, sources } : null;
}

export function reviewBackground(history: WorkHistory, budget: number) {
  const person = history.people[0];
  if (!person) return null;
  const {
    usual,
    role,
    latest,
    recentTopics,
    earlierTopics,
    changedNode,
    possibleRework,
    related,
    corrections,
  } = person;
  const summary = {
    from: person.from,
    to: person.to,
    records: usual.records,
    locked: person.locked,
    excluded: history.excluded,
    sufficient: usual.sufficient,
    medianSeconds: usual.medianSeconds,
    role,
    changedNode,
    possibleRework,
    nodeHistory: person.nodeHistory,
    recentTopics: names(recentTopics),
    earlierTopics: names(earlierTopics),
    previousCorrections: person.correctionCount,
  };
  const examples: ReturnType<typeof compact>[] = [];
  const context = { ...summary, examples };
  const included = new Set<string>();
  for (const ref of [related[0], latest, ...related.slice(1), ...corrections]) {
    if (!ref || included.has(ref.id)) continue;
    const value = compact(ref);
    if (bytes(context) + bytes(value) + 3 > budget) continue;
    included.add(ref.id);
    examples.push(value);
  }
  return bytes(context) <= budget ? context : null;
}
