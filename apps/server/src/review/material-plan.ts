import { randomUUID } from "node:crypto";
import type { Item } from "./evidence.js";
import { submittedGitMarkers, submittedUrls } from "./submitted-references.js";

type Submission = {
  organizationId: string;
  version: number;
  work?: { content: string; result: string };
  expense?: string | null;
  evidence: Item[];
};

// One read and one coverage entry per submitted resource. A failed link must
// never swallow a second document in the same field. Do not crawl evidence,
// future plans, blockers, project metadata, earlier submissions or chat.
export function materialPlan(input: Submission) {
  const refs = new Map<string, Item>();
  const files: Item[] = [];
  const notes: Item[] = [];
  const fresh = (): Item => ({
    organizationId: input.organizationId,
    id: randomUUID(),
    status: "available",
    visibility: "management_only",
    version: input.version,
    kind: "text",
    objectKey: null,
    sha256: null,
    sizeBytes: null,
    externalUrl: null,
    textContent: null,
  });
  const add = (item: Item) => {
    const key = item.externalUrl ?? item.textContent;
    if (key && !refs.has(key)) refs.set(key, item);
  };
  const scan = (text: string, item?: Item) => {
    const links = submittedUrls(text);
    const markers = input.work ? submittedGitMarkers(text) : [];
    let remainder = text;
    for (const link of links) {
      add({ ...fresh(), kind: "url", externalUrl: link });
      remainder = remainder.replaceAll(link, " ");
    }
    if (markers.length) {
      for (const marker of markers) add({ ...fresh(), textContent: marker });
      remainder = remainder
        .split(/\r?\n/)
        .filter((line) => !markers.includes(line.trim()))
        .join("\n");
    }
    if (item && ((!links.length && !markers.length) || /[\p{L}\p{N}]/u.test(remainder)))
      notes.push({ ...item, textContent: remainder.trim() });
  };
  for (const item of input.evidence) {
    if (item.visibility === "private") continue;
    if (item.status !== "available" || item.kind === "file") files.push(item);
    else if (item.externalUrl) add(item);
    else scan(item.textContent ?? "", item);
  }
  const body = input.work ? [input.work.content, input.work.result].join("\n") : (input.expense ?? "");
  scan(body);
  const sources = [...refs.values(), ...files, ...notes];
  return { sources, referenceCount: refs.size };
}
