import type { FastifyInstance } from "fastify";
import type { Database } from "@workbench/db";

import { sessionCookieName } from "../auth/routes.js";
import type { AuthService } from "../auth/service.js";
import type { ServerConfig } from "../config.js";
import { readRealtimeChanges } from "./cursor.js";

export async function registerRealtimeRoutes(
  app: FastifyInstance,
  db: Database,
  authService: AuthService,
  config: ServerConfig,
): Promise<void> {
  app.get("/api/realtime", { websocket: true }, (socket, request) => {
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const close = () => {
      closed = true;
      if (pollTimer) clearInterval(pollTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    };
    socket.once("close", close);
    socket.once("error", close);

    void (async () => {
      const expectedOrigin = new URL(config.WEB_ORIGIN).origin;
      // CORS middleware does not protect WebSocket upgrades. In production a
      // cookie-authenticated socket must therefore prove it was opened by the
      // configured browser origin, preventing cross-site WebSocket hijacking.
      if (
        config.NODE_ENV === "production" &&
        request.headers.origin !== expectedOrigin
      ) {
        socket.close(4_403, "origin forbidden");
        return;
      }
      const auth = await authService.authenticate(
        request.cookies[sessionCookieName(config)],
      );
      if (!auth || closed || socket.readyState !== 1) {
        socket.close(4_401, "unauthorized");
        return;
      }
      let cursor = {
        createdAt: new Date().toISOString(),
        id: "00000000-0000-0000-0000-000000000000",
      };
      let polling = false;
      socket.send(
        JSON.stringify({
          type: "realtime.ready",
          occurredAt: cursor.createdAt,
        }),
      );
      pollTimer = setInterval(() => {
        if (polling) return;
        polling = true;
        void (async () => {
          const events = await readRealtimeChanges(db, auth.organizationId, cursor);
          if (events.length > 0 && socket.readyState === 1) {
            // The socket is an organization-level invalidation channel, not a
            // second data API. A burst of database events is represented by a
            // single scoped-refetch signal, avoiding N chart refreshes for one
            // logical action without exposing event payloads.
            const latest = events.at(-1)!;
            const type = events.some((event) => event.eventType !== "user.appearance.changed")
              ? "organization.data.changed"
              : events.some((event) => event.entityId === auth.userId) ? "user.appearance.changed" : null;
            if (type) socket.send(JSON.stringify({
              type, occurredAt: new Date(latest.createdAt).toISOString(),
            }));
            cursor = { createdAt: latest.createdAt, id: latest.id };
          }
        })()
          .catch((error) => request.log.warn({ error }, "realtime polling failed"))
          .finally(() => {
            polling = false;
          });
      }, 2_000);
      heartbeatTimer = setInterval(() => {
        if (socket.readyState === 1) {
          socket.send(
            JSON.stringify({ type: "heartbeat", occurredAt: new Date().toISOString() }),
          );
        }
      }, 25_000);
    })().catch((error) => {
      request.log.warn({ error }, "realtime authentication failed");
      socket.close(1_011, "realtime initialization failed");
    });
  });
}
