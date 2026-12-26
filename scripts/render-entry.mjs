// Render is a second HTTPS entry to the same application. Never open the
// archived database, copy server credentials, retry a write or follow redirects.
import http from "node:http";
import https from "node:https";

const origin = "https://gz.jianxiaoh.cn";
const entry = "https://gzjl-hxjyaohaohaode-web.onrender.com";
const forwarded = new Set([
  "accept", "accept-encoding", "accept-language", "cache-control", "content-type",
  "content-length", "content-encoding", "cookie", "authorization", "user-agent",
  "if-modified-since", "if-none-match", "if-match", "if-range", "range",
  "x-csrf-token", "x-yearbook-format", "idempotency-key", "x-idempotency-key", "sec-fetch-site",
  "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user",
]);
const hop = ["connection", "keep-alive", "transfer-encoding", "upgrade",
  "proxy-authorization", "proxy-authenticate", "te", "trailer", "alt-svc"];

export function makeEntry(request = https.request) {
  function options(req, upgrade) {
    if (!/^\/(?![\/\\])/.test(req.url)) return;
    if (req.headers.origin !== undefined && req.headers.origin !== entry) return;
    if (upgrade && (req.method !== "GET" || req.url.split("?")[0] !== "/api/realtime"
        || req.headers.origin !== entry || req.headers.upgrade?.toLowerCase() !== "websocket")) return;
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (forwarded.has(key) || (upgrade && key.startsWith("sec-websocket-"))) headers[key] = value;
    }
    if (req.headers.origin) headers.origin = origin;
    if (upgrade) Object.assign(headers, { connection: "Upgrade", upgrade: "websocket" });
    return { hostname: new URL(origin).hostname, port: 443, method: req.method,
      path: req.url, headers, rejectUnauthorized: true };
  }

  const server = http.createServer({ requestTimeout: 30 * 60_000 }, (req, res) => {
    res.setHeader("x-workbench-entry", "render");
    if (req.url === "/healthz" && ["GET", "HEAD"].includes(req.method)) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end('{"status":"ok","service":"workbench-entry"}');
    }
    const opts = options(req, false);
    if (!opts) return res.writeHead(403).end();
    const upstream = request(opts, (response) => {
      const headers = { ...response.headers };
      for (const key of hop) delete headers[key];
      if (headers["access-control-allow-origin"] === origin) headers["access-control-allow-origin"] = entry;
      if (headers.location?.startsWith(origin + "/")) headers.location = headers.location.slice(origin.length);
      if (req.url.startsWith("/api/")) headers["cache-control"] = "private, no-store";
      res.writeHead(response.statusCode, headers);
      response.on("error", () => res.destroy());
      res.on("close", () => { if (!res.writableFinished) response.destroy(); });
      response.pipe(res);
    });
    upstream.setTimeout(30 * 60_000, () => upstream.destroy(new Error("timeout")));
    upstream.once("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { "cache-control": "no-store" }).end();
    });
    req.on("error", () => upstream.destroy());
    res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  });

  server.on("upgrade", (req, client, head) => {
    const opts = options(req, true);
    if (!opts) return client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    const upstream = request(opts);
    const fail = () => client.destroy();
    const timer = setTimeout(() => upstream.destroy(new Error("timeout")), 15000);
    upstream.on("error", fail);
    upstream.on("response", (r) => { r.resume(); fail(); });
    client.on("error", fail);
    client.once("close", () => { clearTimeout(timer); upstream.destroy(); });
    upstream.on("upgrade", (r, remote, first) => {
      clearTimeout(timer);
      if (client.destroyed || !r.headers["sec-websocket-accept"]) return remote.destroy();
      remote.on("error", fail);
      remote.once("close", fail);
      client.once("close", () => remote.destroy());
      const lines = ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade"];
      for (const name of ["sec-websocket-accept", "sec-websocket-extensions", "sec-websocket-protocol"]) {
        if (r.headers[name]) lines.push(name + ": " + r.headers[name]);
      }
      client.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) remote.write(head);
      if (first.length) client.write(first);
      client.pipe(remote).pipe(client);
    });
    upstream.end();
  });
  return server;
}

if (import.meta.main) {
  const server = makeEntry();
  server.listen(Number(process.env.PORT || 10000), "0.0.0.0");
  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 25000).unref();
  });
}
