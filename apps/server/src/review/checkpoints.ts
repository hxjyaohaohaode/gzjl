import { and, eq, gt, inArray } from "drizzle-orm";
import type { Database } from "@workbench/db";
import { evidenceReadings as cache } from "@workbench/db/schema";
import { digest, type ReviewCase } from "./lifecycle.js";

// Cache only validated, bounded replies with local excerpt numbers. The raw
// attachments, credentials and final approval are not part of this cache.
// Readers re-fetch remote evidence, reconstruct the index and verify every
// reference before reuse. The second opinion is a separate namespace.
export function checkpointKey(c: Pick<ReviewCase, "organizationId" | "membershipId" | "kind" |
  "entityId" | "version" | "generation" | "evidenceKey">, modelVersion: number,
  model: string, instruction: string, content: string, part: number) {
  return digest(["review-packet-1", c.organizationId, c.membershipId, c.kind, c.entityId, c.version,
    c.generation, c.evidenceKey, modelVersion, model, instruction, part, content]);
}
export async function readCheckpoints(db: Database, organizationId: string, keys: string[]) {
  if (!keys.length) return new Map<string, string>();
  const rows = await db.select({ key: cache.key, body: cache.reading }).from(cache)
    .where(and(eq(cache.organizationId, organizationId), inArray(cache.key, keys), gt(cache.expires, new Date())));
  const valid = new Map<string, string>();
  for (const row of rows) {
    const packet = row.body as { reply?: unknown };
    if (typeof packet?.reply === "string") valid.set(row.key, packet.reply);
  }
  return valid;
}
export async function saveCheckpoint(db: Database, organizationId: string, key: string, raw: string, hours: number) {
  if (Buffer.byteLength(raw) > 65536) return;
  const expires = new Date(Date.now() + hours * 3600000);
  const reading = { reply: raw };
  await db.insert(cache).values({ organizationId, key, reading, expires })
    .onConflictDoUpdate({ target: [cache.organizationId, cache.key], set: { reading, expires } });
}
