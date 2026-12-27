import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "./config.js";
import type { Database } from "./db.js";
import type { RoomManager } from "./crdt.js";
import type { AIWorker } from "./ai.js";
import {
  requireAuth,
  assertRole,
  signToken,
  verifyToken,
  hashPassword,
  comparePassword,
} from "./auth.js";
import {
  RoleSchema,
  CreateObjectInputSchema,
  PatchObjectInputSchema,
  type BoardComment,
} from "@mirro/shared";

export function registerRoutes(
  app: FastifyInstance,
  db: Database,
  rooms: RoomManager,
  ai: AIWorker
) {
  app.get("/api/health", async () => ({
    ok: true,
    timestamp: Date.now(),
    evalHooks: config.enableEvalHooks,
  }));

  // ==========================================================================
  // Auth
  // ==========================================================================
  app.post("/api/auth/register", async (req, reply) => {
    const body = z
      .object({
        email: z.string().email(),
        name: z.string().min(1),
        password: z.string().min(4),
        guestToken: z.string().optional(),
      })
      .safeParse(req.body);

    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    const existing = await db.getUserByEmail(body.data.email);
    if (existing) return reply.code(409).send({ error: "Email already registered" });

    const hash = await hashPassword(body.data.password);
    const user = await db.createUser(body.data.email, body.data.name, hash);
    const ws = await db.createWorkspace(`${user.name}'s Workspace`, user.id);

    if (body.data.guestToken) {
      const guest = verifyToken(body.data.guestToken);
      if (guest && guest.email.endsWith("@mirro.local")) {
        await db.transferGuestMemberships(guest.userId, user.id);
      }
    }

    const token = signToken({ userId: user.id, email: user.email, name: user.name });
    return {
      token,
      user: { id: user.id, email: user.email, name: user.name },
      defaultWorkspaceId: ws.id,
    };
  });

  app.post("/api/auth/login", async (req, reply) => {
    const body = z
      .object({
        email: z.string().email(),
        password: z.string(),
        guestToken: z.string().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

    const user = await db.getUserByEmail(body.data.email);
    if (!user || !(await comparePassword(body.data.password, user.passwordHash))) {
      return reply.code(401).send({ error: "Invalid email or password" });
    }

    if (body.data.guestToken) {
      const guest = verifyToken(body.data.guestToken);
      if (guest && guest.email.endsWith("@mirro.local")) {
        await db.transferGuestMemberships(guest.userId, user.id);
      }
    }

    const token = signToken({ userId: user.id, email: user.email, name: user.name });
    return { token, user: { id: user.id, email: user.email, name: user.name } };
  });

  app.post("/api/auth/guest", async (req, reply) => {
    const body = z.object({ name: z.string().min(1).default("Guest") }).safeParse(req.body ?? {});
    const name = body.success ? body.data.name : "Guest";
    const email = `guest-${crypto.randomBytes(4).toString("hex")}@mirro.local`;
    const hash = await hashPassword(crypto.randomUUID());
    const user = await db.createUser(email, name, hash);
    const ws = await db.createWorkspace(`${name}'s Workspace`, user.id);
    const token = signToken({ userId: user.id, email: user.email, name: user.name });
    return { token, user: { id: user.id, email: user.email, name: user.name }, defaultWorkspaceId: ws.id };
  });

  app.get("/api/auth/me", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const user = await db.getUserById(auth.userId);
    if (!user) {
      return reply.code(401).send({ error: "User session no longer exists" });
    }
    return { user: { id: user.id, email: user.email, name: user.name } };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (auth.email.endsWith("@mirro.local")) {
      await db.deleteGuestUser(auth.userId);
      return { ok: true, guestErased: true };
    }
    return { ok: true, guestErased: false };
  });

  // ==========================================================================
  // Automated Evaluation Test Hook (Gated by ENABLE_EVAL_HOOKS)
  // ==========================================================================
  app.post("/api/eval/session", async (_req, reply) => {
    if (!config.enableEvalHooks) {
      return reply.code(404).send({ error: "Eval hooks disabled" });
    }

    const suffix = crypto.randomBytes(4).toString("hex");
    const dummyHash = await hashPassword("eval-pass");

    const owner = await db.createUser(`owner-${suffix}@eval.mirro`, `Owner ${suffix}`, dummyHash);
    const editor = await db.createUser(`editor-${suffix}@eval.mirro`, `Editor ${suffix}`, dummyHash);
    const commenter = await db.createUser(`commenter-${suffix}@eval.mirro`, `Commenter ${suffix}`, dummyHash);
    const viewer = await db.createUser(`viewer-${suffix}@eval.mirro`, `Viewer ${suffix}`, dummyHash);

    const ws = await db.createWorkspace(`Eval Workspace ${suffix}`, owner.id);
    const board = await db.createBoard(ws.id, `Eval Board ${suffix}`, owner.id);

    await db.setBoardMember(board.id, owner.id, "owner");
    await db.setBoardMember(board.id, editor.id, "editor");
    await db.setBoardMember(board.id, commenter.id, "commenter");
    await db.setBoardMember(board.id, viewer.id, "viewer");

    // Pre-warm the CRDT room
    await rooms.getOrLoadRoom(board.id);

    return {
      board_id: board.id,
      owner_token: signToken({ userId: owner.id, email: owner.email, name: owner.name }),
      editor_token: signToken({ userId: editor.id, email: editor.email, name: editor.name }),
      commenter_token: signToken({ userId: commenter.id, email: commenter.email, name: commenter.name }),
      viewer_token: signToken({ userId: viewer.id, email: viewer.email, name: viewer.name }),
    };
  });

  // ==========================================================================
  // Workspaces & Boards
  // ==========================================================================
  app.get("/api/workspaces", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const workspaces = await db.listWorkspacesForUser(auth.userId);
    return { workspaces };
  });

  app.post("/api/workspaces", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const body = z.object({ name: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    const workspace = await db.createWorkspace(body.data.name, auth.userId);
    return { workspace };
  });

  app.patch<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const ws = await db.getWorkspace(req.params.workspaceId);
    if (!ws) return reply.code(404).send({ error: "Workspace not found" });
    if (ws.ownerId !== auth.userId) {
      return reply.code(403).send({ error: "Forbidden: only the workspace owner can rename it" });
    }
    const body = z.object({ name: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    const workspace = await db.renameWorkspace(ws.id, body.data.name.trim());
    return { workspace };
  });

  app.delete<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const ws = await db.getWorkspace(req.params.workspaceId);
    if (!ws) return reply.code(404).send({ error: "Workspace not found" });
    if (ws.ownerId !== auth.userId) {
      return reply.code(403).send({ error: "Forbidden: only the workspace owner can delete it" });
    }
    await db.deleteWorkspace(ws.id);
    return { deleted: true };
  });

  app.get("/api/boards", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const boards = await db.listBoardsForUser(auth.userId);
    return { boards };
  });

  app.post("/api/boards", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const body = z
      .object({
        title: z.string().min(1),
        workspaceId: z.string().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

    let wsId = body.data.workspaceId;
    if (!wsId) {
      const existing = await db.listWorkspacesForUser(auth.userId);
      wsId = existing[0]?.id ?? (await db.createWorkspace("Default Workspace", auth.userId)).id;
    }

    const board = await db.createBoard(wsId, body.data.title, auth.userId);
    await rooms.getOrLoadRoom(board.id);
    return { board };
  });

  app.get<{ Params: { boardId: string } }>("/api/boards/:boardId", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "viewer", reply)) return;

    const board = await db.getBoard(boardId);
    if (!board) return reply.code(404).send({ error: "Board not found" });
    const members = await db.listBoardMembers(boardId);
    return { board, role, members };
  });

  app.patch<{ Params: { boardId: string } }>("/api/boards/:boardId", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "owner", reply)) return;
    const body = z.object({ title: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    const board = await db.renameBoard(boardId, body.data.title.trim());
    return { board };
  });

  app.delete<{ Params: { boardId: string } }>("/api/boards/:boardId", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "owner", reply)) return;
    await db.deleteBoard(boardId);
    return { deleted: true };
  });

  app.patch<{ Params: { boardId: string } }>("/api/boards/:boardId/members", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "owner", reply)) return;

    const body = z.object({ email: z.string().email(), role: RoleSchema }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

    const target = await db.getUserByEmail(body.data.email);
    if (!target) return reply.code(404).send({ error: "User not found" });

    await db.setBoardMember(boardId, target.id, body.data.role);
    const members = await db.listBoardMembers(boardId);
    return { members };
  });

  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/share", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "owner", reply)) return;

    const body = z.object({ role: RoleSchema.default("editor") }).safeParse(req.body ?? {});
    const shareRole = body.success ? body.data.role : "editor";
    const link = await db.createShareLink(boardId, shareRole, auth.userId);
    return { shareLink: link };
  });

  app.post<{ Params: { code: string } }>("/api/share/:code/join", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const link = await db.getShareLink(req.params.code);
    if (!link) return reply.code(404).send({ error: "Invalid share link" });

    const currentRole = await db.getBoardRole(link.boardId, auth.userId);
    if (!currentRole) {
      await db.setBoardMember(link.boardId, auth.userId, link.role);
    }
    return { boardId: link.boardId, role: currentRole ?? link.role };
  });

  // ==========================================================================
  // Board Objects (Through CRDT so all connected browsers see changes live!)
  // ==========================================================================
  app.get<{ Params: { boardId: string } }>("/api/boards/:boardId/objects", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "viewer", reply)) return;

    const room = await rooms.getOrLoadRoom(boardId);
    const objects = rooms.getObjects(room);
    return { objects };
  });

  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/objects", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "editor", reply)) return;

    const body = CreateObjectInputSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

    const room = await rooms.getOrLoadRoom(boardId);
    const obj = rooms.createObject(room, body.data, auth.userId, "api");
    return reply.code(201).send({ id: obj.id, object: obj });
  });

  app.patch<{ Params: { boardId: string; objectId: string } }>(
    "/api/boards/:boardId/objects/:objectId",
    async (req, reply) => {
      const auth = await requireAuth(req, reply);
      if (!auth) return;
      const { boardId, objectId } = req.params;
      const role = await db.getBoardRole(boardId, auth.userId);
      if (!assertRole(role, "editor", reply)) return;

      const body = PatchObjectInputSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

      const room = await rooms.getOrLoadRoom(boardId);
      const updated = rooms.patchObject(room, objectId, body.data, "api");
      if (!updated) return reply.code(404).send({ error: "Object not found" });
      return { object: updated };
    }
  );

  app.delete<{ Params: { boardId: string; objectId: string } }>(
    "/api/boards/:boardId/objects/:objectId",
    async (req, reply) => {
      const auth = await requireAuth(req, reply);
      if (!auth) return;
      const { boardId, objectId } = req.params;
      const role = await db.getBoardRole(boardId, auth.userId);
      if (!assertRole(role, "editor", reply)) return;

      const room = await rooms.getOrLoadRoom(boardId);
      const ok = rooms.deleteObject(room, objectId, "api");
      if (!ok) return reply.code(404).send({ error: "Object not found" });
      return { deleted: true };
    }
  );

  // ==========================================================================
  // Version History & Restore
  // ==========================================================================
  app.get<{ Params: { boardId: string } }>("/api/boards/:boardId/versions", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const role = await db.getBoardRole(req.params.boardId, auth.userId);
    if (!assertRole(role, "viewer", reply)) return;

    const versions = await db.listBoardVersions(req.params.boardId);
    return { versions };
  });

  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/versions", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "editor", reply)) return;

    const body = z.object({ label: z.string().min(1).default("Manual Snapshot") }).safeParse(req.body ?? {});
    const label = body.success ? body.data.label : "Manual Snapshot";
    const room = await rooms.getOrLoadRoom(boardId);
    const snapshot = rooms.encodeSnapshot(room);
    await rooms.compactRoom(room);
    const version = await db.createBoardVersion(boardId, label, auth.userId, snapshot);
    return { version };
  });

  app.post<{ Params: { boardId: string; versionId: string } }>(
    "/api/boards/:boardId/versions/:versionId/restore",
    async (req, reply) => {
      const auth = await requireAuth(req, reply);
      if (!auth) return;
      const { boardId, versionId } = req.params;
      const role = await db.getBoardRole(boardId, auth.userId);
      if (!assertRole(role, "editor", reply)) return;

      const version = await db.getBoardVersion(boardId, versionId);
      if (!version || !version.snapshot) {
        return reply.code(404).send({ error: "Version not found" });
      }

      const room = await rooms.getOrLoadRoom(boardId);
      // Save current state as auto-backup before restoring
      await db.createBoardVersion(
        boardId,
        `Before restore (${version.label})`,
        auth.userId,
        rooms.encodeSnapshot(room)
      );
      rooms.restoreSnapshot(room, version.snapshot, "restore");
      return { restored: true, versionId };
    }
  );

  // ==========================================================================
  // Comments, Mentions & Notifications
  // ==========================================================================
  app.get<{ Params: { boardId: string } }>("/api/boards/:boardId/comments", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const role = await db.getBoardRole(req.params.boardId, auth.userId);
    if (!assertRole(role, "viewer", reply)) return;

    const comments = await db.listComments(req.params.boardId);
    return { comments };
  });

  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/comments", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (auth.email.endsWith("@mirro.local")) {
      return reply.code(403).send({ error: "Please sign in or create an account to post comments." });
    }
    const { boardId } = req.params;
    const role = await db.getBoardRole(boardId, auth.userId);
    if (!assertRole(role, "commenter", reply)) return;

    const body = z
      .object({
        body: z.string().min(1),
        objectId: z.string().nullable().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        parentId: z.string().nullable().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

    // Extract @mentions by matching board member names/emails
    const members = await db.listBoardMembers(boardId);
    const mentionedUserIds: string[] = [];
    const lowerBody = body.data.body.toLowerCase();
    for (const m of members) {
      const firstName = m.name.split(" ")[0].toLowerCase();
      if (
        lowerBody.includes(`@${m.name.toLowerCase()}`) ||
        lowerBody.includes(`@${firstName}`) ||
        lowerBody.includes(`@${m.email.toLowerCase()}`)
      ) {
        mentionedUserIds.push(m.userId);
      }
    }

    const comment: BoardComment = {
      id: crypto.randomUUID(),
      boardId,
      objectId: body.data.objectId ?? null,
      x: body.data.x,
      y: body.data.y,
      authorId: auth.userId,
      authorName: auth.name,
      body: body.data.body,
      mentions: mentionedUserIds,
      resolved: false,
      parentId: body.data.parentId ?? null,
      createdAt: Date.now(),
    };

    await db.createComment(comment);

    for (const targetUserId of mentionedUserIds) {
      if (targetUserId === auth.userId) continue;
      await db.createNotification({
        id: crypto.randomUUID(),
        userId: targetUserId,
        boardId,
        commentId: comment.id,
        message: `${auth.name} mentioned you: "${comment.body.slice(0, 60)}"`,
        read: false,
        createdAt: Date.now(),
      });
    }

    return reply.code(201).send({ comment });
  });

  app.patch<{ Params: { boardId: string; commentId: string } }>(
    "/api/boards/:boardId/comments/:commentId",
    async (req, reply) => {
      const auth = await requireAuth(req, reply);
      if (!auth) return;
      const role = await db.getBoardRole(req.params.boardId, auth.userId);
      if (!assertRole(role, "commenter", reply)) return;

      const body = z.object({ resolved: z.boolean() }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

      const comment = await db.updateCommentResolved(
        req.params.boardId,
        req.params.commentId,
        body.data.resolved
      );
      if (!comment) return reply.code(404).send({ error: "Comment not found" });
      return { comment };
    }
  );

  app.get("/api/notifications", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const notifications = await db.listNotifications(auth.userId);
    return { notifications };
  });

  app.post("/api/notifications/read", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const body = z.object({ ids: z.array(z.string()).optional() }).safeParse(req.body ?? {});
    await db.markNotificationsRead(auth.userId, body.success ? body.data.ids : undefined);
    return { ok: true };
  });

  // ==========================================================================
  // AI Facilitator (Async Jobs + Undoable CRDT Actions)
  // ==========================================================================
  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/ai/cluster", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const role = await db.getBoardRole(req.params.boardId, auth.userId);
    if (!assertRole(role, "editor", reply)) return;

    const body = z.object({ objectIds: z.array(z.string()).optional() }).safeParse(req.body ?? {});
    const job = ai.enqueueCluster(req.params.boardId, auth.userId, body.success ? body.data.objectIds : undefined);
    return reply.code(202).send({ job });
  });

  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/ai/diagram", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const role = await db.getBoardRole(req.params.boardId, auth.userId);
    if (!assertRole(role, "editor", reply)) return;

    const body = z.object({ prompt: z.string().min(2) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

    const job = ai.enqueueDiagram(req.params.boardId, auth.userId, body.data.prompt);
    return reply.code(202).send({ job });
  });

  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/ai/summary", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const role = await db.getBoardRole(req.params.boardId, auth.userId);
    if (!assertRole(role, "editor", reply)) return;

    const body = z.object({ addToCanvas: z.boolean().default(true) }).safeParse(req.body ?? {});
    const job = ai.enqueueSummary(req.params.boardId, auth.userId, body.success ? body.data.addToCanvas : true);
    return reply.code(202).send({ job });
  });

  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/ai/critique", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const role = await db.getBoardRole(req.params.boardId, auth.userId);
    if (!assertRole(role, "commenter", reply)) return;

    const job = ai.enqueueCritique(req.params.boardId, auth.userId);
    return reply.code(202).send({ job });
  });

  app.get<{ Params: { jobId: string } }>("/api/ai/jobs/:jobId", async (req, reply) => {
    const job = ai.getJob(req.params.jobId);
    if (!job) return reply.code(404).send({ error: "Job not found" });
    return { job };
  });

  app.post<{ Params: { boardId: string; actionId: string } }>(
    "/api/boards/:boardId/ai/undo/:actionId",
    async (req, reply) => {
      const auth = await requireAuth(req, reply);
      if (!auth) return;
      const role = await db.getBoardRole(req.params.boardId, auth.userId);
      if (!assertRole(role, "editor", reply)) return;

      const room = await rooms.getOrLoadRoom(req.params.boardId);
      const ok = rooms.undoAIAction(room, req.params.actionId);
      if (!ok) return reply.code(404).send({ error: "AI action not found or already undone" });
      return { undone: true };
    }
  );
}
