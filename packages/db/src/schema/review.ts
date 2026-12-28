import { index, integer, jsonb, pgTable, text, timestamp, uuid, uniqueIndex } from "drizzle-orm/pg-core";
import { organizations, orgMemberships } from "./core.js";

const identity = () => ({
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
const member = () =>
  uuid("membership_id")
    .notNull()
    .references(() => orgMemberships.id);
const instant = (name: string) => timestamp(name, { withTimezone: true });

// Policy generations are append-only. A job can apply only under the exact generation that queued it.
export const reviewPolicies = pgTable(
  "review_policies",
  {
    ...identity(),
    membershipId: member(),
    generation: integer("generation").notNull(),
    policy: jsonb("policy").notNull(),
  },
  (t) => [uniqueIndex("review_generation").on(t.organizationId, t.generation)],
);

// Copy revisions are independent of approval generations and cannot pause in-flight reviews.
export const reviewTemplateVersions = pgTable(
  "review_template_versions",
  {
    ...identity(),
    membershipId: member(),
    scenario: text("scenario").notNull(),
    revision: integer("revision").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
  },
  (t) => [uniqueIndex("review_template_version").on(t.organizationId, t.scenario, t.revision)],
);

export const reviewCases = pgTable(
  "review_cases",
  {
    ...identity(),
    membershipId: member(),
    kind: text("kind").$type<"work_session" | "reimbursement">().notNull(),
    entityId: uuid("entity_id").notNull(),
    requestId: uuid("request_id"),
    version: integer("version").notNull(),
    generation: integer("generation").notNull(),
    round: integer("round").notNull(),
    state: text("state").notNull(),
    decision: text("decision"),
    reason: text("reason"),
    evidenceKey: text("evidence_key").notNull(),
    facts: jsonb("facts").notNull().default({}),
    findings: jsonb("findings").notNull().default([]),
    originalAt: instant("original_at").notNull(),
    deadline: instant("deadline"),
    eligibleAt: instant("eligible_at"),
    updatedAt: instant("updated_at").notNull().defaultNow(),
    lease: uuid("lease"),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    uniqueIndex("review_one_version").on(t.organizationId, t.kind, t.entityId, t.version),
    index("review_queue").on(t.state, t.updatedAt),
    index("review_ready").on(t.state, t.eligibleAt),
    index("review_member").on(t.membershipId, t.createdAt),
  ],
);

export const reviewUsage = pgTable(
  "review_usage",
  {
    ...identity(),
    caseId: uuid("case_id").references(() => reviewCases.id),
    jobId: uuid("job_id"),
    purpose: text("purpose").notNull(),
    model: text("model").notNull(),
    providerId: text("provider_id"),
    reserved: integer("reserved").notNull(),
    input: integer("input"),
    output: integer("output"),
    status: text("status").notNull(),
    elapsed: integer("elapsed"),
  },
  (t) => [index("review_cost_window").on(t.organizationId, t.createdAt)],
);

export const reviewPresence = pgTable(
  "review_presence",
  {
    ...identity(),
    membershipId: member(),
    device: uuid("device").notNull(),
    expires: instant("expires").notNull(),
  },
  (t) => [uniqueIndex("review_tab").on(t.membershipId, t.device), index("presence_expiry").on(t.expires)],
);

export const aiConversations = pgTable(
  "ai_conversations",
  {
    ...identity(),
    membershipId: member(),
    key: text("key").notNull(),
    scope: text("scope").notNull(),
    title: text("title").notNull(),
    pinnedAt: instant("pinned_at"),
    archivedAt: instant("archived_at"),
    updatedAt: instant("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ai_chat_key").on(t.organizationId, t.membershipId, t.scope, t.key)],
);

export const assistantMeetings = pgTable(
  "assistant_meetings",
  {
    ...identity(),
    membershipId: member(),
    source: text("source").notNull(),
    title: text("title").notNull(),
    startAt: instant("start_at").notNull(),
    endAt: instant("end_at").notNull(),
    minutes: text("minutes").notNull(),
    version: integer("version").notNull(),
    cancelledAt: instant("cancelled_at"),
  },
  (t) => [uniqueIndex("assistant_meeting_source").on(t.membershipId, t.source)],
);

export const evidenceReadings = pgTable(
  "evidence_readings",
  {
    ...identity(),
    key: text("key").notNull(),
    expires: instant("expires").notNull(),
    reading: jsonb("reading").notNull(),
  },
  (t) => [uniqueIndex("reading_scope").on(t.organizationId, t.key)],
);
