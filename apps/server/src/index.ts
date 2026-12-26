import Fastify from "fastify";
import cors from "@fastify/cors";
import { WebSocketServer } from "ws";
import { config } from "./config.js";
import { createDatabase } from "./db.js";
import { RoomManager } from "./crdt.js";
import { AIWorker } from "./ai.js";
import { registerRoutes } from "./routes.js";
import { verifyToken } from "./auth.js";

export async function buildServer() {
  let db = createDatabase();
  try {
    await db.init();
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      throw err;
    }
    console.warn("[DB] Postgres connection failed, falling back to local file store (./data):", (err as Error).message || err);
    await db.close().catch(() => {});
    const { LocalFileDatabase } = await import("./db.js");
    db = new LocalFileDatabase();
    await db.init();
  }

  const rooms = new RoomManager(db);
  const ai = new AIWorker(rooms, db);

  const app = Fastify({ logger: false });
  await app.register(cors, {
    origin: config.corsOrigin === "*" ? true : config.corsOrigin.split(","),
    credentials: true,
  });

  registerRoutes(app, db, rooms, ai);

  const wss = new WebSocketServer({ noServer: true });

  app.server.on("upgrade", async (request, socket, head) => {
    try {
      const url = new URL(request.url || "/", "http://localhost");
      // Expected path: /ws/board/<boardId>
      const match = url.pathname.match(/^\/ws\/board\/([^/]+)$/);
      if (!match) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      const boardId = decodeURIComponent(match[1]);
      const token = url.searchParams.get("token");
      if (!token) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      const auth = verifyToken(token);
      if (!auth) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      const role = await db.getBoardRole(boardId, auth.userId);
      if (!role) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      const room = await rooms.getOrLoadRoom(boardId);
      wss.handleUpgrade(request, socket, head, (ws) => {
        rooms.handleWebSocketConnection(room, ws, auth.userId, auth.name, role);
      });
    } catch (err) {
      console.error("[WS] Upgrade error:", err);
      socket.destroy();
    }
  });

  return {
    app,
    db,
    rooms,
    ai,
    async close() {
      wss.close();
      await rooms.close();
      await app.close();
      await db.close();
    },
  };
}

// Start server if run directly
const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith("index.ts") || process.argv[1].endsWith("index.js"));

if (isMain) {
  buildServer()
    .then(async (srv) => {
      await srv.app.listen({ port: config.port, host: config.host });
      console.log(`[Mirro Server] Listening on http://${config.host}:${config.port}`);
      const shutdown = async () => {
        console.log("[Mirro Server] Shutting down...");
        await srv.close();
        process.exit(0);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("[Mirro Server] Fatal startup error:", err);
      process.exit(1);
    });
}
