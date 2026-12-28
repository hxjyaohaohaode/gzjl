import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import { aiConversations, aiJobs, aiReports, outboxEvents } from "@workbench/db/schema";
import type { AnalyticsActor } from "../analytics/service.js";
import { aiPermissionSnapshot, canReadAiJob } from "./access.js";

// Exact social replies only. A question mark, a second clause, an instruction
// or an approval verb must always go through normal intent and permission checks.
export function acknowledgement(text: string) {
  const normalized = text.normalize("NFKC").trim().toLowerCase()
    .replace(/[。.!~～\s]+$/u, "").trim();
  if (/^(?:谢谢(?:你|啦|了)?|多谢|辛苦了|感谢|thanks?|thank you|thx|🙏️?)$/u.test(normalized)) return "不客气。";
  if (/^(?:ok(?:ay)?|ok了|好(?:的|滴|嘞|啦)?|收到(?:了)?|知道了|明白(?:了)?|了解(?:了)?|嗯嗯?|👌️?|👍️?|🆗|好的[, ]?谢谢)$/u.test(normalized)) return "收到。";
  return null;
}

/** Acknowledgements sync across clients like any other turn. They are already
 * complete and never create queue/usage rows or touch the underlying business item. */
export async function recordAcknowledgement(
  db: Database, actor: AnalyticsActor, scope: "self" | "team", conversationId: string,
  question: string, answer: string,
) {
  const { organizationId, membershipId } = actor;
  const snapshot = { scope, question, conversationId, chatMode:"local", permissionSnapshot: aiPermissionSnapshot(actor, scope) };
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${membershipId + ":" + conversationId}))`);
    const [last] = await tx.select().from(aiJobs).where(and(
      eq(aiJobs.organizationId, organizationId), eq(aiJobs.requestedBy, membershipId),
      eq(aiJobs.taskType, "assistant_chat"), gte(aiJobs.queuedAt, new Date(Date.now()-4000)),
      sql`coalesce(${aiJobs.scope}->>'conversationId','primary')=${conversationId} and coalesce(${aiJobs.scope}->>'scope','self')=${scope}`,
    )).orderBy(desc(aiJobs.queuedAt), desc(aiJobs.id)).limit(1);
    if (last?.provider === "local" && (last.scope as {question?:string}).question === question && canReadAiJob(actor,last)) return last;
    const completedAt = new Date();
    const [job] = await tx.insert(aiJobs).values({
      organizationId, requestedBy: membershipId, taskType:"assistant_chat", scope:snapshot,
      status:"completed", inputHash:randomUUID(), model:"acknowledgement", provider:"local",
      promptTemplateVersion:"local-ack-v1", maxAttempts:1, maxOutputTokens:0,
      inputTokens:0, outputTokens:0, queuedAt:completedAt, startedAt:completedAt, completedAt,
      sourceSummary:{sources:[], conversationHistory:[], chatMode:"local"},
    }).returning();
    if (!job) throw new Error("Failed to save acknowledgement");
    const structuredOutput = {title:"对话确认", summary:answer, highlights:[], risks:[], suggestions:[]};
    const [report] = await tx.insert(aiReports).values({
      aiJobId: job.id, structuredOutput, title:structuredOutput.title, summary:answer, sourceCount:0,
    }).returning({id:aiReports.id});
    await tx.insert(aiConversations).values({organizationId,membershipId,scope,key:conversationId,title:question.slice(0,64)})
      .onConflictDoUpdate({target:[aiConversations.organizationId,aiConversations.membershipId,aiConversations.scope,aiConversations.key],
        set:{updatedAt:completedAt,archivedAt:null}});
    await tx.insert(outboxEvents).values({organizationId,eventType:"ai.report.completed",entityType:"ai_job",entityId:job.id,
      entityVersion:1,payload:{jobId:job.id,reportId:report!.id}});
    return job;
  });
}
