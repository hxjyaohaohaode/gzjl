// Each real-browser suite gets its own app, database and object store.
// Use adjacent loopback ports so independent checkouts can run concurrently.
export const livePort = Number(process.env.PLAYWRIGHT_LIVE_PORT ?? 3100);
if (!Number.isInteger(livePort) || livePort < 1024 || livePort > 65534) {
  throw new Error("PLAYWRIGHT_LIVE_PORT must leave room for the storage port (1024–65534)");
}
export const liveOrigin = `http://127.0.0.1:${livePort}`;
export const storageOrigin = `http://127.0.0.1:${livePort + 1}`;
