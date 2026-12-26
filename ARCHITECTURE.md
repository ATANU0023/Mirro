# Mirro — System Architecture

## 1. High-Level Architecture Diagram

```
┌─────────────────────────────────────┐         HTTPS (/api/* rewrite)          ┌──────────────────────────────────────────┐
│     Next.js Web Client (Vercel)     │ ──────────────────────────────────────► │    Fastify + Yjs Server (Render)         │
│     apps/web                        │                                         │    apps/server                           │
│                                     │         WSS (/ws/board/:id)             │                                          │
│  • Canvas 2D (viewport culling)     │ ◄─────────────────────────────────────► │  • Y.Doc CRDT rooms + Awareness          │
│  • Y.Doc + y-indexeddb (offline)    │                                         │  • Server-side RBAC on WS & REST         │
│  • Per-user Y.UndoManager           │                                         │  • Snapshot compaction (every 50 updates)│
│  • PNG / SVG / PDF export           │                                         │  • Async AI Worker (Groq / Gemini)       │
└─────────────────────────────────────┘                                         └────────────────────┬─────────────────────┘
                                                                                                     │
                                                   ┌─────────────────────────────────────────────────┴───────────────────┐
                                                   ▼                                                                     ▼
                                    ┌───────────────────────────────┐                                     ┌───────────────────────────────┐
                                    │   PostgreSQL (Neon)           │                                     │   Redis Pub/Sub (Upstash)     │
                                    │   • users, workspaces, boards │                                     │   • Channel: mirro:board:*    │
                                    │   • board_members, share_links│                                     │   • Multi-instance CRDT sync  │
                                    │   • board_snapshots (BYTEA)   │                                     └───────────────────────────────┘
                                    │   • board_updates (BYTEA)     │
                                    │   • board_versions (BYTEA)    │
                                    │   • comments, notifications   │
                                    └───────────────────────────────┘
```

---

## 2. Data Model

### PostgreSQL Schema (`apps/server/src/db.ts`)
- **`users`**: `id`, `email` (unique), `name`, `password_hash` (bcrypt), `created_at`
- **`workspaces`**: `id`, `name`, `owner_id`, `created_at`
- **`boards`**: `id`, `workspace_id`, `title`, `owner_id`, `created_at`, `updated_at`
- **`board_members`**: `(board_id, user_id)` PK, `role` (`owner | editor | commenter | viewer`)
- **`share_links`**: `code` PK, `board_id`, `role`, `created_by`, `created_at`
- **`board_snapshots`**: `board_id` PK, `snapshot` (`BYTEA` Yjs full state), `updated_at`
- **`board_updates`**: `id` SERIAL PK, `board_id`, `update_data` (`BYTEA` incremental Yjs update), `created_at`
- **`board_versions`**: `id` PK, `board_id`, `label`, `created_by`, `created_at`, `snapshot` (`BYTEA`)
- **`comments`**: `id` PK, `board_id`, `object_id`, `x`, `y` (relative to object when `object_id` is set), `author_id`, `author_name`, `body`, `mentions` (`JSONB`), `resolved`, `parent_id`, `created_at`
- **`notifications`**: `id` PK, `user_id`, `board_id`, `comment_id`, `message`, `read`, `created_at`

### CRDT Document Structure (`Y.Doc`)
- `doc.getMap("objects")`: `Y.Map<Y.Map<unknown>>` — each board object (`sticky`, `rect`, `ellipse`, `text`, `connector`, `frame`) is stored as a nested `Y.Map` keyed by `id`. Concurrent edits to different fields on the same object (e.g. position `x/y` vs `text`) merge cleanly without conflict.
- `doc.getMap("aiHistory")`: `Y.Map<AIActionRecord>` — stores `{ id, type, label, createdIds, previousObjects, undone }` so any editor can undo any AI batch as a normal CRDT transaction.

---

## 3. Key Trade-Offs

1. **Separate WebSocket Server (Render) + Next.js Rewrite Proxy (Vercel) vs. Serverless-Only**:
   - Vercel Serverless Functions cannot hold persistent WebSocket connections or in-memory `Y.Doc` rooms.
   - Next.js rewrites `/api/:path*` to `API_BACKEND_URL` so the Vercel deployment exposes **one unified URL** for both the UI and all `/api/*` test hooks, while WebSockets connect directly to `wss://<render-url>/ws/board`.
2. **Yjs CRDT + Binary Snapshot Compaction vs. Full-Document JSON Saves**:
   - Saving full JSON on every drag/edit would saturate the DB and overwrite concurrent edits.
   - Appending compact binary `Uint8Array` updates to `board_updates` and compacting into `board_snapshots` every 50 updates keeps writes fast and allows 2,000-object boards to load in well under 2 seconds.
3. **HTML5 Canvas 2D with Viewport Culling vs. DOM/SVG**:
   - Rendering 2,000+ DOM nodes causes layout thrashing during pan/zoom. Canvas 2D with viewport AABB culling and `requestAnimationFrame`-coalesced drag/resize updates maintains smooth 60fps panning.
4. **Server-Side RBAC on WebSocket Sync Frames**:
   - Rather than trusting client UI hiding, `RoomManager` inspects incoming Yjs `SyncStep2` and `Update` frames and drops mutations from `viewer` or `commenter` sockets while still allowing `Awareness` (cursor presence).
5. **Undoable AI Edits via Inverse Diffs (`AIActionRecord`)**:
   - Because server-originated Yjs updates arrive on clients with a remote origin (not tracked by a client's local `Y.UndoManager`), storing `createdIds` and `previousObjects` in `aiHistory` lets **any** editor undo an AI action cleanly via a synced CRDT transaction.
