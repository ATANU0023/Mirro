import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Pool } from "pg";
import * as Y from "yjs";
import { config } from "./config.js";
import type { Role, BoardComment, NotificationItem } from "@mirro/shared";

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  createdAt: number;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  ownerId: string;
  createdAt: number;
}

export interface BoardRecord {
  id: string;
  workspaceId: string;
  title: string;
  ownerId: string;
  createdAt: number;
  updatedAt: number;
}

export interface BoardMemberRecord {
  boardId: string;
  userId: string;
  role: Role;
}

export interface ShareLinkRecord {
  code: string;
  boardId: string;
  role: Role;
  createdBy: string;
  createdAt: number;
}

export interface BoardVersionRecord {
  id: string;
  boardId: string;
  label: string;
  createdBy: string;
  createdAt: number;
  snapshot?: Uint8Array;
}

export interface Database {
  init(): Promise<void>;
  close(): Promise<void>;
  // Users
  createUser(email: string, name: string, passwordHash: string): Promise<UserRecord>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  getUserById(id: string): Promise<UserRecord | null>;
  listUsersByIds(ids: string[]): Promise<UserRecord[]>;
  deleteGuestUser(userId: string): Promise<void>;
  transferGuestMemberships(guestUserId: string, targetUserId: string): Promise<void>;
  // Workspaces
  createWorkspace(name: string, ownerId: string): Promise<WorkspaceRecord>;
  getWorkspace(workspaceId: string): Promise<WorkspaceRecord | null>;
  listWorkspacesForUser(userId: string): Promise<WorkspaceRecord[]>;
  renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceRecord | null>;
  deleteWorkspace(workspaceId: string): Promise<void>;
  // Boards & Permissions
  createBoard(workspaceId: string, title: string, ownerId: string): Promise<BoardRecord>;
  getBoard(boardId: string): Promise<BoardRecord | null>;
  renameBoard(boardId: string, title: string): Promise<BoardRecord | null>;
  deleteBoard(boardId: string): Promise<void>;
  listBoardsForUser(userId: string): Promise<(BoardRecord & { role: Role; members: Array<{ userId: string; name: string; role: Role }> })[]>;
  setBoardMember(boardId: string, userId: string, role: Role): Promise<void>;
  getBoardRole(boardId: string, userId: string): Promise<Role | null>;
  listBoardMembers(boardId: string): Promise<Array<{ userId: string; name: string; email: string; role: Role }>>;
  createShareLink(boardId: string, role: Role, createdBy: string): Promise<ShareLinkRecord>;
  getShareLink(code: string): Promise<ShareLinkRecord | null>;
  // CRDT Snapshots & Updates
  loadBoardState(boardId: string): Promise<{ snapshot: Uint8Array | null; updates: Uint8Array[] }>;
  appendBoardUpdate(boardId: string, update: Uint8Array): Promise<number>;
  saveBoardSnapshotAndPrune(boardId: string, snapshot: Uint8Array): Promise<void>;
  // Version History
  createBoardVersion(boardId: string, label: string, createdBy: string, snapshot: Uint8Array): Promise<BoardVersionRecord>;
  listBoardVersions(boardId: string): Promise<Omit<BoardVersionRecord, "snapshot">[]>;
  getBoardVersion(boardId: string, versionId: string): Promise<BoardVersionRecord | null>;
  // Comments & Notifications
  createComment(comment: BoardComment): Promise<BoardComment>;
  listComments(boardId: string): Promise<BoardComment[]>;
  updateCommentResolved(boardId: string, commentId: string, resolved: boolean): Promise<BoardComment | null>;
  createNotification(notif: NotificationItem): Promise<void>;
  listNotifications(userId: string): Promise<NotificationItem[]>;
  markNotificationsRead(userId: string, ids?: string[]): Promise<void>;
}

// ============================================================================
// PostgreSQL Implementation (Neon / Supabase / Standard Postgres)
// ============================================================================
class PostgresDatabase implements Database {
  private pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      connectionTimeoutMillis: 10000,
      ssl: connectionString.includes("localhost") || connectionString.includes("127.0.0.1")
        ? false
        : { rejectUnauthorized: false },
    });
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS boards (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS board_members (
        board_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        PRIMARY KEY (board_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS share_links (
        code TEXT PRIMARY KEY,
        board_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS board_snapshots (
        board_id TEXT PRIMARY KEY,
        snapshot BYTEA NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS board_updates (
        id SERIAL PRIMARY KEY,
        board_id TEXT NOT NULL,
        update_data BYTEA NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_board_updates_board_id ON board_updates(board_id);
      CREATE TABLE IF NOT EXISTS board_versions (
        id TEXT PRIMARY KEY,
        board_id TEXT NOT NULL,
        label TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        snapshot BYTEA NOT NULL
      );
      CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY,
        board_id TEXT NOT NULL,
        object_id TEXT,
        x DOUBLE PRECISION,
        y DOUBLE PRECISION,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        body TEXT NOT NULL,
        mentions JSONB NOT NULL DEFAULT '[]',
        resolved BOOLEAN NOT NULL DEFAULT FALSE,
        parent_id TEXT,
        created_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        comment_id TEXT,
        message TEXT NOT NULL,
        read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at BIGINT NOT NULL
      );
    `);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async createUser(email: string, name: string, passwordHash: string): Promise<UserRecord> {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    await this.pool.query(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [id, email.toLowerCase(), name, passwordHash, createdAt]
    );
    return { id, email: email.toLowerCase(), name, passwordHash, createdAt };
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const res = await this.pool.query(`SELECT * FROM users WHERE email = $1`, [email.toLowerCase()]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return { id: r.id, email: r.email, name: r.name, passwordHash: r.password_hash, createdAt: Number(r.created_at) };
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    const res = await this.pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return { id: r.id, email: r.email, name: r.name, passwordHash: r.password_hash, createdAt: Number(r.created_at) };
  }

  async listUsersByIds(ids: string[]): Promise<UserRecord[]> {
    if (ids.length === 0) return [];
    const res = await this.pool.query(`SELECT * FROM users WHERE id = ANY($1)`, [ids]);
    return res.rows.map((r) => ({
      id: r.id,
      email: r.email,
      name: r.name,
      passwordHash: r.password_hash,
      createdAt: Number(r.created_at),
    }));
  }

  async deleteGuestUser(userId: string): Promise<void> {
    // Delete workspaces owned by this guest (cascades their owned boards)
    const wsRes = await this.pool.query(`SELECT id FROM workspaces WHERE owner_id = $1`, [userId]);
    for (const row of wsRes.rows) {
      await this.deleteWorkspace(row.id);
    }
    // Also delete any remaining boards owned by this guest
    const bRes = await this.pool.query(`SELECT id FROM boards WHERE owner_id = $1`, [userId]);
    for (const row of bRes.rows) {
      await this.deleteBoard(row.id);
    }
    await this.pool.query(`DELETE FROM board_members WHERE user_id = $1`, [userId]);
    await this.pool.query(`DELETE FROM notifications WHERE user_id = $1`, [userId]);
    await this.pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
  }

  async transferGuestMemberships(guestUserId: string, targetUserId: string): Promise<void> {
    // Transfer guest-owned workspaces and boards so nothing is lost on upgrade
    await this.pool.query(`UPDATE workspaces SET owner_id = $1 WHERE owner_id = $2`, [
      targetUserId,
      guestUserId,
    ]);
    await this.pool.query(`UPDATE boards SET owner_id = $1 WHERE owner_id = $2`, [
      targetUserId,
      guestUserId,
    ]);
    const res = await this.pool.query(
      `SELECT board_id, role FROM board_members WHERE user_id = $1`,
      [guestUserId]
    );
    for (const row of res.rows) {
      const existing = await this.getBoardRole(row.board_id, targetUserId);
      if (!existing) {
        await this.setBoardMember(row.board_id, targetUserId, row.role as Role);
      }
    }
    await this.deleteGuestUser(guestUserId);
  }

  async createWorkspace(name: string, ownerId: string): Promise<WorkspaceRecord> {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    await this.pool.query(
      `INSERT INTO workspaces (id, name, owner_id, created_at) VALUES ($1, $2, $3, $4)`,
      [id, name, ownerId, createdAt]
    );
    return { id, name, ownerId, createdAt };
  }

  async getWorkspace(workspaceId: string): Promise<WorkspaceRecord | null> {
    const res = await this.pool.query(`SELECT * FROM workspaces WHERE id = $1`, [workspaceId]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return { id: r.id, name: r.name, ownerId: r.owner_id, createdAt: Number(r.created_at) };
  }

  async listWorkspacesForUser(userId: string): Promise<WorkspaceRecord[]> {
    const res = await this.pool.query(
      `SELECT DISTINCT w.* FROM workspaces w
       LEFT JOIN boards b ON b.workspace_id = w.id
       LEFT JOIN board_members bm ON bm.board_id = b.id
       WHERE w.owner_id = $1 OR bm.user_id = $1
       ORDER BY w.created_at DESC`,
      [userId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      ownerId: r.owner_id,
      createdAt: Number(r.created_at),
    }));
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceRecord | null> {
    const res = await this.pool.query(
      `UPDATE workspaces SET name = $1 WHERE id = $2 RETURNING *`,
      [name, workspaceId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return { id: r.id, name: r.name, ownerId: r.owner_id, createdAt: Number(r.created_at) };
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    const boardsRes = await this.pool.query(`SELECT id FROM boards WHERE workspace_id = $1`, [workspaceId]);
    for (const row of boardsRes.rows) {
      await this.deleteBoard(row.id);
    }
    await this.pool.query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
  }

  async createBoard(workspaceId: string, title: string, ownerId: string): Promise<BoardRecord> {
    const id = crypto.randomUUID();
    const now = Date.now();
    await this.pool.query(
      `INSERT INTO boards (id, workspace_id, title, owner_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, workspaceId, title, ownerId, now, now]
    );
    await this.setBoardMember(id, ownerId, "owner");
    return { id, workspaceId, title, ownerId, createdAt: now, updatedAt: now };
  }

  async getBoard(boardId: string): Promise<BoardRecord | null> {
    const res = await this.pool.query(`SELECT * FROM boards WHERE id = $1`, [boardId]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      title: r.title,
      ownerId: r.owner_id,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  async renameBoard(boardId: string, title: string): Promise<BoardRecord | null> {
    const res = await this.pool.query(
      `UPDATE boards SET title = $1, updated_at = $2 WHERE id = $3 RETURNING *`,
      [title, Date.now(), boardId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      title: r.title,
      ownerId: r.owner_id,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  async deleteBoard(boardId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM notifications WHERE board_id = $1`, [boardId]);
      await client.query(`DELETE FROM comments WHERE board_id = $1`, [boardId]);
      await client.query(`DELETE FROM board_versions WHERE board_id = $1`, [boardId]);
      await client.query(`DELETE FROM board_updates WHERE board_id = $1`, [boardId]);
      await client.query(`DELETE FROM board_snapshots WHERE board_id = $1`, [boardId]);
      await client.query(`DELETE FROM share_links WHERE board_id = $1`, [boardId]);
      await client.query(`DELETE FROM board_members WHERE board_id = $1`, [boardId]);
      await client.query(`DELETE FROM boards WHERE id = $1`, [boardId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listBoardsForUser(userId: string): Promise<(BoardRecord & { role: Role; members: Array<{ userId: string; name: string; role: Role }> })[]> {
    const res = await this.pool.query(
      `SELECT b.*, bm.role FROM boards b
       INNER JOIN board_members bm ON bm.board_id = b.id
       WHERE bm.user_id = $1
       ORDER BY b.updated_at DESC`,
      [userId]
    );
    const boardIds = res.rows.map((r) => r.id);
    const membersByBoard = new Map<string, Array<{ userId: string; name: string; role: Role }>>();
    if (boardIds.length > 0) {
      const mRes = await this.pool.query(
        `SELECT bm.board_id, bm.user_id, bm.role, u.name
         FROM board_members bm
         INNER JOIN users u ON u.id = bm.user_id
         WHERE bm.board_id = ANY($1)`,
        [boardIds]
      );
      for (const m of mRes.rows) {
        const list = membersByBoard.get(m.board_id) ?? [];
        list.push({ userId: m.user_id, name: m.name, role: m.role as Role });
        membersByBoard.set(m.board_id, list);
      }
    }
    return res.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      title: r.title,
      ownerId: r.owner_id,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      role: r.role as Role,
      members: membersByBoard.get(r.id) ?? [],
    }));
  }

  async setBoardMember(boardId: string, userId: string, role: Role): Promise<void> {
    await this.pool.query(
      `INSERT INTO board_members (board_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (board_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [boardId, userId, role]
    );
  }

  async getBoardRole(boardId: string, userId: string): Promise<Role | null> {
    const res = await this.pool.query(
      `SELECT role FROM board_members WHERE board_id = $1 AND user_id = $2`,
      [boardId, userId]
    );
    return res.rows[0] ? (res.rows[0].role as Role) : null;
  }

  async listBoardMembers(boardId: string) {
    const res = await this.pool.query(
      `SELECT bm.user_id, bm.role, u.name, u.email
       FROM board_members bm
       INNER JOIN users u ON u.id = bm.user_id
       WHERE bm.board_id = $1`,
      [boardId]
    );
    return res.rows.map((r) => ({
      userId: r.user_id,
      name: r.name,
      email: r.email,
      role: r.role as Role,
    }));
  }

  async createShareLink(boardId: string, role: Role, createdBy: string): Promise<ShareLinkRecord> {
    const code = crypto.randomBytes(6).toString("hex");
    const createdAt = Date.now();
    await this.pool.query(
      `INSERT INTO share_links (code, board_id, role, created_by, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [code, boardId, role, createdBy, createdAt]
    );
    return { code, boardId, role, createdBy, createdAt };
  }

  async getShareLink(code: string): Promise<ShareLinkRecord | null> {
    const res = await this.pool.query(`SELECT * FROM share_links WHERE code = $1`, [code]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      code: r.code,
      boardId: r.board_id,
      role: r.role as Role,
      createdBy: r.created_by,
      createdAt: Number(r.created_at),
    };
  }

  async loadBoardState(boardId: string): Promise<{ snapshot: Uint8Array | null; updates: Uint8Array[] }> {
    const snapRes = await this.pool.query(`SELECT snapshot FROM board_snapshots WHERE board_id = $1`, [boardId]);
    const updRes = await this.pool.query(
      `SELECT update_data FROM board_updates WHERE board_id = $1 ORDER BY id ASC`,
      [boardId]
    );
    return {
      snapshot: snapRes.rows[0] ? new Uint8Array(snapRes.rows[0].snapshot) : null,
      updates: updRes.rows.map((r) => new Uint8Array(r.update_data)),
    };
  }

  async appendBoardUpdate(boardId: string, update: Uint8Array): Promise<number> {
    await this.pool.query(
      `INSERT INTO board_updates (board_id, update_data, created_at) VALUES ($1, $2, $3)`,
      [boardId, Buffer.from(update), Date.now()]
    );
    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM board_updates WHERE board_id = $1`,
      [boardId]
    );
    return countRes.rows[0]?.cnt ?? 0;
  }

  async saveBoardSnapshotAndPrune(boardId: string, snapshot: Uint8Array): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO board_snapshots (board_id, snapshot, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (board_id) DO UPDATE SET snapshot = EXCLUDED.snapshot, updated_at = EXCLUDED.updated_at`,
        [boardId, Buffer.from(snapshot), Date.now()]
      );
      await client.query(`DELETE FROM board_updates WHERE board_id = $1`, [boardId]);
      await client.query(`UPDATE boards SET updated_at = $1 WHERE id = $2`, [Date.now(), boardId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async createBoardVersion(boardId: string, label: string, createdBy: string, snapshot: Uint8Array): Promise<BoardVersionRecord> {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    await this.pool.query(
      `INSERT INTO board_versions (id, board_id, label, created_by, created_at, snapshot) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, boardId, label, createdBy, createdAt, Buffer.from(snapshot)]
    );
    return { id, boardId, label, createdBy, createdAt };
  }

  async listBoardVersions(boardId: string) {
    const res = await this.pool.query(
      `SELECT id, board_id, label, created_by, created_at FROM board_versions WHERE board_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [boardId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      boardId: r.board_id,
      label: r.label,
      createdBy: r.created_by,
      createdAt: Number(r.created_at),
    }));
  }

  async getBoardVersion(boardId: string, versionId: string): Promise<BoardVersionRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM board_versions WHERE board_id = $1 AND id = $2`,
      [boardId, versionId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      boardId: r.board_id,
      label: r.label,
      createdBy: r.created_by,
      createdAt: Number(r.created_at),
      snapshot: new Uint8Array(r.snapshot),
    };
  }

  async createComment(comment: BoardComment): Promise<BoardComment> {
    await this.pool.query(
      `INSERT INTO comments (id, board_id, object_id, x, y, author_id, author_name, body, mentions, resolved, parent_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        comment.id,
        comment.boardId,
        comment.objectId ?? null,
        comment.x ?? null,
        comment.y ?? null,
        comment.authorId,
        comment.authorName,
        comment.body,
        JSON.stringify(comment.mentions),
        comment.resolved,
        comment.parentId ?? null,
        comment.createdAt,
      ]
    );
    return comment;
  }

  async listComments(boardId: string): Promise<BoardComment[]> {
    const res = await this.pool.query(
      `SELECT * FROM comments WHERE board_id = $1 ORDER BY created_at ASC`,
      [boardId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      boardId: r.board_id,
      objectId: r.object_id,
      x: r.x ?? undefined,
      y: r.y ?? undefined,
      authorId: r.author_id,
      authorName: r.author_name,
      body: r.body,
      mentions: Array.isArray(r.mentions) ? r.mentions : JSON.parse(r.mentions || "[]"),
      resolved: Boolean(r.resolved),
      parentId: r.parent_id,
      createdAt: Number(r.created_at),
    }));
  }

  async updateCommentResolved(boardId: string, commentId: string, resolved: boolean): Promise<BoardComment | null> {
    const res = await this.pool.query(
      `UPDATE comments SET resolved = $1 WHERE board_id = $2 AND id = $3 RETURNING *`,
      [resolved, boardId, commentId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      boardId: r.board_id,
      objectId: r.object_id,
      x: r.x ?? undefined,
      y: r.y ?? undefined,
      authorId: r.author_id,
      authorName: r.author_name,
      body: r.body,
      mentions: Array.isArray(r.mentions) ? r.mentions : JSON.parse(r.mentions || "[]"),
      resolved: Boolean(r.resolved),
      parentId: r.parent_id,
      createdAt: Number(r.created_at),
    };
  }

  async createNotification(notif: NotificationItem): Promise<void> {
    await this.pool.query(
      `INSERT INTO notifications (id, user_id, board_id, comment_id, message, read, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [notif.id, notif.userId, notif.boardId, notif.commentId ?? null, notif.message, notif.read, notif.createdAt]
    );
  }

  async listNotifications(userId: string): Promise<NotificationItem[]> {
    const res = await this.pool.query(
      `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [userId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      boardId: r.board_id,
      commentId: r.comment_id ?? undefined,
      message: r.message,
      read: Boolean(r.read),
      createdAt: Number(r.created_at),
    }));
  }

  async markNotificationsRead(userId: string, ids?: string[]): Promise<void> {
    if (ids && ids.length > 0) {
      await this.pool.query(`UPDATE notifications SET read = TRUE WHERE user_id = $1 AND id = ANY($2)`, [userId, ids]);
    } else {
      await this.pool.query(`UPDATE notifications SET read = TRUE WHERE user_id = $1`, [userId]);
    }
  }
}

// ============================================================================
// Local File-Backed Database (Zero-config dev & testing fallback)
// ============================================================================
interface LocalStoreData {
  users: Record<string, UserRecord>;
  workspaces: Record<string, WorkspaceRecord>;
  boards: Record<string, BoardRecord>;
  boardMembers: Record<string, Record<string, Role>>;
  shareLinks: Record<string, ShareLinkRecord>;
  versions: Record<string, Array<Omit<BoardVersionRecord, "snapshot"> & { snapshotB64: string }>>;
  comments: Record<string, BoardComment[]>;
  notifications: Record<string, NotificationItem[]>;
}

export class LocalFileDatabase implements Database {
  private dataDir: string;
  private storePath: string;
  private state: LocalStoreData;
  private updatesCache: Map<string, Uint8Array[]> = new Map();

  constructor(dataDir = path.resolve(process.cwd(), "data")) {
    this.dataDir = dataDir;
    this.storePath = path.join(dataDir, "store.json");
    this.state = {
      users: {},
      workspaces: {},
      boards: {},
      boardMembers: {},
      shareLinks: {},
      versions: {},
      comments: {},
      notifications: {},
    };
  }

  private persistMeta() {
    fs.writeFileSync(this.storePath, JSON.stringify(this.state, null, 2), "utf8");
  }

  async init(): Promise<void> {
    fs.mkdirSync(path.join(this.dataDir, "snapshots"), { recursive: true });
    if (fs.existsSync(this.storePath)) {
      try {
        this.state = JSON.parse(fs.readFileSync(this.storePath, "utf8"));
      } catch {
        this.persistMeta();
      }
    } else {
      this.persistMeta();
    }
  }

  async close(): Promise<void> {
    this.persistMeta();
  }

  async createUser(email: string, name: string, passwordHash: string): Promise<UserRecord> {
    const id = crypto.randomUUID();
    const user: UserRecord = { id, email: email.toLowerCase(), name, passwordHash, createdAt: Date.now() };
    this.state.users[id] = user;
    this.persistMeta();
    return user;
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const lower = email.toLowerCase();
    return Object.values(this.state.users).find((u) => u.email === lower) ?? null;
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    return this.state.users[id] ?? null;
  }

  async listUsersByIds(ids: string[]): Promise<UserRecord[]> {
    return ids.map((id) => this.state.users[id]).filter(Boolean);
  }

  async deleteGuestUser(userId: string): Promise<void> {
    const wsIds = Object.values(this.state.workspaces)
      .filter((w) => w.ownerId === userId)
      .map((w) => w.id);
    for (const wid of wsIds) {
      await this.deleteWorkspace(wid);
    }
    const boardIds = Object.values(this.state.boards)
      .filter((b) => b.ownerId === userId)
      .map((b) => b.id);
    for (const bid of boardIds) {
      await this.deleteBoard(bid);
    }
    for (const members of Object.values(this.state.boardMembers)) {
      delete members[userId];
    }
    delete this.state.notifications[userId];
    delete this.state.users[userId];
    this.persistMeta();
  }

  async transferGuestMemberships(guestUserId: string, targetUserId: string): Promise<void> {
    for (const ws of Object.values(this.state.workspaces)) {
      if (ws.ownerId === guestUserId) ws.ownerId = targetUserId;
    }
    for (const [boardId, members] of Object.entries(this.state.boardMembers)) {
      const role = members[guestUserId];
      if (role && !members[targetUserId]) {
        members[targetUserId] = role;
      }
      if (this.state.boards[boardId]?.ownerId === guestUserId) {
        this.state.boards[boardId].ownerId = targetUserId;
      }
    }
    this.persistMeta();
    await this.deleteGuestUser(guestUserId);
  }

  async createWorkspace(name: string, ownerId: string): Promise<WorkspaceRecord> {
    const id = crypto.randomUUID();
    const ws: WorkspaceRecord = { id, name, ownerId, createdAt: Date.now() };
    this.state.workspaces[id] = ws;
    this.persistMeta();
    return ws;
  }

  async getWorkspace(workspaceId: string): Promise<WorkspaceRecord | null> {
    return this.state.workspaces[workspaceId] ?? null;
  }

  async listWorkspacesForUser(userId: string): Promise<WorkspaceRecord[]> {
    const boardWsIds = new Set(
      Object.values(this.state.boards)
        .filter((b) => this.state.boardMembers[b.id]?.[userId])
        .map((b) => b.workspaceId)
    );
    return Object.values(this.state.workspaces)
      .filter((w) => w.ownerId === userId || boardWsIds.has(w.id))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceRecord | null> {
    const ws = this.state.workspaces[workspaceId];
    if (!ws) return null;
    ws.name = name;
    this.persistMeta();
    return ws;
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    const boardIds = Object.values(this.state.boards)
      .filter((b) => b.workspaceId === workspaceId)
      .map((b) => b.id);
    for (const bid of boardIds) {
      await this.deleteBoard(bid);
    }
    delete this.state.workspaces[workspaceId];
    this.persistMeta();
  }

  async createBoard(workspaceId: string, title: string, ownerId: string): Promise<BoardRecord> {
    const id = crypto.randomUUID();
    const now = Date.now();
    const board: BoardRecord = { id, workspaceId, title, ownerId, createdAt: now, updatedAt: now };
    this.state.boards[id] = board;
    this.state.boardMembers[id] = { [ownerId]: "owner" };
    this.persistMeta();
    return board;
  }

  async getBoard(boardId: string): Promise<BoardRecord | null> {
    return this.state.boards[boardId] ?? null;
  }

  async renameBoard(boardId: string, title: string): Promise<BoardRecord | null> {
    const b = this.state.boards[boardId];
    if (!b) return null;
    b.title = title;
    b.updatedAt = Date.now();
    this.persistMeta();
    return b;
  }

  async deleteBoard(boardId: string): Promise<void> {
    delete this.state.boards[boardId];
    delete this.state.boardMembers[boardId];
    delete this.state.versions[boardId];
    delete this.state.comments[boardId];
    this.updatesCache.delete(boardId);
    for (const [code, link] of Object.entries(this.state.shareLinks)) {
      if (link.boardId === boardId) delete this.state.shareLinks[code];
    }
    const snapPath = path.join(this.dataDir, "snapshots", `${boardId}.bin`);
    if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath);
    this.persistMeta();
  }

  async listBoardsForUser(userId: string): Promise<(BoardRecord & { role: Role; members: Array<{ userId: string; name: string; role: Role }> })[]> {
    const result: (BoardRecord & { role: Role; members: Array<{ userId: string; name: string; role: Role }> })[] = [];
    for (const board of Object.values(this.state.boards)) {
      const role = this.state.boardMembers[board.id]?.[userId];
      if (role) {
        const members = Object.entries(this.state.boardMembers[board.id] ?? {})
          .map(([uid, r]) => {
            const u = this.state.users[uid];
            return u ? { userId: uid, name: u.name, role: r } : null;
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
        result.push({ ...board, role, members });
      }
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async setBoardMember(boardId: string, userId: string, role: Role): Promise<void> {
    if (!this.state.boardMembers[boardId]) this.state.boardMembers[boardId] = {};
    this.state.boardMembers[boardId][userId] = role;
    this.persistMeta();
  }

  async getBoardRole(boardId: string, userId: string): Promise<Role | null> {
    return this.state.boardMembers[boardId]?.[userId] ?? null;
  }

  async listBoardMembers(boardId: string) {
    const members = this.state.boardMembers[boardId] ?? {};
    return Object.entries(members)
      .map(([userId, role]) => {
        const u = this.state.users[userId];
        return u ? { userId, name: u.name, email: u.email, role } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  async createShareLink(boardId: string, role: Role, createdBy: string): Promise<ShareLinkRecord> {
    const code = crypto.randomBytes(6).toString("hex");
    const link: ShareLinkRecord = { code, boardId, role, createdBy, createdAt: Date.now() };
    this.state.shareLinks[code] = link;
    this.persistMeta();
    return link;
  }

  async getShareLink(code: string): Promise<ShareLinkRecord | null> {
    return this.state.shareLinks[code] ?? null;
  }

  async loadBoardState(boardId: string): Promise<{ snapshot: Uint8Array | null; updates: Uint8Array[] }> {
    const snapPath = path.join(this.dataDir, "snapshots", `${boardId}.bin`);
    const snapshot = fs.existsSync(snapPath) ? new Uint8Array(fs.readFileSync(snapPath)) : null;
    const updates = this.updatesCache.get(boardId) ?? [];
    return { snapshot, updates };
  }

  async appendBoardUpdate(boardId: string, update: Uint8Array): Promise<number> {
    const list = this.updatesCache.get(boardId) ?? [];
    list.push(update);
    this.updatesCache.set(boardId, list);
    return list.length;
  }

  async saveBoardSnapshotAndPrune(boardId: string, snapshot: Uint8Array): Promise<void> {
    const snapPath = path.join(this.dataDir, "snapshots", `${boardId}.bin`);
    fs.writeFileSync(snapPath, Buffer.from(snapshot));
    this.updatesCache.set(boardId, []);
    if (this.state.boards[boardId]) {
      this.state.boards[boardId].updatedAt = Date.now();
      this.persistMeta();
    }
  }

  async createBoardVersion(boardId: string, label: string, createdBy: string, snapshot: Uint8Array): Promise<BoardVersionRecord> {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    if (!this.state.versions[boardId]) this.state.versions[boardId] = [];
    this.state.versions[boardId].unshift({
      id,
      boardId,
      label,
      createdBy,
      createdAt,
      snapshotB64: Buffer.from(snapshot).toString("base64"),
    });
    this.state.versions[boardId] = this.state.versions[boardId].slice(0, 50);
    this.persistMeta();
    return { id, boardId, label, createdBy, createdAt };
  }

  async listBoardVersions(boardId: string) {
    return (this.state.versions[boardId] ?? []).map(({ snapshotB64: _s, ...rest }) => rest);
  }

  async getBoardVersion(boardId: string, versionId: string): Promise<BoardVersionRecord | null> {
    const found = (this.state.versions[boardId] ?? []).find((v) => v.id === versionId);
    if (!found) return null;
    const { snapshotB64, ...rest } = found;
    return { ...rest, snapshot: new Uint8Array(Buffer.from(snapshotB64, "base64")) };
  }

  async createComment(comment: BoardComment): Promise<BoardComment> {
    if (!this.state.comments[comment.boardId]) this.state.comments[comment.boardId] = [];
    this.state.comments[comment.boardId].push(comment);
    this.persistMeta();
    return comment;
  }

  async listComments(boardId: string): Promise<BoardComment[]> {
    return this.state.comments[boardId] ?? [];
  }

  async updateCommentResolved(boardId: string, commentId: string, resolved: boolean): Promise<BoardComment | null> {
    const list = this.state.comments[boardId] ?? [];
    const item = list.find((c) => c.id === commentId);
    if (!item) return null;
    item.resolved = resolved;
    this.persistMeta();
    return item;
  }

  async createNotification(notif: NotificationItem): Promise<void> {
    if (!this.state.notifications[notif.userId]) this.state.notifications[notif.userId] = [];
    this.state.notifications[notif.userId].unshift(notif);
    this.persistMeta();
  }

  async listNotifications(userId: string): Promise<NotificationItem[]> {
    return this.state.notifications[userId] ?? [];
  }

  async markNotificationsRead(userId: string, ids?: string[]): Promise<void> {
    const list = this.state.notifications[userId] ?? [];
    for (const n of list) {
      if (!ids || ids.includes(n.id)) n.read = true;
    }
    this.persistMeta();
  }
}

export function createDatabase(): Database {
  if (config.databaseUrl) {
    console.log("[DB] Using PostgreSQL backend");
    return new PostgresDatabase(config.databaseUrl);
  }
  console.log("[DB] No DATABASE_URL set; using local file-backed store (./data)");
  return new LocalFileDatabase();
}
