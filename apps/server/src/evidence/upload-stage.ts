import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, stat, statfs, truncate, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const partBytes = 8 * 1024 * 1024;
const diskBudget = 4 * 1024 ** 3;
const ttl = 24 * 60 * 60_000;
const stageName = /^[a-f0-9]{64}\.part$/;

export class UploadBusy extends Error {}
export class InvalidPart extends Error {}

async function info(path: string) {
  try { return await stat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// One relay instance owns this directory. Never derive a local path from a
// browser-supplied filename. Each replacement has a separate storage key.
export class UploadStage {
  private readonly active = new Set<string>();
  private reserved = 0;
  constructor(private readonly directory: string) {}

  private path(key: string) {
    return join(this.directory, createHash("sha256").update(key).digest("hex") + ".part");
  }

  async clean() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    let used = 0;
    for (const name of await readdir(this.directory)) {
      if (!stageName.test(name)) continue;
      const path = join(this.directory, name);
      const file = await info(path);
      if (!file) continue;
      if (!this.active.has(path) && file.mtimeMs < Date.now() - ttl) {
        await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      } else used += file.size;
    }
    return used;
  }

  async offset(key: string) {
    const path = this.path(key);
    const file = await info(path);
    if (this.active.has(path)) throw new UploadBusy();
    return file?.size ?? 0;
  }

  async append(key: string, total: number, offset: number, body: Readable) {
    const path = this.path(key);
    if (this.active.has(path) || this.active.size >= 6) throw new UploadBusy();
    this.active.add(path);
    const bytes = Math.min(partBytes, total - offset);
    try {
      if (bytes <= 0 || offset < 0) throw new InvalidPart("分段位置无效。");
      const used = await this.clean();
      const fs = await statfs(this.directory);
      if (used + this.reserved + bytes > diskBudget || fs.bavail * fs.bsize < diskBudget + bytes + this.reserved) {
        throw new UploadBusy();
      }
      const current = (await info(path))?.size ?? 0;
      if (current !== offset) throw new InvalidPart("上传进度已变化，请重新获取进度。");
      this.reserved += bytes;
      try {
        let received = 0;
        await pipeline(body, async function* (chunks) {
          for await (const chunk of chunks) {
            received += chunk.length;
            if (received > bytes) throw new InvalidPart("分段超过指定大小。");
            yield chunk;
          }
        }, createWriteStream(path, { flags: "a", mode: 0o600, flush: true }));
        if (received !== bytes) throw new InvalidPart("分段未完整接收。");
        return offset + bytes;
      } catch (error) {
        if (await info(path)) await truncate(path, offset);
        throw error;
      } finally { this.reserved -= bytes; }
    } finally { this.active.delete(path); }
  }

  async publish(key: string, total: number, sha256: string, put: (path: string) => Promise<void>) {
    const path = this.path(key);
    if (this.active.has(path) || this.active.size >= 6) throw new UploadBusy();
    this.active.add(path);
    try {
      const file = await info(path);
      if (!file) return false; // Caller checks the remote object after a lost response.
      if (file.size !== total) throw new InvalidPart("上传未完成，请继续上传。");
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      if (hash.digest("hex") !== sha256) {
        await unlink(path);
        throw new InvalidPart("文件内容与登记信息不一致，请重选原文件。");
      }
      await put(path);
      await unlink(path);
      return true;
    } finally { this.active.delete(path); }
  }
}
