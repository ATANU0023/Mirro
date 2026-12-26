import crypto from "node:crypto";
import { config } from "./config.js";
import type { RoomManager } from "./crdt.js";
import type { Database } from "./db.js";
import type { AIJobStatus, BoardObject, BoardComment } from "@mirro/shared";

interface ClusterGroup {
  theme: string;
  color: string;
  objectIds: string[];
}

interface DiagramSpec {
  title?: string;
  groups?: Array<{
    layer: number;
    label: string;
    color?: string;
  }>;
  nodes: Array<{
    key: string;
    label: string;
    type: "rect" | "ellipse" | "sticky";
    shapeKind?: "rect" | "diamond" | "triangle" | "hexagon" | "star" | "cloud";
    layer: number;
    color?: string;
  }>;
  edges: Array<{
    from: string;
    to: string;
    label?: string;
    style?: "straight" | "curved" | "elbow";
  }>;
}

const CLUSTER_COLORS = ["#FEF08A", "#BFDBFE", "#BBF7D0", "#FBCFE8", "#DDD6FE", "#FED7AA"];

let cachedGroqModels: string[] | null = null;

async function getGroqModels(apiKey: string): Promise<string[]> {
  if (cachedGroqModels) return cachedGroqModels;
  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id: string }> };
      const models = (data.data ?? [])
        .map((m) => m.id)
        .filter(
          (id) =>
            !id.includes("whisper") &&
            !id.includes("guard") &&
            !id.includes("tts") &&
            !id.includes("safeguard")
        );
      // Rank fast, high-quota free-tier models first (avoid low-OTPM qwen3 if llama is available)
      const rank = (id: string) => {
        if (id.includes("llama-3.1-8b")) return 1;
        if (id.includes("llama-4")) return 2;
        if (id.includes("llama-3.3")) return 3;
        if (id.includes("llama")) return 4;
        if (id.includes("mixtral") || id.includes("gemma")) return 5;
        return 6;
      };
      models.sort((a, b) => rank(a) - rank(b));
      if (models.length > 0) {
        cachedGroqModels = models;
        console.log("[AI] Available Groq models (ordered):", models.slice(0, 4).join(", "));
        return models;
      }
    }
  } catch {
    // ignore
  }
  return ["llama-3.1-8b-instant"];
}

async function callLLMJson<T>(systemPrompt: string, userPrompt: string): Promise<T | null> {
  // 1. Try Groq (fast, free tier friendly; tries up to 2 models on 429/404)
  if (config.groqApiKey) {
    const models = await getGroqModels(config.groqApiKey);
    for (const model of models.slice(0, 2)) {
      try {
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.groqApiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: 0.2,
            max_tokens: 550,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
          const content = data.choices?.[0]?.message?.content;
          if (content) return JSON.parse(content) as T;
        } else {
          console.warn(`[AI] Groq (${model}) HTTP ${res.status}:`, await res.text());
        }
      } catch (err) {
        console.warn(`[AI] Groq (${model}) call failed:`, err);
      }
    }
  }

  // 2. Try Google Gemini
  if (config.geminiApiKey) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${config.geminiApiKey}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: `${systemPrompt}\n\nReturn ONLY valid JSON.\n\n${userPrompt}` }],
            },
          ],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return JSON.parse(text) as T;
      } else {
        console.warn("[AI] Gemini HTTP error:", res.status, await res.text());
      }
    } catch (err) {
      console.warn("[AI] Gemini call failed, using deterministic fallback:", err);
    }
  }

  return null;
}

export class AIWorker {
  private jobs = new Map<string, AIJobStatus>();
  private rooms: RoomManager;
  private db: Database;

  constructor(rooms: RoomManager, db: Database) {
    this.rooms = rooms;
    this.db = db;
  }

  getJob(jobId: string): AIJobStatus | null {
    return this.jobs.get(jobId) ?? null;
  }

  private updateJob(jobId: string, patch: Partial<AIJobStatus>) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    Object.assign(job, patch);
  }

  enqueueCluster(boardId: string, userId: string, objectIds?: string[]): AIJobStatus {
    const job: AIJobStatus = {
      id: crypto.randomUUID(),
      boardId,
      type: "cluster",
      status: "queued",
      progress: 10,
      message: "Queued sticky clustering job...",
      createdAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    setImmediate(() => this.runCluster(job.id, boardId, userId, objectIds));
    return job;
  }

  enqueueDiagram(boardId: string, userId: string, prompt: string): AIJobStatus {
    const job: AIJobStatus = {
      id: crypto.randomUUID(),
      boardId,
      type: "diagram",
      status: "queued",
      progress: 10,
      message: "Queued text-to-diagram job...",
      createdAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    setImmediate(() => this.runDiagram(job.id, boardId, userId, prompt));
    return job;
  }

  enqueueSummary(boardId: string, userId: string, addToCanvas = true): AIJobStatus {
    const job: AIJobStatus = {
      id: crypto.randomUUID(),
      boardId,
      type: "summary",
      status: "queued",
      progress: 10,
      message: "Queued board summary job...",
      createdAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    setImmediate(() => this.runSummary(job.id, boardId, userId, addToCanvas));
    return job;
  }

  enqueueCritique(boardId: string, userId: string): AIJobStatus {
    const job: AIJobStatus = {
      id: crypto.randomUUID(),
      boardId,
      type: "critique",
      status: "queued",
      progress: 10,
      message: "Queued system design critique...",
      createdAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    setImmediate(() => this.runCritique(job.id, boardId, userId));
    return job;
  }

  // ==========================================================================
  // 1. Cluster Sticky Notes into Labelled Themes
  // ==========================================================================
  private async runCluster(jobId: string, boardId: string, userId: string, objectIds?: string[]) {
    try {
      this.updateJob(jobId, { status: "analyzing", progress: 30, message: "Analyzing sticky notes..." });
      const room = await this.rooms.getOrLoadRoom(boardId);
      const allObjects = this.rooms.getObjects(room);
      const stickies = allObjects.filter(
        (o) => o.type === "sticky" && (!objectIds || objectIds.length === 0 || objectIds.includes(o.id))
      );

      if (stickies.length === 0) {
        this.updateJob(jobId, { status: "done", progress: 100, message: "No sticky notes found to cluster." });
        return;
      }

      this.updateJob(jobId, { status: "generating", progress: 60, message: "Grouping into themes..." });
      const llmResp = await callLLMJson<{ clusters: Array<{ theme: string; ids: string[] }> }>(
        `You are an expert workshop facilitator. Group the given sticky notes into 2 to 5 concise labelled themes.
Return JSON: { "clusters": [ { "theme": "Theme Name", "ids": ["id1", "id2"] } ] }. Every input id must appear in exactly one cluster.`,
        JSON.stringify(stickies.map((s) => ({ id: s.id, text: s.text })))
      );

      let groups: ClusterGroup[] = [];
      if (llmResp?.clusters && Array.isArray(llmResp.clusters) && llmResp.clusters.length > 0) {
        const seen = new Set<string>();
        groups = llmResp.clusters.map((c, idx) => {
          const validIds = c.ids.filter((id) => stickies.some((s) => s.id === id) && !seen.has(id));
          validIds.forEach((id) => seen.add(id));
          return {
            theme: c.theme || `Theme ${idx + 1}`,
            color: CLUSTER_COLORS[idx % CLUSTER_COLORS.length],
            objectIds: validIds,
          };
        }).filter((g) => g.objectIds.length > 0);

        const missing = stickies.filter((s) => !seen.has(s.id));
        if (missing.length > 0) {
          groups.push({
            theme: "Other",
            color: CLUSTER_COLORS[groups.length % CLUSTER_COLORS.length],
            objectIds: missing.map((m) => m.id),
          });
        }
      } else {
        // Deterministic keyword-based clustering fallback
        const buckets = new Map<string, string[]>();
        for (const s of stickies) {
          const t = (s.text || "").toLowerCase();
          let theme = "General Ideas";
          if (t.includes("bug") || t.includes("slow") || t.includes("error") || t.includes("fix")) {
            theme = "Issues & Bugs";
          } else if (t.includes("ui") || t.includes("ux") || t.includes("design") || t.includes("user")) {
            theme = "User Experience";
          } else if (t.includes("api") || t.includes("db") || t.includes("cache") || t.includes("scale") || t.includes("server")) {
            theme = "Architecture & Infra";
          } else if (t.includes("test") || t.includes("deploy") || t.includes("ci") || t.includes("doc")) {
            theme = "Engineering & Ops";
          }
          const arr = buckets.get(theme) ?? [];
          arr.push(s.id);
          buckets.set(theme, arr);
        }
        let idx = 0;
        for (const [theme, ids] of buckets.entries()) {
          groups.push({ theme, color: CLUSTER_COLORS[idx++ % CLUSTER_COLORS.length], objectIds: ids });
        }
      }

      this.updateJob(jobId, { status: "applying", progress: 85, message: "Arranging clusters on canvas..." });

      const aiActionId = crypto.randomUUID();
      const createdIds: string[] = [];
      const previousObjects: Record<string, BoardObject | null> = {};

      // Place clustered theme frames in a clean, non-overlapping area to the right of existing non-clustered objects
      const otherObjects = allObjects.filter((o) => !stickies.some((s) => s.id === o.id));
      let cursorX =
        otherObjects.length > 0
          ? Math.max(...otherObjects.map((o) => o.x + o.w)) + 120
          : 120;
      const startY =
        otherObjects.length > 0
          ? Math.min(...otherObjects.map((o) => o.y))
          : 120;

      room.doc.transact(() => {
        for (const group of groups) {
          const cols = Math.min(2, group.objectIds.length);
          const rows = Math.ceil(group.objectIds.length / cols);
          const frameW = cols * 220 + 60;
          const frameH = rows * 180 + 90;

          const frame = this.rooms.createObject(
            room,
            {
              type: "frame",
              x: cursorX,
              y: startY,
              w: frameW,
              h: frameH,
              text: group.theme,
              color: "#F8FAFC",
              strokeColor: "#64748B",
              zIndex: 1,
            },
            userId,
            "ai"
          );
          createdIds.push(frame.id);

          group.objectIds.forEach((id, i) => {
            const existing = this.rooms.getObject(room, id);
            if (!existing) return;
            previousObjects[id] = { ...existing };
            const col = i % cols;
            const row = Math.floor(i / cols);
            this.rooms.patchObject(
              room,
              id,
              {
                x: cursorX + 30 + col * 220,
                y: startY + 60 + row * 180,
                color: group.color,
                frameId: frame.id,
                zIndex: Date.now() + i,
              },
              "ai"
            );
          });

          cursorX += frameW + 60;
        }
      }, "ai");

      this.rooms.recordAIAction(room, {
        id: aiActionId,
        type: "cluster",
        label: `Clustered ${stickies.length} stickies into ${groups.length} themes`,
        createdIds,
        previousObjects,
        createdAt: Date.now(),
      });

      this.updateJob(jobId, {
        status: "done",
        progress: 100,
        message: `Clustered ${stickies.length} sticky notes into ${groups.length} themes.`,
        result: { createdIds, aiActionId },
      });
    } catch (err) {
      this.updateJob(jobId, { status: "error", progress: 100, message: "Clustering failed", error: String(err) });
    }
  }

  // ==========================================================================
  // 2. Text to Diagram
  // ==========================================================================
  private async runDiagram(jobId: string, boardId: string, userId: string, prompt: string) {
    try {
      this.updateJob(jobId, { status: "analyzing", progress: 25, message: "Designing diagram structure..." });
      const room = await this.rooms.getOrLoadRoom(boardId);

      this.updateJob(jobId, { status: "generating", progress: 55, message: "Designing architecture layers and connectors..." });
      const llmSpec = await callLLMJson<DiagramSpec>(
        `You are a staff system architect and visual diagram designer. Given a prompt, generate a clean, visually balanced, production-grade architecture or flow diagram.
Return JSON:
{
  "title": "Short Diagram Title",
  "groups": [ { "layer": 0, "label": "Clients & Edge", "color": "#F8FAFC" }, { "layer": 1, "label": "API & Services", "color": "#F0F9FF" }, { "layer": 2, "label": "Data & Async", "color": "#F0FDF4" } ],
  "nodes": [
    { "key": "client", "label": "Web / Mobile", "type": "ellipse", "layer": 0, "color": "#E0E7FF" },
    { "key": "lb", "label": "API Gateway / LB", "type": "rect", "shapeKind": "diamond", "layer": 1, "color": "#FEF08A" },
    { "key": "svc", "label": "Core Service", "type": "rect", "shapeKind": "rect", "layer": 1, "color": "#DBEAFE" },
    { "key": "db", "label": "Primary DB", "type": "ellipse", "layer": 2, "color": "#DCFCE7" }
  ],
  "edges": [ { "from": "client", "to": "lb", "label": "HTTPS", "style": "curved" } ]
}
Rules:
- Use 5 to 10 well-named nodes across layers 0..3.
- Use "shapeKind": "diamond" for gateways/routers/decisions, "ellipse" for clients/DBs/caches, "rect" for services, "sticky" for key notes.
- Use harmonious pastel colors: #E0E7FF, #DBEAFE, #DCFCE7, #FEF08A, #FBCFE8, #EDE9FE, #FED7AA.
- Prefer "curved" or "elbow" edge styles with concise 1-2 word labels.`,
        prompt
      );

      const spec: DiagramSpec =
        llmSpec?.nodes?.length
          ? llmSpec
          : this.fallbackDiagram(prompt);

      this.updateJob(jobId, { status: "applying", progress: 85, message: "Rendering diagram onto canvas..." });

      const aiActionId = crypto.randomUUID();
      const createdIds: string[] = [];
      const keyToObj = new Map<string, BoardObject>();

      // Place cleanly to the right of existing objects
      const existing = this.rooms.getObjects(room);
      const baseX = existing.length > 0 ? Math.max(...existing.map((o) => o.x + o.w)) + 140 : 120;
      const baseY = 120;

      // Group nodes by layer
      const layers = new Map<number, DiagramSpec["nodes"]>();
      for (const node of spec.nodes) {
        const l = Number.isFinite(node.layer) ? node.layer : 0;
        const arr = layers.get(l) ?? [];
        arr.push(node);
        layers.set(l, arr);
      }

      const sortedLayers = Array.from(layers.keys()).sort((a, b) => a - b);
      const maxRows = Math.max(1, ...sortedLayers.map((l) => (layers.get(l) ?? []).length));
      const colStep = 300;
      const rowStep = 145;
      const totalHeight = maxRows * rowStep;

      room.doc.transact(() => {
        // Optional outer title or layer frames
        sortedLayers.forEach((layerIdx, colIdx) => {
          const nodesInLayer = layers.get(layerIdx) ?? [];
          const colX = baseX + colIdx * colStep;
          const groupMeta = spec.groups?.find((g) => g.layer === layerIdx);
          const layerH = Math.max(200, nodesInLayer.length * rowStep + 50);
          const layerTop = baseY + (totalHeight - layerH) / 2;

          if (groupMeta) {
            const frame = this.rooms.createObject(
              room,
              {
                type: "frame",
                x: colX - 28,
                y: layerTop - 42,
                w: 246,
                h: layerH + 34,
                text: groupMeta.label,
                color: groupMeta.color || "#F8FAFC",
                strokeColor: "#94A3B8",
                zIndex: 1,
              },
              userId,
              "ai"
            );
            createdIds.push(frame.id);
          }

          const nodesHeight = nodesInLayer.length * rowStep - 45;
          const startY = baseY + (totalHeight - nodesHeight) / 2;

          nodesInLayer.forEach((node, rowIdx) => {
            const x = colX;
            const y = startY + rowIdx * rowStep;
            const isDiamond = node.shapeKind === "diamond";
            const created = this.rooms.createObject(
              room,
              {
                type: node.type === "ellipse" ? "ellipse" : node.type === "sticky" ? "sticky" : "rect",
                shapeKind: node.type === "rect" ? (node.shapeKind ?? "rect") : undefined,
                x,
                y,
                w: isDiamond ? 190 : 190,
                h: isDiamond ? 105 : 88,
                text: node.label,
                color: node.color || (node.type === "ellipse" ? "#DCFCE7" : "#DBEAFE"),
                strokeColor: "#1E293B",
                fontSize: 14,
              },
              userId,
              "ai"
            );
            keyToObj.set(node.key, created);
            createdIds.push(created.id);
          });
        });

        for (const edge of spec.edges || []) {
          const fromObj = keyToObj.get(edge.from);
          const toObj = keyToObj.get(edge.to);
          if (!fromObj || !toObj) continue;
          const conn = this.rooms.createObject(
            room,
            {
              type: "connector",
              x: fromObj.x + fromObj.w,
              y: fromObj.y + fromObj.h / 2,
              x2: toObj.x,
              y2: toObj.y + toObj.h / 2,
              w: Math.abs(toObj.x - (fromObj.x + fromObj.w)),
              h: Math.abs(toObj.y + toObj.h / 2 - (fromObj.y + fromObj.h / 2)),
              fromId: fromObj.id,
              toId: toObj.id,
              text: edge.label || "",
              connectorType: edge.style ?? "curved",
              arrowHead: "end",
              lineStyle: "solid",
              strokeColor: "#334155",
            },
            userId,
            "ai"
          );
          createdIds.push(conn.id);
        }
      }, "ai");

      this.rooms.recordAIAction(room, {
        id: aiActionId,
        type: "diagram",
        label: `Diagram: ${prompt.slice(0, 40)}`,
        createdIds,
        previousObjects: {},
        createdAt: Date.now(),
      });

      this.updateJob(jobId, {
        status: "done",
        progress: 100,
        message: `Generated ${spec.nodes.length} nodes and ${spec.edges?.length ?? 0} connectors.`,
        result: { createdIds, aiActionId },
      });
    } catch (err) {
      this.updateJob(jobId, { status: "error", progress: 100, message: "Diagram generation failed", error: String(err) });
    }
  }

  private fallbackDiagram(prompt: string): DiagramSpec {
    const lower = prompt.toLowerCase();
    if (lower.includes("url") || lower.includes("short")) {
      return {
        title: "URL Shortener Architecture",
        groups: [
          { layer: 0, label: "Clients & Edge", color: "#F8FAFC" },
          { layer: 1, label: "Routing", color: "#FEFCE8" },
          { layer: 2, label: "Core Services", color: "#EFF6FF" },
          { layer: 3, label: "Storage & Analytics", color: "#F0FDF4" },
        ],
        nodes: [
          { key: "client", label: "Web / Mobile", type: "ellipse", layer: 0, color: "#E0E7FF" },
          { key: "lb", label: "Load Balancer", type: "rect", shapeKind: "diamond", layer: 1, color: "#FEF08A" },
          { key: "api", label: "Shortener API", type: "rect", shapeKind: "rect", layer: 2, color: "#DBEAFE" },
          { key: "analytics", label: "Click Events", type: "sticky", layer: 2, color: "#FED7AA" },
          { key: "cache", label: "Redis Cache", type: "ellipse", layer: 3, color: "#FBCFE8" },
          { key: "db", label: "Postgres DB", type: "ellipse", layer: 3, color: "#DCFCE7" },
        ],
        edges: [
          { from: "client", to: "lb", label: "HTTPS", style: "curved" },
          { from: "lb", to: "api", label: "Route", style: "curved" },
          { from: "api", to: "cache", label: "Lookup", style: "curved" },
          { from: "api", to: "db", label: "Persist", style: "curved" },
          { from: "api", to: "analytics", label: "Async", style: "elbow" },
        ],
      };
    }

    if (lower.includes("chat") || lower.includes("websocket") || lower.includes("messag")) {
      return {
        title: "Realtime Chat Architecture",
        groups: [
          { layer: 0, label: "Clients", color: "#F8FAFC" },
          { layer: 1, label: "WebSocket Edge", color: "#FEFCE8" },
          { layer: 2, label: "Pub/Sub & Fanout", color: "#EFF6FF" },
          { layer: 3, label: "Persistence", color: "#F0FDF4" },
        ],
        nodes: [
          { key: "sender", label: "Sender Client", type: "ellipse", layer: 0, color: "#E0E7FF" },
          { key: "receiver", label: "Receiver Client", type: "ellipse", layer: 0, color: "#E0E7FF" },
          { key: "ws", label: "WS Gateway", type: "rect", shapeKind: "diamond", layer: 1, color: "#FEF08A" },
          { key: "redis", label: "Redis Pub/Sub", type: "rect", shapeKind: "rect", layer: 2, color: "#FBCFE8" },
          { key: "presence", label: "Presence Store", type: "sticky", layer: 2, color: "#FED7AA" },
          { key: "db", label: "Message DB", type: "ellipse", layer: 3, color: "#DCFCE7" },
        ],
        edges: [
          { from: "sender", to: "ws", label: "WSS", style: "curved" },
          { from: "ws", to: "redis", label: "Publish", style: "curved" },
          { from: "redis", to: "ws", label: "Broadcast", style: "curved" },
          { from: "ws", to: "receiver", label: "Deliver", style: "curved" },
          { from: "ws", to: "presence", label: "Heartbeat", style: "elbow" },
          { from: "redis", to: "db", label: "Archive", style: "curved" },
        ],
      };
    }

    if (lower.includes("auth") || lower.includes("oauth") || lower.includes("jwt") || lower.includes("login")) {
      return {
        title: "OAuth2 & JWT Auth Flow",
        groups: [
          { layer: 0, label: "User & App", color: "#F8FAFC" },
          { layer: 1, label: "Auth Server", color: "#FEFCE8" },
          { layer: 2, label: "Token Service", color: "#EFF6FF" },
          { layer: 3, label: "Protected API", color: "#F0FDF4" },
        ],
        nodes: [
          { key: "browser", label: "Browser SPA", type: "ellipse", layer: 0, color: "#E0E7FF" },
          { key: "oauth", label: "OAuth Provider", type: "rect", shapeKind: "diamond", layer: 1, color: "#FEF08A" },
          { key: "authsvc", label: "Auth Service", type: "rect", layer: 2, color: "#DBEAFE" },
          { key: "jwt", label: "JWT + Refresh", type: "sticky", layer: 2, color: "#EDE9FE" },
          { key: "api", label: "Resource API", type: "rect", layer: 3, color: "#DCFCE7" },
          { key: "users", label: "Users DB", type: "ellipse", layer: 3, color: "#FBCFE8" },
        ],
        edges: [
          { from: "browser", to: "oauth", label: "Authorize", style: "curved" },
          { from: "oauth", to: "authsvc", label: "Auth Code", style: "curved" },
          { from: "authsvc", to: "jwt", label: "Sign", style: "elbow" },
          { from: "authsvc", to: "users", label: "Verify", style: "curved" },
          { from: "browser", to: "api", label: "Bearer JWT", style: "curved" },
        ],
      };
    }

    return {
      title: "System Architecture",
      groups: [
        { layer: 0, label: "Clients", color: "#F8FAFC" },
        { layer: 1, label: "Gateway", color: "#FEFCE8" },
        { layer: 2, label: "Services", color: "#EFF6FF" },
        { layer: 3, label: "Data", color: "#F0FDF4" },
      ],
      nodes: [
        { key: "user", label: "User", type: "ellipse", layer: 0, color: "#E0E7FF" },
        { key: "gateway", label: "API Gateway", type: "rect", shapeKind: "diamond", layer: 1, color: "#FEF08A" },
        { key: "service", label: "Core Service", type: "rect", layer: 2, color: "#DBEAFE" },
        { key: "worker", label: "Async Worker", type: "rect", layer: 2, color: "#EDE9FE" },
        { key: "db", label: "Database", type: "ellipse", layer: 3, color: "#DCFCE7" },
      ],
      edges: [
        { from: "user", to: "gateway", label: "Request", style: "curved" },
        { from: "gateway", to: "service", label: "Dispatch", style: "curved" },
        { from: "service", to: "worker", label: "Enqueue", style: "elbow" },
        { from: "service", to: "db", label: "Read/Write", style: "curved" },
      ],
    };
  }

  // ==========================================================================
  // 3. Board Summary with Action Items
  // ==========================================================================
  private async runSummary(jobId: string, boardId: string, userId: string, addToCanvas: boolean) {
    try {
      this.updateJob(jobId, { status: "analyzing", progress: 30, message: "Reading board objects..." });
      const room = await this.rooms.getOrLoadRoom(boardId);
      const objects = this.rooms.getObjects(room);

      this.updateJob(jobId, { status: "generating", progress: 65, message: "Synthesizing summary and action items..." });
      const textItems = objects
        .filter((o) => o.text && o.text.trim().length > 0)
        .map((o) => `[${o.type}] ${o.text.trim()}`);

      const llmResp = await callLLMJson<{ summary: string; actionItems: string[] }>(
        `Summarize the whiteboard content concisely and list 3-5 concrete action items.
Return JSON: { "summary": "...", "actionItems": ["..."] }.`,
        textItems.join("\n") || "Empty board"
      );

      const summary =
        llmResp?.summary ||
        `Board contains ${objects.length} objects (${objects.filter((o) => o.type === "sticky").length} stickies, ${objects.filter((o) => o.type === "frame").length} frames).`;
      const actionItems =
        llmResp?.actionItems?.length
          ? llmResp.actionItems
          : [
              "Review grouped themes and prioritize top items",
              "Assign owners to open questions",
              "Schedule follow-up checkpoint",
            ];

      const createdIds: string[] = [];
      const aiActionId = crypto.randomUUID();

      if (addToCanvas) {
        this.updateJob(jobId, { status: "applying", progress: 90, message: "Adding summary card to board..." });
        const maxX = objects.length > 0 ? Math.max(...objects.map((o) => o.x + o.w)) + 80 : 120;
        const cardText = `AI Summary:\n${summary}\n\nAction Items:\n${actionItems.map((a, i) => `${i + 1}. ${a}`).join("\n")}`;
        const card = this.rooms.createObject(
          room,
          {
            type: "sticky",
            x: maxX,
            y: 100,
            w: 320,
            h: 260,
            text: cardText,
            color: "#DDD6FE",
          },
          userId,
          "ai"
        );
        createdIds.push(card.id);
        this.rooms.recordAIAction(room, {
          id: aiActionId,
          type: "summary",
          label: "AI Board Summary",
          createdIds,
          previousObjects: {},
          createdAt: Date.now(),
        });
      }

      this.updateJob(jobId, {
        status: "done",
        progress: 100,
        message: "Board summary ready.",
        result: { summary, actionItems, createdIds, aiActionId },
      });
    } catch (err) {
      this.updateJob(jobId, { status: "error", progress: 100, message: "Summary failed", error: String(err) });
    }
  }

  // ==========================================================================
  // 4. Bonus: AI "Critique my system design" leaving comments on objects
  // ==========================================================================
  private async runCritique(jobId: string, boardId: string, _userId: string) {
    try {
      this.updateJob(jobId, { status: "analyzing", progress: 30, message: "Inspecting system architecture..." });
      const room = await this.rooms.getOrLoadRoom(boardId);
      const objects = this.rooms
        .getObjects(room)
        .filter((o) => o.type !== "connector" && o.type !== "frame");

      if (objects.length === 0) {
        this.updateJob(jobId, { status: "done", progress: 100, message: "Add some components first for AI critique." });
        return;
      }

      this.updateJob(jobId, { status: "generating", progress: 65, message: "Generating architectural critique..." });
      const llmResp = await callLLMJson<{ critiques: Array<{ objectId: string; comment: string }> }>(
        `You are a staff systems architect reviewing a system design whiteboard.
Pick 2 to 4 components and provide constructive, specific critique (single points of failure, caching, rate limiting, scaling, consistency).
Return JSON: { "critiques": [ { "objectId": "...", "comment": "..." } ] }.`,
        JSON.stringify(objects.slice(0, 30).map((o) => ({ id: o.id, type: o.type, text: o.text })))
      );

      const critiques =
        llmResp?.critiques?.length
          ? llmResp.critiques
          : objects.slice(0, 2).map((o) => ({
              objectId: o.id,
              comment: `Consider adding redundancy, health checks, and rate limiting around "${o.text || o.type}" to avoid a single point of failure.`,
            }));

      this.updateJob(jobId, { status: "applying", progress: 90, message: "Posting critique comments..." });
      const createdIds: string[] = [];
      for (const c of critiques) {
        const target = objects.find((o) => o.id === c.objectId) ?? objects[0];
        const comment: BoardComment = {
          id: crypto.randomUUID(),
          boardId,
          objectId: target.id,
          // Relative offset from target's top-left corner so pin stays attached to the shape
          x: Math.max(16, target.w - 14),
          y: 12,
          authorId: "ai-architect",
          authorName: "AI Architect",
          body: c.comment,
          mentions: [],
          resolved: false,
          createdAt: Date.now(),
        };
        await this.db.createComment(comment);
        createdIds.push(comment.id);
      }

      this.updateJob(jobId, {
        status: "done",
        progress: 100,
        message: `Posted ${createdIds.length} architectural critique comments.`,
        result: { createdIds },
      });
    } catch (err) {
      this.updateJob(jobId, { status: "error", progress: 100, message: "Critique failed", error: String(err) });
    }
  }
}
