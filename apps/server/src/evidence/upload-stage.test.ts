import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { InvalidPart, partBytes, UploadStage } from "./upload-stage.js";

it("retains the last whole part, verifies the complete body, and cleans temporary data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-parts-"));
  try {
    const stage = new UploadStage(dir);
    const data = Buffer.alloc(partBytes + 5, 42);
    const hash = createHash("sha256").update(data).digest("hex");
    const key = "a/文档.pdf";
    expect(await stage.append(key, data.length, 0, Readable.from(data.subarray(0, partBytes)))).toBe(partBytes);
    await expect(stage.append(key, data.length, partBytes, Readable.from("x"))).rejects.toBeInstanceOf(InvalidPart);
    expect(await new UploadStage(dir).offset(key)).toBe(partBytes);
    await expect(stage.append(key, data.length, 0, Readable.from("x"))).rejects.toBeInstanceOf(InvalidPart);
    await stage.append(key, data.length, partBytes, Readable.from(data.subarray(partBytes)));
    await expect(stage.publish(key, data.length, hash, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
    expect(await stage.offset(key)).toBe(data.length);
    await stage.publish(key, data.length, hash, async (path) => {
      expect(data.equals(await readFile(path))).toBe(true);
    });
    expect(await stage.offset(key)).toBe(0);
    await stage.append(key, 1, 0, Readable.from("x"));
    await expect(stage.publish(key, 1, hash, async () => { throw new Error("should not send"); })).rejects.toBeInstanceOf(InvalidPart);
    expect(await stage.offset(key)).toBe(0);
    await stage.append(key, 1, 0, Readable.from("y"));
    await utimes(join(dir, createHash("sha256").update(key).digest("hex") + ".part"), 0, 0);
    expect(await stage.clean()).toBe(0);
  } finally { await rm(dir, { force: true, recursive: true }); }
});
