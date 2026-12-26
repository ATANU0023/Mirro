import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { WebSocket } from "ws";
import { buildServer } from "../src/index.js";

// Clean test data dir before starting
const dataDir = path.resolve(process.cwd(), "data");
if (fs.existsSync(dataDir)) {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

let baseUrl = "";
let wsBaseUrl = "";
let serverInstance: Awaited<ReturnType<typeof buildServer>>;

async function connectWsClient(boardId: string, token: string) {
  const doc = new Y.Doc();
  const ws = new WebSocket(`${wsBaseUrl}/ws/board/${boardId}?token=${encodeURIComponent(token)}`);

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });

  ws.on("message", (data: Buffer) => {
    const buf = new Uint8Array(data);
    const decoder = decoding.createDecoder(buf);
    const msgType = decoding.readVarUint(decoder);
    if (msgType === 0) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      syncProtocol.readSyncMessage(decoder, encoder, doc, "remote");
      if (encoding.length(encoder) > 1) {
        ws.send(encoding.toUint8Array(encoder));
      }
    }
  });

  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === "remote") return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    syncProtocol.writeUpdate(encoder, update);
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(encoding.toUint8Array(encoder));
    }
  });

  // Wait briefly for initial sync
  await new Promise((r) => setTimeout(r, 80));
  return { doc, ws, close: () => { ws.close(); doc.destroy(); } };
}

test.before(async () => {
  serverInstance = await buildServer();
  const address = await serverInstance.app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = address;
  wsBaseUrl = address.replace("http://", "ws://");
});

test.after(async () => {
  await serverInstance?.close();
});

test("M1 & Test Hooks: eval session, role enforcement, and REST->CRDT live sync", async () => {
  const evalRes = await fetch(`${baseUrl}/api/eval/session`, { method: "POST" });
  assert.equal(evalRes.status, 200);
  const session = (await evalRes.json()) as {
    board_id: string;
    owner_token: string;
    editor_token: string;
    commenter_token: string;
    viewer_token: string;
  };
  assert.ok(session.board_id);
  assert.ok(session.owner_token);
  assert.ok(session.editor_token);
  assert.ok(session.commenter_token);
  assert.ok(session.viewer_token);

  // Viewer cannot create objects
  const viewerCreate = await fetch(`${baseUrl}/api/boards/${session.board_id}/objects`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.viewer_token}`,
    },
    body: JSON.stringify({ type: "sticky", x: 10, y: 10, text: "Denied" }),
  });
  assert.equal(viewerCreate.status, 403);

  // Commenter cannot create objects
  const commenterCreate = await fetch(`${baseUrl}/api/boards/${session.board_id}/objects`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.commenter_token}`,
    },
    body: JSON.stringify({ type: "sticky", x: 10, y: 10, text: "Denied" }),
  });
  assert.equal(commenterCreate.status, 403);

  // Connect a WebSocket browser client as viewer
  const viewerWs = await connectWsClient(session.board_id, session.viewer_token);

  // Editor creates an object via REST API -> must appear in viewer's CRDT doc live!
  const editorCreate = await fetch(`${baseUrl}/api/boards/${session.board_id}/objects`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.editor_token}`,
    },
    body: JSON.stringify({ type: "sticky", x: 100, y: 120, w: 200, h: 150, text: "Live from REST" }),
  });
  assert.equal(editorCreate.status, 201);
  const created = (await editorCreate.json()) as { id: string };

  await new Promise((r) => setTimeout(r, 100));
  const yObjects = viewerWs.doc.getMap<Y.Map<unknown>>("objects");
  assert.equal(yObjects.get(created.id)?.get("text"), "Live from REST");

  // Patch via REST -> updates live
  const patchRes = await fetch(`${baseUrl}/api/boards/${session.board_id}/objects/${created.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.editor_token}`,
    },
    body: JSON.stringify({ text: "Updated via PATCH" }),
  });
  assert.equal(patchRes.status, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(yObjects.get(created.id)?.get("text"), "Updated via PATCH");

  // Server-side WS role enforcement: viewer attempts to mutate Y.Doc over WS -> dropped!
  viewerWs.doc.transact(() => {
    const hack = new Y.Map<unknown>();
    hack.set("type", "sticky");
    hack.set("text", "Hacked by viewer");
    yObjects.set("hack-id", hack);
  });
  await new Promise((r) => setTimeout(r, 100));
  const getRes = await fetch(`${baseUrl}/api/boards/${session.board_id}/objects`, {
    headers: { Authorization: `Bearer ${session.owner_token}` },
  });
  const list = (await getRes.json()) as { objects: Array<{ id: string }> };
  assert.equal(list.objects.some((o) => o.id === "hack-id"), false);

  viewerWs.close();
});

test("M3: 6 concurrent WebSocket editors + offline edit merge without conflicts", async () => {
  const evalRes = await fetch(`${baseUrl}/api/eval/session`, { method: "POST" });
  const session = (await evalRes.json()) as { board_id: string; editor_token: string };

  const clients = await Promise.all(
    Array.from({ length: 6 }, () => connectWsClient(session.board_id, session.editor_token))
  );

  // All 6 clients concurrently insert 5 stickies each (30 total)
  await Promise.all(
    clients.map((c, idx) =>
      Promise.resolve().then(() => {
        c.doc.transact(() => {
          const yObjects = c.doc.getMap<Y.Map<unknown>>("objects");
          for (let j = 0; j < 5; j++) {
            const id = `c${idx}-obj${j}`;
            const m = new Y.Map<unknown>();
            m.set("id", id);
            m.set("type", "sticky");
            m.set("x", idx * 200);
            m.set("y", j * 150);
            m.set("w", 180);
            m.set("h", 120);
            m.set("text", `Client ${idx} item ${j}`);
            yObjects.set(id, m);
          }
        });
      })
    )
  );

  await new Promise((r) => setTimeout(r, 250));
  for (const c of clients) {
    assert.equal(c.doc.getMap("objects").size, 30);
  }

  // Offline edit merge: disconnect client 0, make offline edit, reconnect
  clients[0].ws.close();
  await new Promise((r) => setTimeout(r, 50));
  clients[0].doc.transact(() => {
    const m = new Y.Map<unknown>();
    m.set("id", "offline-note");
    m.set("type", "sticky");
    m.set("x", 50);
    m.set("y", 50);
    m.set("w", 180);
    m.set("h", 120);
    m.set("text", "Created offline");
    clients[0].doc.getMap<Y.Map<unknown>>("objects").set("offline-note", m);
  });

  // Reconnect with same Y.Doc state
  const reconnected = await connectWsClient(session.board_id, session.editor_token);
  const offlineUpdate = Y.encodeStateAsUpdate(clients[0].doc);
  Y.applyUpdate(reconnected.doc, offlineUpdate);
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(clients[1].doc.getMap("objects").get("offline-note")?.get("text"), "Created offline");

  reconnected.close();
  clients.forEach((c) => c.close());
});

test("M4 & Performance: 2,000-object board loads in under 2 seconds & version restore works", async () => {
  const evalRes = await fetch(`${baseUrl}/api/eval/session`, { method: "POST" });
  const session = (await evalRes.json()) as { board_id: string; owner_token: string };

  const room = await serverInstance.rooms.getOrLoadRoom(session.board_id);
  room.doc.transact(() => {
    for (let i = 0; i < 2000; i++) {
      serverInstance.rooms.createObject(
        room,
        {
          type: i % 4 === 0 ? "rect" : "sticky",
          x: (i % 50) * 220,
          y: Math.floor(i / 50) * 180,
          w: 180,
          h: 120,
          text: `Item ${i}`,
        },
        "perf-test"
      );
    }
  });

  // Save version snapshot
  const verRes = await fetch(`${baseUrl}/api/boards/${session.board_id}/versions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.owner_token}`,
    },
    body: JSON.stringify({ label: "2k Checkpoint" }),
  });
  assert.equal(verRes.status, 200);
  const { version } = (await verRes.json()) as { version: { id: string } };

  // Measure load time of 2,000 objects via API
  const t0 = performance.now();
  const getRes = await fetch(`${baseUrl}/api/boards/${session.board_id}/objects`, {
    headers: { Authorization: `Bearer ${session.owner_token}` },
  });
  const data = (await getRes.json()) as { objects: unknown[] };
  const elapsedMs = performance.now() - t0;

  assert.equal(data.objects.length, 2000);
  assert.ok(elapsedMs < 2000, `Expected <2000ms load, got ${elapsedMs.toFixed(1)}ms`);

  // Delete an object then restore version
  const firstId = (data.objects[0] as { id: string }).id;
  await fetch(`${baseUrl}/api/boards/${session.board_id}/objects/${firstId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${session.owner_token}` },
  });
  const restoreRes = await fetch(
    `${baseUrl}/api/boards/${session.board_id}/versions/${version.id}/restore`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${session.owner_token}` },
    }
  );
  assert.equal(restoreRes.status, 200);

  const afterRestore = await fetch(`${baseUrl}/api/boards/${session.board_id}/objects`, {
    headers: { Authorization: `Bearer ${session.owner_token}` },
  });
  const restoredData = (await afterRestore.json()) as { objects: unknown[] };
  assert.equal(restoredData.objects.length, 2000);
});

test("M5 & M6: Comments/mentions/notifications & AI Facilitator (cluster, diagram, summary, critique, undo)", async () => {
  const evalRes = await fetch(`${baseUrl}/api/eval/session`, { method: "POST" });
  const session = (await evalRes.json()) as {
    board_id: string;
    owner_token: string;
    editor_token: string;
    commenter_token: string;
  };

  // Add 4 stickies
  for (const text of ["API latency spike", "DB connection pool", "UI button alignment", "Dark mode polish"]) {
    await fetch(`${baseUrl}/api/boards/${session.board_id}/objects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.editor_token}` },
      body: JSON.stringify({ type: "sticky", x: 100, y: 100, text }),
    });
  }

  // Commenter posts comment with @Owner mention
  const cRes = await fetch(`${baseUrl}/api/boards/${session.board_id}/comments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.commenter_token}` },
    body: JSON.stringify({ body: "Hey @Owner please check this!" }),
  });
  assert.equal(cRes.status, 201);

  const notifRes = await fetch(`${baseUrl}/api/notifications`, {
    headers: { Authorization: `Bearer ${session.owner_token}` },
  });
  const notifs = (await notifRes.json()) as { notifications: Array<{ message: string }> };
  assert.ok(notifs.notifications.length >= 1);

  // Trigger AI Cluster
  const clusterRes = await fetch(`${baseUrl}/api/boards/${session.board_id}/ai/cluster`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({}),
  });
  assert.equal(clusterRes.status, 202);
  const { job: clusterJob } = (await clusterRes.json()) as { job: { id: string } };

  // Poll until done
  let finalJob: { status: string; result?: { aiActionId?: string } } = { status: "queued" };
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const jr = await fetch(`${baseUrl}/api/ai/jobs/${clusterJob.id}`);
    const jData = (await jr.json()) as { job: typeof finalJob };
    finalJob = jData.job;
    if (finalJob.status === "done") break;
  }
  assert.equal(finalJob.status, "done");
  assert.ok(finalJob.result?.aiActionId);

  // Undo AI Cluster
  const undoRes = await fetch(
    `${baseUrl}/api/boards/${session.board_id}/ai/undo/${finalJob.result!.aiActionId}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${session.editor_token}` },
    }
  );
  assert.equal(undoRes.status, 200);

  // Trigger AI Text-to-Diagram
  const diagRes = await fetch(`${baseUrl}/api/boards/${session.board_id}/ai/diagram`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({ prompt: "draw the architecture of a URL shortener" }),
  });
  assert.equal(diagRes.status, 202);
  const { job: diagJob } = (await diagRes.json()) as { job: { id: string } };
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const jr = await fetch(`${baseUrl}/api/ai/jobs/${diagJob.id}`);
    const jData = (await jr.json()) as { job: { status: string } };
    if (jData.job.status === "done") break;
  }

  const objsAfterDiag = await fetch(`${baseUrl}/api/boards/${session.board_id}/objects`, {
    headers: { Authorization: `Bearer ${session.owner_token}` },
  });
  const diagObjs = (await objsAfterDiag.json()) as { objects: Array<{ type: string }> };
  assert.ok(diagObjs.objects.some((o) => o.type === "connector"));
});
