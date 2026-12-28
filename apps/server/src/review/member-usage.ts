type Job = { task: string; scope: unknown; input: number | null; output: number | null; local: string };

export function memberUsage(jobs: Job[], today: string, year: string) {
  const stats = (prefix: string, span: number, field: number, start: number) => {
    const counts = new Map<string, number>();
    const conversations = new Set<string>();
    const bins = Array.from({ length: span }, (_, i) => ({ label: i + start, input: 0, output: 0, count: 0 }));
    let input = 0,
      output = 0,
      unknown = 0,
      count = 0;
    for (const job of jobs) {
      if (!job.local.startsWith(prefix)) continue;
      const bin = bins[Number(job.local.slice(field, field + 2)) - start];
      if (!bin) continue;
      if (job.input == null || job.output == null) unknown++;
      input += job.input ?? 0;
      output += job.output ?? 0;
      count++;
      bin.input += job.input ?? 0;
      bin.output += job.output ?? 0;
      bin.count++;
      counts.set(job.task, (counts.get(job.task) ?? 0) + 1);
      if (job.task === "assistant_chat") {
        const scope = job.scope as { scope?: string; conversationId?: string } | null;
        conversations.add(JSON.stringify([scope?.scope, scope?.conversationId ?? "primary"]));
      }
    }
    return {
      input,
      output,
      unknown,
      count,
      chats: conversations.size,
      favorite: [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null,
      bins,
    };
  };
  const days = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 0)).getUTCDate();
  return {
    today: stats(today, 24, 11, 0),
    month: stats(today.slice(0, 7), days, 8, 1),
    year: stats(year, 12, 5, 1),
  };
}
