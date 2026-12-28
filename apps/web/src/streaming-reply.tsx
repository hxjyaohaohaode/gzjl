import { streamingText } from "./answer-markers.js";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

/** The regular job query remains the fallback for offline tabs, proxies that
 * buffer SSE, and older servers. Never simulate progress by typing a saved answer. */
export function StreamingReply({ jobId }: { jobId: string }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (!window.EventSource || !/^[a-f0-9-]{36}$/i.test(jobId)) return;
    const events = new EventSource("/api/ai/jobs/" + encodeURIComponent(jobId) + "/stream?format=delta");
    let buffer = "";
    events.onmessage = (message) => {
      let frame: { status: string; text?: string | null; offset?: number; delta?: string };
      try {
        frame = JSON.parse(message.data);
      } catch {
        events.close();
        setDraft("");
        return;
      }
      if (!["running", "queued"].includes(frame.status)) {
        events.close();
        if (frame.status !== "completed") setDraft("");
        for (const name of ["ai-reports", "assistant-usage", "ai-topics"])
          void client.invalidateQueries({ queryKey: [name] });
        return;
      }
      if (typeof frame.delta === "string") {
        if (buffer.length !== frame.offset) {
          events.close();
          setDraft("");
          void client.invalidateQueries({ queryKey: ["ai-reports"] });
          return;
        }
        buffer += frame.delta;
      } else buffer = frame.text ?? "";
      setDraft(streamingText(buffer));
    };
    events.onerror = () => {
      if (events.readyState === EventSource.CLOSED) setDraft("");
    };
    return () => events.close();
  }, [client, jobId]);
  return (
    <div aria-live="off" className="chat-stream">
      {draft && (
        <>
          <small>生成中 · 来源待校验</small>
          {draft}
        </>
      )}
    </div>
  );
}
