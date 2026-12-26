import crypto from "node:crypto";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { Redis } from "ioredis";
import type { WebSocket } from "ws";
import type { Database } from "./db.js";
import { config } from "./config.js";
import {
  hasRole,
  type Role,
  type BoardObject,
  type CreateObjectInput,
  type PatchObjectInput,
  type AIActionRecord,
} from "@mirro/shared";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

export interface ClientConnection {
  ws: WebSocket;
  userId: string;
  userName: string;
  role: Role;
  controlledIds: Set<number>;
}

export interface BoardRoom {
  boardId: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  clients: Set<ClientConnection>;
  pendingCompaction: boolean;
  updateCount: number;
  lastActivity: number;
}

export class RoomManager {
  private rooms = new Map<string, BoardRoom>();
  private loadingRooms = new Map<string, Promise<BoardRoom>>();
  private db: Database;
  private redisPub: Redis | null = null;
  private redisSub: Redis | null = null;
  private instanceId = crypto.randomUUID();

  constructor(db: Database) {
    this.db = db;
    if (config.redisUrl) {
      this.initRedis(config.redisUrl);
    }
  }

  private initRedis(url: string) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
        console.warn("[Redis] Invalid protocol, expected redis:// or rediss://. Continuing single-instance.");
        return;
      }
      const opts = {
        maxRetriesPerRequest: 3,
        retryStrategy: (times: number) => (times > 5 ? null : Math.min(times * 500, 3000)),
        tls: parsed.protocol === "rediss:" ? { rejectUnauthorized: false } : undefined,
      };
      this.redisPub = new Redis(url, opts);
      this.redisSub = new Redis(url, opts);
      this.redisPub.on("error", (err) => console.warn("[Redis Pub] Error:", err.message));
      this.redisSub.on("error", (err) => console.warn("[Redis Sub] Error:", err.message));
      this.redisSub.psubscribe("mirro:board:*");
      this.redisSub.on("pmessage", (_pattern, channel, message) => {
        const boardId = channel.replace("mirro:board:", "");
        const room = this.rooms.get(boardId);
        if (!room) return;
        try {
          const parsed = JSON.parse(message) as { sender: string; updateB64: string };
          if (parsed.sender === this.instanceId) return;
          const update = new Uint8Array(Buffer.from(parsed.updateB64, "base64"));
          Y.applyUpdate(room.doc, update, "redis");
        } catch (err) {
          console.error("[Redis] Failed to apply remote update:", err);
        }
      });
      console.log("[Redis] Pub/Sub enabled for multi-instance CRDT sync");
    } catch (err) {
      console.error("[Redis] Failed to connect, continuing single-instance:", err);
    }
  }

  async close() {
    for (const room of this.rooms.values()) {
      await this.compactRoom(room);
      room.awareness.destroy();
      room.doc.destroy();
    }
    this.rooms.clear();
    await this.redisPub?.quit();
    await this.redisSub?.quit();
  }

  async getOrLoadRoom(boardId: string): Promise<BoardRoom> {
    const existing = this.rooms.get(boardId);
    if (existing) {
      existing.lastActivity = Date.now();
      return existing;
    }

    const inflight = this.loadingRooms.get(boardId);
    if (inflight) return inflight;

    const loadPromise = this.loadRoomInternal(boardId);
    this.loadingRooms.set(boardId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      this.loadingRooms.delete(boardId);
    }
  }

  private async loadRoomInternal(boardId: string): Promise<BoardRoom> {
    const doc = new Y.Doc();
    const { snapshot, updates } = await this.db.loadBoardState(boardId);

    if (snapshot && snapshot.byteLength > 0) {
      Y.applyUpdate(doc, snapshot, "db-load");
    }
    for (const upd of updates) {
      if (upd.byteLength > 0) {
        Y.applyUpdate(doc, upd, "db-load");
      }
    }

    const awareness = new awarenessProtocol.Awareness(doc);
    // Server is not a human collaborator; clear its local awareness state
    awareness.setLocalState(null);
    const room: BoardRoom = {
      boardId,
      doc,
      awareness,
      clients: new Set(),
      pendingCompaction: false,
      updateCount: updates.length,
      lastActivity: Date.now(),
    };

    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "db-load") return;
      room.lastActivity = Date.now();

      // Broadcast Yjs sync update to all connected WebSocket clients
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      const msg = encoding.toUint8Array(encoder);

      for (const client of room.clients) {
        if (client.ws.readyState === 1) {
          client.ws.send(msg);
        }
      }

      // Publish to Redis for other server instances (if not already from Redis)
      if (origin !== "redis" && this.redisPub) {
        this.redisPub.publish(
          `mirro:board:${boardId}`,
          JSON.stringify({
            sender: this.instanceId,
            updateB64: Buffer.from(update).toString("base64"),
          })
        );
      }

      // Persist incremental update & trigger snapshot compaction when threshold reached
      if (origin !== "redis") {
        this.db
          .appendBoardUpdate(boardId, update)
          .then((count) => {
            room.updateCount = count;
            if (count >= config.compactionThreshold && !room.pendingCompaction) {
              room.pendingCompaction = true;
              this.compactRoom(room).finally(() => {
                room.pendingCompaction = false;
              });
            }
          })
          .catch((err) => console.error("[CRDT] Failed to persist update:", err));
      }
    });

    awareness.on(
      "update",
      (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown
      ) => {
        const changedClients = added.concat(updated, removed);
        if (origin && typeof origin === "object" && "controlledIds" in origin) {
          const conn = origin as ClientConnection;
          for (const id of added) conn.controlledIds.add(id);
          for (const id of removed) conn.controlledIds.delete(id);
        }

        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(
          encoder,
          awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients)
        );
        const msg = encoding.toUint8Array(encoder);

        for (const client of room.clients) {
          if (client.ws.readyState === 1) {
            client.ws.send(msg);
          }
        }
      }
    );

    this.rooms.set(boardId, room);
    return room;
  }

  async compactRoom(room: BoardRoom): Promise<void> {
    const snapshot = Y.encodeStateAsUpdate(room.doc);
    await this.db.saveBoardSnapshotAndPrune(room.boardId, snapshot);
    room.updateCount = 0;
  }

  handleWebSocketConnection(
    room: BoardRoom,
    ws: WebSocket,
    userId: string,
    userName: string,
    role: Role
  ) {
    const conn: ClientConnection = {
      ws,
      userId,
      userName,
      role,
      controlledIds: new Set(),
    };
    room.clients.add(conn);

    // Send initial Sync Step 1
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, room.doc);
    ws.send(encoding.toUint8Array(encoder));

    // Send current awareness states
    const awarenessStates = room.awareness.getStates();
    if (awarenessStates.size > 0) {
      const awEncoder = encoding.createEncoder();
      encoding.writeVarUint(awEncoder, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(
        awEncoder,
        awarenessProtocol.encodeAwarenessUpdate(
          room.awareness,
          Array.from(awarenessStates.keys())
        )
      );
      ws.send(encoding.toUint8Array(awEncoder));
    }

    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
      try {
        const buf = Array.isArray(data)
          ? Buffer.concat(data)
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data);

        const decoder = decoding.createDecoder(buf);
        const messageType = decoding.readVarUint(decoder);

        if (messageType === MESSAGE_SYNC) {
          //Peek or check sync sub-message type:
          // 0 = SyncStep1 (read-only), 1 = SyncStep2 (mutation), 2 = Update (mutation)
          const replyEncoder = encoding.createEncoder();
          encoding.writeVarUint(replyEncoder, MESSAGE_SYNC);

          // Read sub-type without advancing permanently by checking first varuint
          const syncType = decoding.peekVarUint(decoder);
          if ((syncType === 1 || syncType === 2) && !hasRole(conn.role, "editor")) {
            // Server-side role enforcement: viewers & commenters cannot mutate CRDT doc!
            // Still reply with SyncStep1 if needed, but drop the mutation.
            return;
          }

          syncProtocol.readSyncMessage(decoder, replyEncoder, room.doc, conn);
          if (encoding.length(replyEncoder) > 1) {
            ws.send(encoding.toUint8Array(replyEncoder));
          }
        } else if (messageType === MESSAGE_AWARENESS) {
          awarenessProtocol.applyAwarenessUpdate(
            room.awareness,
            decoding.readVarUint8Array(decoder),
            conn
          );
        }
      } catch (err) {
        console.error("[WS] Error processing message:", err);
      }
    });

    ws.on("close", () => {
      room.clients.delete(conn);
      if (conn.controlledIds.size > 0) {
        awarenessProtocol.removeAwarenessStates(
          room.awareness,
          Array.from(conn.controlledIds),
          null
        );
      }
    });
  }

  // ============================================================================
  // CRDT Board Object Operations (Shared by REST API, Test Hooks, & AI Worker)
  // ============================================================================
  getObjects(room: BoardRoom): BoardObject[] {
    const yObjects = room.doc.getMap<Y.Map<unknown>>("objects");
    const result: BoardObject[] = [];
    yObjects.forEach((yObj, id) => {
      const obj: Record<string, unknown> = { id };
      yObj.forEach((val, key) => {
        obj[key] = val;
      });
      result.push(obj as unknown as BoardObject);
    });
    return result.sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
  }

  getObject(room: BoardRoom, id: string): BoardObject | null {
    const yObjects = room.doc.getMap<Y.Map<unknown>>("objects");
    const yObj = yObjects.get(id);
    if (!yObj) return null;
    const obj: Record<string, unknown> = { id };
    yObj.forEach((val, key) => {
      obj[key] = val;
    });
    return obj as unknown as BoardObject;
  }

  createObject(
    room: BoardRoom,
    input: CreateObjectInput,
    userId: string,
    origin: unknown = "api"
  ): BoardObject {
    const id = input.id || crypto.randomUUID();
    const now = Date.now();
    const obj: BoardObject = {
      id,
      type: input.type,
      x: input.x,
      y: input.y,
      w: input.w ?? (input.type === "sticky" ? 200 : input.type === "frame" ? 480 : 180),
      h: input.h ?? (input.type === "sticky" ? 160 : input.type === "frame" ? 340 : 120),
      text: input.text ?? "",
      color:
        input.color ??
        (input.type === "sticky" ? "#FEF08A" : input.type === "frame" ? "#F8FAFC" : "#DBEAFE"),
      strokeColor: input.strokeColor ?? "#334155",
      fontSize: input.fontSize ?? 15,
      x2: input.x2,
      y2: input.y2,
      fromId: input.fromId,
      toId: input.toId,
      frameId: input.frameId,
      zIndex: input.zIndex ?? now,
      createdBy: userId,
      updatedAt: now,
    };

    room.doc.transact(() => {
      const yObjects = room.doc.getMap<Y.Map<unknown>>("objects");
      const yObj = new Y.Map<unknown>();
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) yObj.set(k, v);
      }
      yObjects.set(id, yObj);
    }, origin);

    return obj;
  }

  patchObject(
    room: BoardRoom,
    id: string,
    patch: PatchObjectInput,
    origin: unknown = "api"
  ): BoardObject | null {
    const yObjects = room.doc.getMap<Y.Map<unknown>>("objects");
    const yObj = yObjects.get(id);
    if (!yObj) return null;

    room.doc.transact(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (k === "id") continue;
        if (v !== undefined) {
          yObj.set(k, v);
        }
      }
      yObj.set("updatedAt", Date.now());
    }, origin);

    return this.getObject(room, id);
  }

  deleteObject(room: BoardRoom, id: string, origin: unknown = "api"): boolean {
    const yObjects = room.doc.getMap<Y.Map<unknown>>("objects");
    if (!yObjects.has(id)) return false;
    room.doc.transact(() => {
      yObjects.delete(id);
    }, origin);
    return true;
  }

  // ============================================================================
  // Version History Snapshot & Live CRDT Restore
  // ============================================================================
  encodeSnapshot(room: BoardRoom): Uint8Array {
    return Y.encodeStateAsUpdate(room.doc);
  }

  restoreSnapshot(room: BoardRoom, snapshot: Uint8Array, origin = "restore"): void {
    const tempDoc = new Y.Doc();
    Y.applyUpdate(tempDoc, snapshot);
    const targetObjects = tempDoc.getMap<Y.Map<unknown>>("objects");

    room.doc.transact(() => {
      const currentObjects = room.doc.getMap<Y.Map<unknown>>("objects");
      // Remove objects not in target
      for (const key of Array.from(currentObjects.keys())) {
        if (!targetObjects.has(key)) {
          currentObjects.delete(key);
        }
      }
      // Upsert objects from target
      targetObjects.forEach((tObj, key) => {
        const newYObj = new Y.Map<unknown>();
        tObj.forEach((val, k) => newYObj.set(k, val));
        currentObjects.set(key, newYObj);
      });
    }, origin);

    tempDoc.destroy();
  }

  // ============================================================================
  // Undoable AI Action Support
  // ============================================================================
  recordAIAction(room: BoardRoom, record: AIActionRecord) {
    room.doc.transact(() => {
      const yAiHistory = room.doc.getMap<AIActionRecord>("aiHistory");
      yAiHistory.set(record.id, record);
    }, "ai-record");
  }

  undoAIAction(room: BoardRoom, actionId: string): boolean {
    const yAiHistory = room.doc.getMap<AIActionRecord>("aiHistory");
    const record = yAiHistory.get(actionId);
    if (!record || record.undone) return false;

    room.doc.transact(() => {
      const yObjects = room.doc.getMap<Y.Map<unknown>>("objects");
      // Delete objects created by AI
      for (const id of record.createdIds) {
        yObjects.delete(id);
      }
      // Restore objects modified by AI to their previous state
      for (const [id, prevObj] of Object.entries(record.previousObjects)) {
        if (prevObj === null) {
          yObjects.delete(id);
        } else {
          const yObj = new Y.Map<unknown>();
          for (const [k, v] of Object.entries(prevObj)) {
            if (v !== undefined) yObj.set(k, v);
          }
          yObjects.set(id, yObj);
        }
      }
      yAiHistory.set(actionId, { ...record, undone: true });
    }, "ai-undo");

    return true;
  }
}
