# Mirro — Realtime Collaborative Whiteboard & AI Facilitator

Mirro is an infinite collaborative whiteboard built for teams running retros, brainstorms, and system design sessions. Many editors can collaborate simultaneously without conflicts, offline edits merge cleanly on reconnect, and an async AI facilitator clusters sticky notes, generates editable diagrams from text, summarizes boards, and critiques system designs.

---

## Architecture Overview

```
┌───────────────────────────────┐        HTTPS (/api/* rewrite)        ┌──────────────────────────────────┐
│   Next.js Web Client (Vercel) │ ───────────────────────────────────► │  Fastify + Yjs Server (Render)   │
│   apps/web                    │                                      │  apps/server                     │
│   • Canvas 2D (viewport cull) │        WSS (/ws/board/:id)           │  • Y.Doc CRDT rooms + Awareness  │
│   • Y.Doc + y-indexeddb       │ ◄──────────────────────────────────► │  • Server-side RBAC enforcement  │
│   • Per-user Y.UndoManager    │                                      │  • Snapshot compaction           │
│   • PNG / SVG / PDF export    │                                      │  • Async AI Worker (Groq/Gemini) │
└───────────────────────────────┘                                      └──────────────┬───────────────────┘
                                                                                      │
                                                      ┌───────────────────────────────┴───────────────────┐
                                                      ▼                                                   ▼
                                       ┌─────────────────────────────┐                     ┌─────────────────────────────┐
                                       │ PostgreSQL (Neon/Supabase)  │                     │ Optional Redis (Upstash)    │
                                       │ • users, workspaces, boards │                     │ • Multi-instance CRDT sync  │
                                       │ • board_snapshots (BYTEA)   │                     │   via mirro:board:* pub/sub │
                                       │ • board_updates (BYTEA)     │                     └─────────────────────────────┘
                                       │ • versions, comments, notifs│
                                       └─────────────────────────────┘
```

### Key Design Decisions (Walkthrough Reference)

1. **How CRDT Resolves Conflicts**:
   - Each board is a `Y.Doc` with `yObjects = doc.getMap("objects")`, where each board object is a nested `Y.Map`.
   - Edits to different objects or different fields on the same object (e.g., User A drags `x/y` while User B edits `text`) merge automatically without conflicts.
   - Offline edits are persisted locally in IndexedDB (`y-indexeddb`) and exchanged via Yjs state-vector synchronization upon reconnect.
   - **Server-side RBAC**: WebSocket `SyncStep2` and `Update` frames from `viewer` or `commenter` roles are rejected on the server in `apps/server/src/crdt.ts`.

2. **How Snapshots & Incremental Updates Are Stored**:
   - Every CRDT mutation is appended as a compact binary `Uint8Array` to `board_updates`.
   - When `board_updates` reaches `COMPACTION_THRESHOLD` (default `50`), `RoomManager.compactRoom()` encodes the full document (`Y.encodeStateAsUpdate(doc)`), upserts `board_snapshots`, and prunes old `board_updates` inside a single PostgreSQL transaction.
   - Named **Version History** snapshots are stored in `board_versions`. Restoring a version computes a live CRDT diff inside a single `doc.transact()` so all connected browsers update immediately.

3. **How AI Edits Stay Undoable for Everyone**:
   - The async AI worker (`apps/server/src/ai.ts`) mutates the server `Y.Doc` in a single transaction and records an `AIActionRecord` (`createdIds` + `previousObjects` before-state) in `yDoc.getMap("aiHistory")`.
   - Any editor can undo an AI action via the UI or `POST /api/boards/:boardId/ai/undo/:actionId`, which applies the inverse diff as a normal CRDT transaction synced to all connected clients.

---

## Project Structure

- `apps/web` — Next.js 15 App Router frontend, Canvas 2D whiteboard engine, Yjs client, AI & Comments sidebar, Export & Templates.
- `apps/server` — Fastify REST API, WebSocket Yjs CRDT server, Postgres/local persistence, Redis pub/sub, and async AI worker.
- `packages/shared` — Shared TypeScript types, Zod schemas, and role hierarchy (`owner > editor > commenter > viewer`).

---

## Feature Status

| Requirement | Status | Implementation |
| --- | --- | --- |
| **M1** Workspaces, boards, RBAC, share links | Done | Server-enforced roles (`owner`, `editor`, `commenter`, `viewer`) on REST & WS; owner-only delete |
| **M2** Infinite canvas, shapes, stickies, connectors, undo/redo | Done | Canvas 2D with pan/zoom, 8-handle flip-resize, straight/curved/elbow connectors, per-user `Y.UndoManager` |
| **M3** Realtime CRDT sync, live cursors, offline merge | Done | Yjs `Y.Doc` + `y-websocket` + `y-indexeddb` + `Awareness` |
| **M4** Snapshot compaction, version history, <2s at 2k objects | Done | `board_updates` compacted to `board_snapshots` every 50 updates; live CRDT restore |
| **M5** Comments, `@mentions`, notifications | Done | Inline canvas comment pins, threaded replies, `@mentions`, unread notifications |
| **M6** AI Facilitator (cluster, diagram, summary, undoable) | Done | Async job queue with live progress, Groq/Gemini + fallback, undoable via `aiHistory` |
| **G1** Export PNG, SVG, PDF & Templates | Done | Client-side PNG/SVG/PDF (`jsPDF`) + Retrospective & User Journey templates |
| **G2** Smooth panning at 2,000 objects | Done | Viewport AABB culling + `requestAnimationFrame` coalesced updates |
| **Bonus** Voice-to-sticky, AI Design Critique, Redis Pub/Sub | Done | Web Speech API, AI Architect comments on objects, Redis `mirro:board:*` sync |

---

## Test Logins & Eval Hooks

- **Instant Guest (UI)**: Click **Continue as Instant Guest** on the login screen (guest data is automatically erased on Sign Out).
- **Email/Password**: Register any account on the login screen.
- **Automated Eval Session**: `POST /api/eval/session` (with `ENABLE_EVAL_HOOKS=true`) creates a board with 4 users and returns `{ board_id, owner_token, editor_token, commenter_token, viewer_token }`.

---

## AI Usage Log

- **AI Coding Assistant**: Used during development for scaffolding the monorepo, TypeScript types, Canvas 2D rendering, Yjs CRDT integration, and test suite; all architecture, API contracts, and code were reviewed and verified locally and via automated tests.
- **Runtime AI Facilitator**: Uses Groq (`llama-3.1-8b-instant` / free-tier Llama models) or Google Gemini (`gemini-2.0-flash`) with a deterministic fallback for clustering, text-to-diagram, board summaries, and system design critique.

---

## Local Development

1. **Configure environment files** (already created and gitignored):
   - Backend: `apps/server/.env` (see `apps/server/.env.example` for all options)
   - Frontend: `apps/web/.env.local` (see `apps/web/.env.example`)
2. **Install & Run**:
   ```bash
   pnpm install
   pnpm dev
   ```
   - Web client: `http://localhost:3001`
   - Server & WebSocket: `http://localhost:4000`
   - If `DATABASE_URL` is blank locally, the server automatically uses a zero-config file store in `apps/server/data/`.

---

## Automated Tests & Performance Benchmark

```bash
pnpm test
```

Covers:
- Eval session hook (`POST /api/eval/session`) and server-side RBAC (`viewer` / `commenter` blocked on REST & WebSocket)
- REST `/api/boards/:id/objects` mutations propagating live to WebSocket CRDT clients
- 6 concurrent WebSocket editors + offline edit merge
- 2,000-object board load (<2s) and live Version History restore
- Comments, `@mentions`, notifications, and async AI Facilitator (cluster, diagram, summary, critique, undo)

---

## API & Eval Test Hooks

When `ENABLE_EVAL_HOOKS=true`:
- `POST /api/eval/session` → returns `{ board_id, owner_token, editor_token, commenter_token, viewer_token }`
- `GET /api/boards/{board_id}/objects` → returns `{ objects: [...] }`
- `POST /api/boards/{board_id}/objects` → creates object through CRDT, returns `{ id, object }`
- `PATCH /api/boards/{board_id}/objects/{id}` → updates object fields through CRDT

All board endpoints require `Authorization: Bearer <token>`.

---

## Production Deployment (Vercel + Render + Neon/Supabase)

1. **Database (Neon or Supabase)**: Create a free PostgreSQL database and copy `DATABASE_URL`. Tables auto-create on server startup.
2. **Realtime & API Server (Render)**:
   - Connect your public GitHub repo using `render.yaml`.
   - Set `DATABASE_URL`, `JWT_SECRET`, `ENABLE_EVAL_HOOKS=true`, and `GROQ_API_KEY` or `GEMINI_API_KEY` (plus optional `REDIS_URL`).
3. **Web Client (Vercel)**:
   - Import the repo in Vercel with Root Directory `apps/web`.
   - Set:
     - `API_BACKEND_URL=https://<your-render-service>.onrender.com`
     - `NEXT_PUBLIC_WS_URL=wss://<your-render-service>.onrender.com/ws/board`
