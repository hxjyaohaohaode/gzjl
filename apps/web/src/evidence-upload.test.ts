/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { completeEvidenceUpload, putEvidenceFile } from "./evidence-upload.js";
import { resetCsrfToken } from "./api.js";

afterEach(() => { resetCsrfToken(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("upload transport", () => {
  const target = {
    attachment: { id: "proof-1", version: 2 },
    uploadUrl: "https://storage.example.test/proof",
    requiredHeaders: { "content-type": "application/octet-stream" },
    supportsRelay: true,
  };
  const file = new File(["receipt"], "凭证.txt", { type: "text/plain" });

  it("resumes from committed bytes after a lost ack and retries publication without resending data", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ offset: 0 }))
      .mockResolvedValueOnce(json({ csrfToken: "test" }))
      .mockRejectedValueOnce(new TypeError("connection lost"))
      .mockResolvedValueOnce(json({ offset: 4 }))
      .mockResolvedValueOnce(json({ offset: 7 }))
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ offset: 7 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = putEvidenceFile({ ...target, relayPartBytes: 4 }, file);
    await vi.runAllTimersAsync();
    await result;
    const path = "/api/attachments/proof-1/versions/2/parts";
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      path, "/api/auth/csrf", path + "/0", path, path + "/4", path + "/publish", path + "/publish",
    ]);
  });

  it("sends the original bytes and CSRF token to the same attachment version when direct fetch disconnects", async () => {
    const send = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(json({ csrfToken: "test" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);
    await putEvidenceFile(target, file);
    expect(send.mock.calls.map(([url]) => url)).toEqual([target.uploadUrl, "/api/auth/csrf", "/api/attachments/proof-1/versions/2/upload"]);
    const relay = send.mock.calls[2]![1]!;
    expect(relay.body).toBe(file);
    expect(new Headers(relay.headers).get("content-type")).toBe("application/octet-stream");
    expect(new Headers(relay.headers).get("x-csrf-token")).toBe("test");
  });

  it("does not send a second copy after success or cancellation", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", send);
    await putEvidenceFile(target, file);
    const controller = new AbortController();
    send.mockImplementationOnce(async () => { controller.abort(); throw new TypeError("aborted"); });
    await expect(putEvidenceFile(target, file, { signal: controller.signal })).rejects.toThrow();
    expect(send.mock.calls.map(([url]) => url)).toEqual([target.uploadUrl, target.uploadUrl]);
  });

  it("switches a stalled direct transfer to the same authenticated upload after 20 seconds without progress", async () => {
    vi.useFakeTimers();
    let emitProgress!: () => void;
    class StalledRequest {
      static DONE = 4;
      readyState = 1;
      onabort?: () => void;
      upload: { onprogress?: (event: Partial<ProgressEvent>) => void } = {};
      open() {}
      setRequestHeader() {}
      send() { emitProgress = () => this.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 }); }
      abort() { this.onabort?.(); }
    }
    vi.stubGlobal("XMLHttpRequest", StalledRequest);
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ csrfToken: "test" })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);
    const onProgress = vi.fn(), onRelay = vi.fn();
    const complete = putEvidenceFile(target, file, { onProgress, onRelay });
    await vi.advanceTimersByTimeAsync(15_000);
    emitProgress();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await complete;
    expect(onRelay).toHaveBeenCalledOnce();
    expect(onProgress.mock.calls.flat()).toEqual([50, 0, 100]);
    expect(send.mock.calls[1]![0]).toBe("/api/attachments/proof-1/versions/2/upload");
    expect(send.mock.calls[1]![1]!.body).toBe(file);
  });
});

describe("evidence completion", () => {
  it.each([500, 503])("recovers HTTP %s verification failure without uploading another file", async (status) => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ csrfToken: "test" }))
      .mockResolvedValueOnce(json({ message: "storage unavailable" }, status))
      .mockResolvedValueOnce(json({ attachment: { status: "available" } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = completeEvidenceUpload("proof-1");
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBeUndefined();
    expect(fetchMock.mock.calls.slice(1).map(([url]) => url)).toEqual([
      "/api/attachments/proof-1/complete", "/api/attachments/proof-1/complete",
    ]);
  });
  it.each(["quarantined", "pending_upload", "upload_failed"])("does not report %s as success", async (status) => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ csrfToken: "test" }))
      .mockResolvedValueOnce(json({ attachment: { status } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(completeEvidenceUpload("proof-1")).rejects.toThrow("尚未通过核验");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
