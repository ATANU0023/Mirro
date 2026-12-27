"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import { apiFetch, getStoredToken, setStoredToken, getWsBase } from "@/lib/api";
import { BOARD_TEMPLATES } from "@/lib/templates";
import { exportBoardAsPNG, exportBoardAsSVG, exportBoardAsPDF } from "@/lib/export";
import {
  WhiteboardCanvas,
  type ToolMode,
  type CollaboratorPresence,
} from "@/components/WhiteboardCanvas";
import {
  hasRole,
  type BoardObject,
  type BoardObjectType,
  type BoardComment,
  type NotificationItem,
  type AIJobStatus,
  type AIActionRecord,
  type Role,
} from "@mirro/shared";
import {
  MousePointer2,
  Hand,
  StickyNote,
  Square,
  Circle,
  Type,
  ArrowUpRight,
  Frame,
  MessageSquare,
  Undo2,
  Redo2,
  Sparkles,
  Share2,
  History,
  Download,
  Bell,
  Mic,
  MicOff,
  LayoutTemplate,
  Wifi,
  WifiOff,
  ArrowLeft,
  Check,
  RotateCcw,
  X,
  Copy,
  PanelRightClose,
  PanelRightOpen,
  ChevronRight,
  Diamond,
  Triangle,
  Hexagon,
  Star,
  Cloud,
  Eye,
  EyeOff,
} from "lucide-react";

const CURSOR_COLORS = ["#EF4444", "#3B82F6", "#10B981", "#F59E0B", "#8B5CF6", "#EC4899"];

interface BoardInfo {
  board: { id: string; title: string };
  role: Role;
  members: Array<{ userId: string; name: string; email: string; role: Role }>;
}

interface VersionItem {
  id: string;
  label: string;
  createdAt: number;
}

export default function BoardPage() {
  const params = useParams<{ boardId: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const boardId = params.boardId;

  const [token, setToken] = useState<string | null>(null);
  const [boardInfo, setBoardInfo] = useState<BoardInfo | null>(null);
  const [userName, setUserName] = useState("Collaborator");
  const [userEmail, setUserEmail] = useState("");
  const [loadError, setLoadError] = useState("");
  const [showAuthPrompt, setShowAuthPrompt] = useState(false);
  const [modalAuthMode, setModalAuthMode] = useState<"login" | "register">("register");
  const [modalEmail, setModalEmail] = useState("");
  const [modalPassword, setModalPassword] = useState("");
  const [showModalPassword, setShowModalPassword] = useState(false);
  const [modalName, setModalName] = useState("");
  const [modalAuthError, setModalAuthError] = useState("");

  const [objects, setObjects] = useState<BoardObject[]>([]);
  const [comments, setComments] = useState<BoardComment[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [presences, setPresences] = useState<CollaboratorPresence[]>([]);
  const [followingClientId, setFollowingClientId] = useState<number | null>(null);
  const [connected, setConnected] = useState(false);

  const [tool, setTool] = useState<ToolMode>("select");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [zoom, setZoom] = useState(1);
  const [defaultFontSize, setDefaultFontSize] = useState(16);
  const [defaultLineStyle, setDefaultLineStyle] = useState<"solid" | "dashed" | "dotted">("solid");
  const [defaultConnectorType, setDefaultConnectorType] = useState<"straight" | "curved" | "elbow">("straight");
  const [defaultArrowHead, setDefaultArrowHead] = useState<"none" | "start" | "end" | "both">("end");
  const [defaultShapeKind, setDefaultShapeKind] = useState<"rect" | "diamond" | "triangle" | "hexagon" | "star" | "cloud">("rect");
  const [showMoreShapes, setShowMoreShapes] = useState(false);

  const [rightTab, setRightTab] = useState<"ai" | "comments" | null>("ai");
  const [diagramPrompt, setDiagramPrompt] = useState("");
  const [aiJob, setAiJob] = useState<AIJobStatus | null>(null);
  const [aiActions, setAiActions] = useState<AIActionRecord[]>([]);
  const [focusRequest, setFocusRequest] = useState<{ ids: string[]; seq: number } | null>(null);

  const [commentInput, setCommentInput] = useState("");
  const [commentTarget, setCommentTarget] = useState<{ x?: number; y?: number; objectId?: string } | null>(null);
  const [inlineComposer, setInlineComposer] = useState<{
    x: number;
    y: number;
    sx: number;
    sy: number;
    objectId?: string;
  } | null>(null);
  const [inlineCommentText, setInlineCommentText] = useState("");
  const [activeThread, setActiveThread] = useState<{ commentId: string; sx: number; sy: number } | null>(null);
  const [replyText, setReplyText] = useState("");

  const [showShare, setShowShare] = useState(false);
  const [shareUrl, setShareUrl] = useState("");
  const [shareRole, setShareRole] = useState<Role>("editor");
  const [copiedShare, setCopiedShare] = useState(false);

  const [showHistory, setShowHistory] = useState(false);
  const [versions, setVersions] = useState<VersionItem[]>([]);
  const [versionLabel, setVersionLabel] = useState("");

  const [showNotifs, setShowNotifs] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [listeningVoice, setListeningVoice] = useState(false);

  const docRef = useRef<Y.Doc | null>(null);
  const undoManagerRef = useRef<Y.UndoManager | null>(null);
  const providerRef = useRef<WebsocketProvider | null>(null);
  const canvasRefOut = useRef<HTMLCanvasElement | null>(null);

  // Resolve token (query param ?token= for automated eval or localStorage)
  useEffect(() => {
    const queryToken = searchParams.get("token");
    if (queryToken) {
      setStoredToken(queryToken);
      setToken(queryToken);
      return;
    }
    const stored = getStoredToken();
    if (stored) {
      setToken(stored);
      return;
    }
    // Auto-guest if visiting directly without token
    apiFetch<{ token: string }>("/api/auth/guest", {
      method: "POST",
      body: JSON.stringify({ name: "Guest" }),
    })
      .then((res) => {
        setStoredToken(res.token);
        setToken(res.token);
      })
      .catch(() => setLoadError("Authentication required"));
  }, [searchParams]);

  // Load board metadata, comments, notifications
  const refreshComments = useCallback(async () => {
    if (!token) return;
    try {
      const res = await apiFetch<{ comments: BoardComment[] }>(`/api/boards/${boardId}/comments`, {}, token);
      setComments(res.comments);
    } catch {
      // ignore
    }
  }, [boardId, token]);

  const refreshNotifications = useCallback(async () => {
    if (!token) return;
    try {
      const res = await apiFetch<{ notifications: NotificationItem[] }>("/api/notifications", {}, token);
      setNotifications(res.notifications);
    } catch {
      // ignore
    }
  }, [token]);

  useEffect(() => {
    if (!token || !boardId) return;
    Promise.all([
      apiFetch<{ user: { name: string; email: string } }>("/api/auth/me", {}, token),
      apiFetch<BoardInfo>(`/api/boards/${boardId}`, {}, token),
    ])
      .then(([me, info]) => {
        setUserName(me.user.name);
        setUserEmail(me.user.email);
        setBoardInfo(info);
        refreshComments();
        refreshNotifications();
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : "Failed to load board"));

    const interval = setInterval(() => {
      refreshComments();
      refreshNotifications();
    }, 4000);
    return () => clearInterval(interval);
  }, [token, boardId, refreshComments, refreshNotifications]);

  // Initialize Yjs CRDT Doc + IndexedDB offline persistence + WebsocketProvider
  useEffect(() => {
    if (!token || !boardId || !boardInfo) return;

    const doc = new Y.Doc();
    docRef.current = doc;

    const yObjects = doc.getMap<Y.Map<unknown>>("objects");
    const yAiHistory = doc.getMap<AIActionRecord>("aiHistory");

    const undoManager = new Y.UndoManager(yObjects, {
      trackedOrigins: new Set([null, "local"]),
    });
    undoManagerRef.current = undoManager;

    const syncObjectsToState = () => {
      const list: BoardObject[] = [];
      yObjects.forEach((yObj, id) => {
        const obj: Record<string, unknown> = { id };
        yObj.forEach((val, k) => {
          obj[k] = val;
        });
        list.push(obj as unknown as BoardObject);
      });
      list.sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
      setObjects(list);

      const actions: AIActionRecord[] = [];
      yAiHistory.forEach((rec) => actions.push(rec));
      actions.sort((a, b) => b.createdAt - a.createdAt);
      setAiActions(actions);
    };

    yObjects.observeDeep(syncObjectsToState);
    yAiHistory.observe(syncObjectsToState);

    // Offline persistence in IndexedDB
    const idb = new IndexeddbPersistence(`mirro-board-${boardId}`, doc);
    idb.on("synced", syncObjectsToState);

    // Realtime WebSocket CRDT sync
    const wsProvider = new WebsocketProvider(getWsBase(), boardId, doc, {
      params: { token },
    });
    providerRef.current = wsProvider;

    const myColor = CURSOR_COLORS[Math.floor(Math.random() * CURSOR_COLORS.length)];
    wsProvider.awareness.setLocalStateField("user", {
      name: userName,
      color: myColor,
    });

    wsProvider.on("status", (ev: { status: string }) => {
      setConnected(ev.status === "connected");
    });

    const updateAwareness = () => {
      const states: CollaboratorPresence[] = [];
      wsProvider.awareness.getStates().forEach((st, clientId) => {
        if (clientId === doc.clientID) return;
        const u = st.user as { name?: string; color?: string } | undefined;
        if (!u?.name) return;
        states.push({
          clientId,
          name: u.name,
          color: u.color || "#6366F1",
          cursor: st.cursor as { x: number; y: number } | undefined,
          viewport: st.viewport as { cx: number; cy: number; zoom: number } | undefined,
          selectedIds: st.selectedIds as string[] | undefined,
        });
      });
      setPresences(states);
      setFollowingClientId((curr) => (curr && !states.some((s) => s.clientId === curr) ? null : curr));
    };

    wsProvider.awareness.on("change", updateAwareness);

    return () => {
      wsProvider.awareness.off("change", updateAwareness);
      wsProvider.destroy();
      idb.destroy();
      undoManager.destroy();
      doc.destroy();
    };
  }, [token, boardId, boardInfo, userName]);

  // Update awareness selection
  useEffect(() => {
    providerRef.current?.awareness.setLocalStateField("selectedIds", selectedIds);
  }, [selectedIds]);

  const handleCursorMove = useCallback((x: number, y: number) => {
    providerRef.current?.awareness.setLocalStateField("cursor", { x, y });
  }, []);

  const handleViewportChange = useCallback((cx: number, cy: number, z: number) => {
    providerRef.current?.awareness.setLocalStateField("viewport", { cx, cy, zoom: z });
  }, []);

  const handleCreateObject = useCallback(
    (input: {
      type: BoardObjectType;
      x: number;
      y: number;
      w?: number;
      h?: number;
      x2?: number;
      y2?: number;
      fromId?: string;
      toId?: string;
      text?: string;
      color?: string;
      strokeColor?: string;
      fontSize?: number;
      lineStyle?: "solid" | "dashed" | "dotted";
      connectorType?: "straight" | "curved" | "elbow";
      arrowHead?: "none" | "start" | "end" | "both";
      shapeKind?: "rect" | "diamond" | "triangle" | "hexagon" | "star" | "cloud";
    }) => {
      const doc = docRef.current;
      if (!doc) return "";
      const id = crypto.randomUUID();
      const now = Date.now();
      const obj: BoardObject = {
        id,
        type: input.type,
        x: input.x,
        y: input.y,
        w: input.w ?? (input.type === "sticky" ? 200 : input.type === "frame" ? 420 : 180),
        h: input.h ?? (input.type === "sticky" ? 160 : input.type === "frame" ? 300 : 110),
        text: input.text ?? "",
        color:
          input.color ??
          (input.type === "sticky" ? "#FEF08A" : input.type === "frame" ? "#F8FAFC" : "#DBEAFE"),
        strokeColor: input.strokeColor ?? "#334155",
        fontSize: input.fontSize ?? defaultFontSize,
        lineStyle: input.lineStyle ?? defaultLineStyle,
        connectorType: input.type === "connector" ? (input.connectorType ?? defaultConnectorType) : undefined,
        arrowHead: input.type === "connector" ? (input.arrowHead ?? defaultArrowHead) : undefined,
        shapeKind: input.type === "rect" ? (input.shapeKind ?? defaultShapeKind) : undefined,
        x2: input.x2,
        y2: input.y2,
        fromId: input.fromId,
        toId: input.toId,
        zIndex: input.type === "frame" ? 1 : now,
        updatedAt: now,
      };
      doc.transact(() => {
        const yObjects = doc.getMap<Y.Map<unknown>>("objects");
        const yObj = new Y.Map<unknown>();
        for (const [k, v] of Object.entries(obj)) {
          if (v !== undefined) yObj.set(k, v);
        }
        yObjects.set(id, yObj);
      }, "local");
      return id;
    },
    [defaultFontSize, defaultLineStyle, defaultConnectorType, defaultArrowHead, defaultShapeKind]
  );

  const handleUpdateObjects = useCallback(
    (patches: Array<{ id: string; patch: Partial<BoardObject> }>) => {
      const doc = docRef.current;
      if (!doc) return;
      doc.transact(() => {
        const yObjects = doc.getMap<Y.Map<unknown>>("objects");
        for (const { id, patch } of patches) {
          const yObj = yObjects.get(id);
          if (!yObj) continue;
          for (const [k, v] of Object.entries(patch)) {
            if (v !== undefined) yObj.set(k, v);
            else yObj.delete(k);
          }
          yObj.set("updatedAt", Date.now());
        }
      }, "local");
    },
    []
  );

  const handleDeleteObjects = useCallback((ids: string[]) => {
    const doc = docRef.current;
    if (!doc) return;
    doc.transact(() => {
      const yObjects = doc.getMap<Y.Map<unknown>>("objects");
      for (const id of ids) yObjects.delete(id);
    }, "local");
  }, []);

  const handleUndo = useCallback(() => {
    undoManagerRef.current?.undo();
  }, []);

  const handleRedo = useCallback(() => {
    undoManagerRef.current?.redo();
  }, []);

  // Poll AI job progress
  const pollAIJob = async (jobId: string) => {
    const poll = async () => {
      const res = await apiFetch<{ job: AIJobStatus }>(`/api/ai/jobs/${jobId}`, {}, token);
      setAiJob(res.job);
      if (res.job.status !== "done" && res.job.status !== "error") {
        setTimeout(poll, 400);
      } else {
        if (res.job.status === "done" && res.job.result?.createdIds?.length) {
          const ids = res.job.result.createdIds;
          setTimeout(() => {
            setFocusRequest({ ids, seq: Date.now() });
          }, 150);
        }
        if (res.job.type === "critique") {
          refreshComments();
          setRightTab("comments");
        }
      }
    };
    poll();
  };

  const triggerAI = async (type: "cluster" | "diagram" | "summary" | "critique") => {
    if (!token) return;
    let endpoint = `/api/boards/${boardId}/ai/${type}`;
    let body: Record<string, unknown> = {};
    if (type === "cluster") body = { objectIds: selectedIds };
    if (type === "diagram") {
      if (!diagramPrompt.trim()) return;
      body = { prompt: diagramPrompt.trim() };
      setDiagramPrompt("");
    }
    if (type === "summary") body = { addToCanvas: true };

    try {
      const res = await apiFetch<{ job: AIJobStatus }>(
        endpoint,
        { method: "POST", body: JSON.stringify(body) },
        token
      );
      setAiJob(res.job);
      pollAIJob(res.job.id);
    } catch (err) {
      setAiJob({
        id: "error",
        boardId,
        type,
        status: "error",
        progress: 100,
        message: err instanceof Error ? err.message : "AI request failed",
        createdAt: Date.now(),
      });
    }
  };

  const undoAIAction = async (actionId: string) => {
    await apiFetch(`/api/boards/${boardId}/ai/undo/${actionId}`, { method: "POST" }, token);
  };

  const isGuest = userEmail.endsWith("@mirro.local");

  const renderMentionSuggestions = (text: string, onPick: (next: string) => void) => {
    const match = text.match(/(?:^|\s)@([a-zA-Z0-9_.-]*)$/);
    if (!match || !boardInfo?.members?.length) return null;
    const query = match[1].toLowerCase();
    const candidates = boardInfo.members.filter(
      (m) =>
        m.email !== userEmail &&
        !m.email.endsWith("@mirro.local") &&
        (m.name.toLowerCase().includes(query) || m.email.toLowerCase().includes(query))
    );
    if (candidates.length === 0) return null;

    return (
      <div className="mb-1.5 bg-white rounded-xl shadow-lg border border-slate-200 p-1 max-h-36 overflow-y-auto z-40">
        {candidates.slice(0, 6).map((m) => (
          <button
            key={m.userId}
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              const prefix = text.slice(0, text.length - match[1].length - 1);
              onPick(`${prefix}@${m.name} `);
            }}
            className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-indigo-50 flex items-center justify-between text-xs transition"
          >
            <span className="font-medium text-slate-800">{m.name}</span>
            <span className="text-[10px] text-slate-400 uppercase">{m.role}</span>
          </button>
        ))}
      </div>
    );
  };

  const submitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isGuest) {
      setShowAuthPrompt(true);
      return;
    }
    if (!commentInput.trim()) return;
    await apiFetch(
      `/api/boards/${boardId}/comments`,
      {
        method: "POST",
        body: JSON.stringify({
          body: commentInput.trim(),
          objectId: commentTarget?.objectId ?? (selectedIds[0] || null),
          x: commentTarget?.x,
          y: commentTarget?.y,
        }),
      },
      token
    );
    setCommentInput("");
    setCommentTarget(null);
    refreshComments();
  };

  const toggleCommentResolved = async (c: BoardComment) => {
    await apiFetch(
      `/api/boards/${boardId}/comments/${c.id}`,
      { method: "PATCH", body: JSON.stringify({ resolved: !c.resolved }) },
      token
    );
    refreshComments();
  };

  const createShare = async () => {
    const res = await apiFetch<{ shareLink: { code: string } }>(
      `/api/boards/${boardId}/share`,
      { method: "POST", body: JSON.stringify({ role: shareRole }) },
      token
    );
    setShareUrl(`${window.location.origin}/share/${res.shareLink.code}`);
  };

  const loadVersions = async () => {
    const res = await apiFetch<{ versions: VersionItem[] }>(`/api/boards/${boardId}/versions`, {}, token);
    setVersions(res.versions);
  };

  const saveVersion = async () => {
    await apiFetch(
      `/api/boards/${boardId}/versions`,
      { method: "POST", body: JSON.stringify({ label: versionLabel.trim() || "Saved Version" }) },
      token
    );
    setVersionLabel("");
    loadVersions();
  };

  const restoreVersion = async (versionId: string) => {
    await apiFetch(`/api/boards/${boardId}/versions/${versionId}/restore`, { method: "POST" }, token);
    setShowHistory(false);
  };

  // Bonus: Voice to Sticky Note via Web Speech API
  const toggleVoiceToSticky = () => {
    const SpeechRec =
      (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
        .SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;

    if (!SpeechRec) {
      alert("Speech recognition is not supported in this browser. Try Chrome.");
      return;
    }

    if (listeningVoice) {
      setListeningVoice(false);
      return;
    }

    const rec = new (SpeechRec as new () => {
      lang: string;
      interimResults: boolean;
      onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
      onerror: () => void;
      onend: () => void;
      start: () => void;
    })();
    rec.lang = "en-US";
    rec.interimResults = false;
    setListeningVoice(true);

    rec.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript;
      if (transcript) {
        handleCreateObject({
          type: "sticky",
          x: 160 + Math.random() * 200,
          y: 160 + Math.random() * 140,
          text: transcript,
          color: "#FEF08A",
        });
      }
    };
    rec.onerror = () => setListeningVoice(false);
    rec.onend = () => setListeningVoice(false);
    rec.start();
  };

  if (loadError) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-slate-50 p-6 text-center">
        <p className="text-red-600 font-medium mb-4">{loadError}</p>
        <button onClick={() => router.push("/")} className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm">
          Back to Dashboard
        </button>
      </div>
    );
  }

  if (!boardInfo) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-500 text-sm">
        Loading whiteboard...
      </div>
    );
  }

  const role = boardInfo.role;
  const canEdit = hasRole(role, "editor");
  const unreadNotifs = notifications.filter((n) => !n.read).length;

  return (
    <div className="h-screen w-screen flex flex-col bg-slate-100 overflow-hidden">
      {/* Top Bar */}
      <header className="h-14 bg-white/90 backdrop-blur-xl border-b border-slate-200/80 px-4 flex items-center justify-between z-30 shrink-0">
        <div className="flex items-center gap-3">
          <button
            onClick={() => router.push("/")}
            className="p-1.5 rounded-lg hover:bg-slate-100 active:scale-95 text-slate-600 transition"
            title="Back to boards"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <span className="font-semibold text-slate-900">{boardInfo.board.title}</span>
          <span className="text-[11px] font-semibold uppercase px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200/60">
            {role}
          </span>
          <span
            className={`flex items-center gap-1.5 text-xs font-medium px-2.5 py-0.5 rounded-full border ${
              connected
                ? "bg-emerald-50/80 border-emerald-200/70 text-emerald-700"
                : "bg-amber-50/80 border-amber-200/70 text-amber-700"
            }`}
          >
            {connected ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
            {connected ? "Live" : "Offline"}
          </span>
          <span className="text-xs text-slate-400 hidden sm:inline">{objects.length} objects</span>
        </div>

        <div className="flex items-center gap-2">
          {/* Active Collaborators (Click avatar to follow their view) */}
          <div className="flex -space-x-1.5 mr-2">
            {presences.slice(0, 5).map((p) => {
              const isFollowing = followingClientId === p.clientId;
              return (
                <button
                  key={p.clientId}
                  type="button"
                  onClick={() => setFollowingClientId(isFollowing ? null : p.clientId)}
                  title={isFollowing ? `Stop following ${p.name}` : `Follow ${p.name}'s view`}
                  style={{ backgroundColor: p.color }}
                  className={`w-7 h-7 rounded-full border-2 text-white text-xs font-bold flex items-center justify-center transition hover:scale-110 ${
                    isFollowing ? "border-indigo-600 ring-2 ring-indigo-400 scale-110 z-10" : "border-white"
                  }`}
                >
                  {p.name.slice(0, 1).toUpperCase()}
                </button>
              );
            })}
          </div>

          {/* Templates */}
          {canEdit && (
            <div className="relative">
              <button
                onClick={() => setShowTemplates(!showTemplates)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium flex items-center gap-1.5"
              >
                <LayoutTemplate className="w-3.5 h-3.5" />
                Templates
              </button>
              {showTemplates && (
                <div className="absolute right-0 mt-2 w-64 bg-white rounded-xl shadow-xl border border-slate-200 p-2 z-50">
                  {BOARD_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      onClick={() => {
                        for (const o of tpl.objects) handleCreateObject(o);
                        setShowTemplates(false);
                      }}
                      className="w-full text-left p-2.5 rounded-lg hover:bg-slate-50"
                    >
                      <div className="text-xs font-semibold text-slate-900">{tpl.name}</div>
                      <div className="text-[11px] text-slate-500">{tpl.description}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Export */}
          <div className="flex items-center border border-slate-200 rounded-lg overflow-hidden">
            <button
              onClick={() => exportBoardAsPNG(canvasRefOut.current, boardInfo.board.title)}
              className="px-2 py-1.5 text-xs hover:bg-slate-50 flex items-center gap-1 border-r border-slate-200"
              title="Export PNG"
            >
              <Download className="w-3.5 h-3.5" /> PNG
            </button>
            <button
              onClick={() => exportBoardAsSVG(objects, boardInfo.board.title)}
              className="px-2 py-1.5 text-xs hover:bg-slate-50 border-r border-slate-200"
              title="Export SVG"
            >
              SVG
            </button>
            <button
              onClick={() => exportBoardAsPDF(canvasRefOut.current, boardInfo.board.title)}
              className="px-2 py-1.5 text-xs hover:bg-slate-50"
              title="Export PDF"
            >
              PDF
            </button>
          </div>

          {/* History */}
          <button
            onClick={() => {
              setShowHistory(true);
              loadVersions();
            }}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium flex items-center gap-1"
          >
            <History className="w-3.5 h-3.5" />
            History
          </button>

          {/* Notifications */}
          <div className="relative">
            <button
              onClick={() => {
                setShowNotifs(!showNotifs);
                if (!showNotifs && unreadNotifs > 0) {
                  apiFetch("/api/notifications/read", { method: "POST", body: "{}" }, token).then(refreshNotifications);
                }
              }}
              className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 relative"
            >
              <Bell className="w-4 h-4 text-slate-700" />
              {unreadNotifs > 0 && (
                <span className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-500 text-white text-[10px] flex items-center justify-center">
                  {unreadNotifs}
                </span>
              )}
            </button>
            {showNotifs && (
              <div className="absolute right-0 mt-2 w-72 bg-white rounded-xl shadow-xl border border-slate-200 p-3 z-50 max-h-80 overflow-y-auto">
                <div className="text-xs font-semibold text-slate-700 mb-2">Notifications</div>
                {notifications.length === 0 ? (
                  <div className="text-xs text-slate-400 py-4 text-center">No notifications</div>
                ) : (
                  notifications.map((n) => (
                    <div key={n.id} className="py-2 border-b border-slate-100 last:border-0 text-xs text-slate-700">
                      {n.message}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Share */}
          {hasRole(role, "owner") && (
            <button
              onClick={() => setShowShare(true)}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium flex items-center gap-1.5"
            >
              <Share2 className="w-3.5 h-3.5" />
              Share
            </button>
          )}
        </div>
      </header>

      {/* Main Canvas + Sidebar */}
      <div className="flex-1 flex relative overflow-hidden">
        {/* Left Floating Toolbar */}
        <div className="absolute left-4 top-1/2 -translate-y-1/2 bg-white/95 backdrop-blur-xl rounded-2xl shadow-[0_12px_36px_-10px_rgba(15,23,42,0.16)] ring-1 ring-slate-900/5 p-1.5 flex flex-col gap-1 z-20">
          {[
            { id: "select" as ToolMode, icon: MousePointer2, label: "Select (V)" },
            { id: "pan" as ToolMode, icon: Hand, label: "Pan (H)" },
            ...(canEdit
              ? [
                  { id: "sticky" as ToolMode, icon: StickyNote, label: "Sticky Note (S)" },
                  { id: "rect" as ToolMode, icon: Square, label: "Rectangle (R)" },
                  { id: "ellipse" as ToolMode, icon: Circle, label: "Ellipse (O)" },
                  { id: "text" as ToolMode, icon: Type, label: "Text (T)" },
                  { id: "connector" as ToolMode, icon: ArrowUpRight, label: "Connector (C)" },
                  { id: "frame" as ToolMode, icon: Frame, label: "Frame (F)" },
                ]
              : []),
            ...(hasRole(role, "commenter")
              ? [{ id: "comment" as ToolMode, icon: MessageSquare, label: "Add Comment" }]
              : []),
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                onClick={() => {
                  if (item.id === "comment" && isGuest) {
                    setShowAuthPrompt(true);
                    return;
                  }
                  setShowMoreShapes(false);
                  setTool(item.id);
                }}
                title={item.label}
                className={`p-2.5 rounded-xl active:scale-95 transition duration-150 ${
                  tool === item.id
                    ? "bg-indigo-600 text-white shadow-md shadow-indigo-500/30"
                    : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                }`}
              >
                <Icon className="w-4 h-4" />
              </button>
            );
          })}

          {canEdit && (
            <>
              <div className="h-px bg-slate-200 my-1" />
              <button onClick={handleUndo} title="Undo (Ctrl+Z)" className="p-2.5 rounded-xl text-slate-600 hover:bg-slate-100">
                <Undo2 className="w-4 h-4" />
              </button>
              <button onClick={handleRedo} title="Redo (Ctrl+Shift+Z)" className="p-2.5 rounded-xl text-slate-600 hover:bg-slate-100">
                <Redo2 className="w-4 h-4" />
              </button>
              <button
                onClick={toggleVoiceToSticky}
                title="Voice to Sticky Note"
                className={`p-2.5 rounded-xl transition ${
                  listeningVoice ? "bg-red-500 text-white animate-pulse" : "text-slate-600 hover:bg-slate-100"
                }`}
              >
                {listeningVoice ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              </button>
              <div className="relative">
                <button
                  onClick={() => setShowMoreShapes((v) => !v)}
                  title="More Shapes"
                  className={`p-2.5 rounded-xl transition ${
                    showMoreShapes ? "bg-indigo-600 text-white" : "text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  <ChevronRight className={`w-4 h-4 transition-transform ${showMoreShapes ? "rotate-90" : ""}`} />
                </button>
                {showMoreShapes && (
                  <div className="absolute left-14 bottom-0 bg-white/95 backdrop-blur-md rounded-2xl shadow-xl border border-slate-200 p-2.5 w-48 z-30">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-2 px-1">
                      Shapes
                    </div>
                    <div className="grid grid-cols-4 gap-1.5">
                      {[
                        { label: "Rectangle", icon: Square, type: "rect" as const, kind: "rect" as const },
                        { label: "Ellipse", icon: Circle, type: "ellipse" as const, kind: undefined },
                        { label: "Diamond", icon: Diamond, type: "rect" as const, kind: "diamond" as const },
                        { label: "Triangle", icon: Triangle, type: "rect" as const, kind: "triangle" as const },
                        { label: "Hexagon", icon: Hexagon, type: "rect" as const, kind: "hexagon" as const },
                        { label: "Star", icon: Star, type: "rect" as const, kind: "star" as const },
                        { label: "Cloud", icon: Cloud, type: "rect" as const, kind: "cloud" as const },
                      ].map((s) => {
                        const SIcon = s.icon;
                        return (
                          <button
                            key={s.label}
                            title={s.label}
                            onClick={() => {
                              if (s.kind) setDefaultShapeKind(s.kind);
                              setTool(s.type);
                              setShowMoreShapes(false);
                            }}
                            className="p-2 rounded-xl hover:bg-indigo-50 text-slate-700 hover:text-indigo-600 flex items-center justify-center transition"
                          >
                            <SIcon className="w-4 h-4" />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Canvas */}
        <div className="flex-1 h-full relative">
          <WhiteboardCanvas
            objects={objects}
            comments={comments}
            role={role}
            tool={tool}
            setTool={setTool}
            selectedIds={selectedIds}
            setSelectedIds={setSelectedIds}
            presences={presences}
            onCursorMove={handleCursorMove}
            onCreateObject={handleCreateObject}
            onUpdateObjects={handleUpdateObjects}
            onDeleteObjects={handleDeleteObjects}
            onAddCommentAt={(x, y, sx, sy, objectId) => {
              if (isGuest) {
                setShowAuthPrompt(true);
                return;
              }
              setActiveThread(null);
              setInlineCommentText("");
              const targetObj = objectId ? objects.find((o) => o.id === objectId) : undefined;
              const relX = targetObj ? x - targetObj.x : x;
              const relY = targetObj ? y - targetObj.y : y;
              setInlineComposer({ x: relX, y: relY, sx, sy, objectId });
            }}
            onSelectComment={(commentId, sx, sy) => {
              setInlineComposer(null);
              setReplyText("");
              setActiveThread({ commentId, sx, sy });
            }}
            onDismissOverlays={() => {
              setInlineComposer(null);
              setActiveThread(null);
              setShowMoreShapes(false);
            }}
            onUndo={handleUndo}
            onRedo={handleRedo}
            canvasRefOut={canvasRefOut}
            zoom={zoom}
            setZoom={setZoom}
            focusRequest={focusRequest}
            followingClientId={followingClientId}
            onViewportChange={handleViewportChange}
            onStopFollowing={() => setFollowingClientId(null)}
          />

          {/* Following Collaborator Banner */}
          {followingClientId && (() => {
            const followed = presences.find((p) => p.clientId === followingClientId);
            if (!followed) return null;
            return (
              <div className="animate-pop-in absolute top-4 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2.5 px-3.5 py-1.5 rounded-full bg-slate-950/90 text-white text-xs font-medium shadow-xl backdrop-blur">
                <span
                  style={{ backgroundColor: followed.color }}
                  className="w-2.5 h-2.5 rounded-full animate-pulse"
                />
                <span>Following {followed.name}</span>
                <button
                  type="button"
                  onClick={() => setFollowingClientId(null)}
                  className="ml-1 px-2 py-0.5 rounded-full bg-white/15 hover:bg-white/25 text-[11px] font-semibold transition"
                >
                  Stop
                </button>
              </div>
            );
          })()}

          {/* Zoom Pill */}
          <div className="absolute bottom-4 left-4 bg-white rounded-xl shadow border border-slate-200 px-3 py-1.5 flex items-center gap-2 text-xs font-medium z-20">
            <button onClick={() => setZoom((z) => Math.max(0.2, z - 0.15))} className="px-1.5 hover:bg-slate-100 rounded">-</button>
            <span>{Math.round(zoom * 100)}%</span>
            <button onClick={() => setZoom((z) => Math.min(3, z + 0.15))} className="px-1.5 hover:bg-slate-100 rounded">+</button>
          </div>

          {/* Live AI Generating Overlay on Canvas */}
          {aiJob && aiJob.status !== "done" && aiJob.status !== "error" && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center z-30">
              <div className="animate-pop-in bg-white/95 backdrop-blur-xl rounded-2xl shadow-2xl border border-indigo-200/80 px-6 py-5 w-80 space-y-3">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 text-white flex items-center justify-center shadow-md animate-pulse">
                    <Sparkles className="w-4 h-4" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-bold text-slate-900 capitalize">
                      AI {aiJob.type}: {aiJob.status}...
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">{aiJob.message}</div>
                  </div>
                  <span className="text-xs font-bold text-indigo-600">{aiJob.progress}%</span>
                </div>
                <div className="w-full h-2 bg-indigo-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-indigo-600 via-violet-500 to-indigo-600 animate-shimmer transition-all duration-300"
                    style={{ width: `${aiJob.progress}%` }}
                  />
                </div>
              </div>
            </div>
          )}

          {/* Inline Floating Comment Composer (appears where user clicks with Comment tool) */}
          {inlineComposer && (
            <div
              style={{
                left: Math.min(inlineComposer.sx, window.innerWidth - 360),
                top: Math.max(12, inlineComposer.sy - 24),
              }}
              className="absolute z-30 flex items-center gap-2"
            >
              <div className="w-8 h-8 rounded-full bg-orange-600 text-white text-xs font-bold flex items-center justify-center shadow-md border-2 border-white shrink-0">
                {userName.slice(0, 1).toUpperCase()}
              </div>
              <div className="flex flex-col">
                {renderMentionSuggestions(inlineCommentText, setInlineCommentText)}
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!inlineCommentText.trim()) return;
                    await apiFetch(
                      `/api/boards/${boardId}/comments`,
                      {
                        method: "POST",
                        body: JSON.stringify({
                          body: inlineCommentText.trim(),
                          objectId: inlineComposer.objectId ?? null,
                          x: inlineComposer.x,
                          y: inlineComposer.y,
                        }),
                      },
                      token
                    );
                    setInlineComposer(null);
                    setInlineCommentText("");
                    refreshComments();
                    refreshNotifications();
                  }}
                  className="flex items-center bg-white rounded-2xl shadow-xl border border-slate-200 px-3 py-2 w-72"
                >
                  <input
                    autoFocus
                    type="text"
                    placeholder="Add a comment... (@ to mention)"
                    value={inlineCommentText}
                    onChange={(e) => setInlineCommentText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setInlineComposer(null);
                    }}
                    className="flex-1 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="ml-2 px-2 py-1 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 text-xs font-semibold transition"
                    title="Submit (Enter)"
                  >
                    ↵
                  </button>
                </form>
              </div>
            </div>
          )}

          {/* Floating Comment Thread Popover (appears when clicking a comment pin) */}
          {activeThread && (() => {
            const rootComment = comments.find((c) => c.id === activeThread.commentId);
            if (!rootComment) return null;
            const replies = comments.filter((c) => c.parentId === rootComment.id);
            return (
              <div
                style={{
                  left: Math.min(activeThread.sx + 16, window.innerWidth - 360),
                  top: Math.max(12, activeThread.sy - 20),
                }}
                className="absolute z-30 w-80 bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden"
              >
                <div className="px-4 py-2.5 border-b border-slate-100 flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900">Comment</span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={async () => {
                        await toggleCommentResolved(rootComment);
                        setActiveThread(null);
                      }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 transition"
                      title="Resolve comment"
                    >
                      <Check className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => setActiveThread(null)}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
                      title="Close"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <div className="p-4 space-y-3 max-h-60 overflow-y-auto">
                  {[rootComment, ...replies].map((c) => (
                    <div key={c.id} className="space-y-1">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="w-5 h-5 rounded-full bg-orange-600 text-white text-[10px] font-bold flex items-center justify-center">
                            {c.authorName.slice(0, 1).toUpperCase()}
                          </span>
                          <span className="text-xs font-semibold text-slate-900">{c.authorName}</span>
                        </div>
                        <span className="text-[11px] text-slate-400">
                          {new Date(c.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </span>
                      </div>
                      <p className="text-xs text-slate-700 pl-7">{c.body}</p>
                    </div>
                  ))}
                </div>

                {hasRole(role, "commenter") && (
                  <div className="p-2.5 border-t border-slate-100 bg-slate-50/70">
                    {renderMentionSuggestions(replyText, setReplyText)}
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (isGuest) {
                          setShowAuthPrompt(true);
                          return;
                        }
                        if (!replyText.trim()) return;
                        await apiFetch(
                          `/api/boards/${boardId}/comments`,
                          {
                            method: "POST",
                            body: JSON.stringify({
                              body: replyText.trim(),
                              objectId: rootComment.objectId ?? null,
                              parentId: rootComment.id,
                            }),
                          },
                          token
                        );
                        setReplyText("");
                        refreshComments();
                        refreshNotifications();
                      }}
                      className="flex items-center gap-2"
                    >
                      <input
                        type="text"
                        placeholder="Reply... (@ to mention)"
                        value={replyText}
                        onChange={(e) => setReplyText(e.target.value)}
                        className="flex-1 px-3 py-1.5 rounded-xl bg-white border border-slate-200 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                      <button
                        type="submit"
                        className="px-2.5 py-1.5 rounded-lg text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 text-xs font-semibold"
                      >
                        ↵
                      </button>
                    </form>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Floating Inspector Card next to Left Toolbar (top-left, never overlaps Shapes) */}
          {canEdit &&
            (tool === "text" || tool === "connector" || selectedIds.length > 0) && (() => {
              const selectedObjs = objects.filter((o) => selectedIds.includes(o.id));
              const showTextSize =
                tool === "text" ||
                selectedObjs.some((o) => o.type === "text" || o.type === "sticky");
              const showConnectorOpts =
                tool === "connector" ||
                selectedObjs.some((o) => o.type === "connector");
              const showLineStyle =
                showConnectorOpts ||
                selectedObjs.some((o) => o.type === "rect" || o.type === "ellipse");
              const showColors = selectedObjs.length > 0;
              const firstSel = selectedObjs[0];

              return (
                <div className="animate-pop-in absolute left-20 top-6 w-52 bg-white/95 backdrop-blur-xl rounded-2xl shadow-[0_16px_40px_-12px_rgba(15,23,42,0.18)] ring-1 ring-slate-900/5 p-3 space-y-3 z-20">
                  {showColors && (
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                        Color
                      </div>
                      <div className="grid grid-cols-6 gap-1.5">
                        {[
                          "#FEF08A",
                          "#BFDBFE",
                          "#BBF7D0",
                          "#FBCFE8",
                          "#DDD6FE",
                          "#FED7AA",
                          "#334155",
                          "#EF4444",
                          "#3B82F6",
                          "#10B981",
                          "#8B5CF6",
                          "#FFFFFF",
                        ].map((swatch) => (
                          <button
                            key={swatch}
                            onClick={() =>
                              handleUpdateObjects(
                                selectedIds.map((id) => {
                                  const obj = objects.find((o) => o.id === id);
                                  return obj?.type === "connector"
                                    ? { id, patch: { strokeColor: swatch } }
                                    : { id, patch: { color: swatch } };
                                })
                              )
                            }
                            style={{ backgroundColor: swatch }}
                            className="w-6 h-6 rounded-full border border-slate-300 hover:scale-110 transition"
                            title={`Color ${swatch}`}
                          />
                        ))}
                      </div>
                    </div>
                  )}

                  {showTextSize && (
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                        Text Size
                      </div>
                      <div className="grid grid-cols-5 gap-1">
                        {[
                          { label: "S", size: 12 },
                          { label: "M", size: 16 },
                          { label: "L", size: 22 },
                          { label: "XL", size: 32 },
                          { label: "XXL", size: 44 },
                        ].map((preset) => {
                          const currentSize = firstSel?.fontSize ?? defaultFontSize;
                          const isActive = currentSize === preset.size;
                          return (
                            <button
                              key={preset.label}
                              onClick={() => {
                                setDefaultFontSize(preset.size);
                                if (selectedIds.length > 0) {
                                  handleUpdateObjects(
                                    selectedIds.map((id) => ({ id, patch: { fontSize: preset.size } }))
                                  );
                                }
                              }}
                              className={`py-1 rounded-lg text-xs font-semibold transition ${
                                isActive
                                  ? "bg-indigo-600 text-white"
                                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                              }`}
                            >
                              {preset.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {showLineStyle && (
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                        Stroke
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        {(["solid", "dashed", "dotted"] as const).map((ls) => {
                          const active = (firstSel?.lineStyle ?? defaultLineStyle) === ls;
                          return (
                            <button
                              key={ls}
                              onClick={() => {
                                setDefaultLineStyle(ls);
                                if (selectedIds.length > 0) {
                                  handleUpdateObjects(
                                    selectedIds.map((id) => ({ id, patch: { lineStyle: ls } }))
                                  );
                                }
                              }}
                              className={`py-1 rounded-lg text-[11px] font-medium capitalize transition ${
                                active
                                  ? "bg-indigo-600 text-white"
                                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                              }`}
                            >
                              {ls}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {showConnectorOpts && (
                    <>
                      <div>
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                          Line Path
                        </div>
                        <div className="grid grid-cols-3 gap-1">
                          {(
                            [
                              { id: "straight", label: "Straight" },
                              { id: "curved", label: "Curved" },
                              { id: "elbow", label: "Elbow" },
                            ] as const
                          ).map((ct) => {
                            const active = (firstSel?.connectorType ?? defaultConnectorType) === ct.id;
                            return (
                              <button
                                key={ct.id}
                                onClick={() => {
                                  setDefaultConnectorType(ct.id);
                                  if (selectedIds.length > 0) {
                                    handleUpdateObjects(
                                      selectedIds.map((id) => ({ id, patch: { connectorType: ct.id } }))
                                    );
                                  }
                                }}
                                className={`py-1 rounded-lg text-[11px] font-medium transition ${
                                  active
                                    ? "bg-indigo-600 text-white"
                                    : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                                }`}
                              >
                                {ct.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div>
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                          Arrows
                        </div>
                        <div className="grid grid-cols-4 gap-1">
                          {(
                            [
                              { id: "none", label: "—" },
                              { id: "start", label: "←" },
                              { id: "end", label: "→" },
                              { id: "both", label: "↔" },
                            ] as const
                          ).map((ah) => {
                            const active = (firstSel?.arrowHead ?? defaultArrowHead) === ah.id;
                            return (
                              <button
                                key={ah.id}
                                onClick={() => {
                                  setDefaultArrowHead(ah.id);
                                  if (selectedIds.length > 0) {
                                    handleUpdateObjects(
                                      selectedIds.map((id) => ({ id, patch: { arrowHead: ah.id } }))
                                    );
                                  }
                                }}
                                className={`py-1 rounded-lg text-sm font-bold transition ${
                                  active
                                    ? "bg-indigo-600 text-white"
                                    : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                                }`}
                              >
                                {ah.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              );
            })()}
        </div>

        {/* Right Sidebar Toggle & Drawer */}
        <div className="flex h-full z-20">
          {!rightTab && (
            <button
              onClick={() => setRightTab("ai")}
              className="absolute right-4 top-4 bg-white/95 backdrop-blur rounded-xl shadow-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 z-20 transition"
              title="Open AI & Comments Panel"
            >
              <PanelRightOpen className="w-4 h-4 text-indigo-600" />
              AI &amp; Comments
            </button>
          )}
          {rightTab && (
            <aside className="w-80 bg-white border-l border-slate-200 flex flex-col h-full">
              <div className="flex items-center border-b border-slate-200">
                <button
                  onClick={() => setRightTab("ai")}
                  className={`flex-1 py-3 text-xs font-semibold flex items-center justify-center gap-1.5 ${
                    rightTab === "ai" ? "text-indigo-600 border-b-2 border-indigo-600" : "text-slate-500"
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" /> AI Facilitator
                </button>
                <button
                  onClick={() => setRightTab("comments")}
                  className={`flex-1 py-3 text-xs font-semibold flex items-center justify-center gap-1.5 ${
                    rightTab === "comments" ? "text-indigo-600 border-b-2 border-indigo-600" : "text-slate-500"
                  }`}
                >
                  <MessageSquare className="w-3.5 h-3.5" /> Comments ({comments.length})
                </button>
                <button
                  onClick={() => setRightTab(null)}
                  className="px-2.5 py-3 text-slate-400 hover:text-slate-700 transition"
                  title="Collapse sidebar"
                >
                  <PanelRightClose className="w-4 h-4" />
                </button>
              </div>

              {rightTab === "ai" ? (
                <div className="p-4 space-y-3.5 overflow-y-auto flex-1 bg-slate-50/40">
                  {canEdit && (
                    <>
                      <div className="p-3.5 rounded-2xl bg-white border border-slate-200/90 shadow-sm hover:border-indigo-300 transition space-y-2.5">
                        <div className="flex items-center gap-2">
                          <span className="w-6 h-6 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center text-xs font-bold">
                            ✦
                          </span>
                          <div className="text-xs font-semibold text-slate-900">Cluster Sticky Notes</div>
                        </div>
                        <p className="text-[11px] text-slate-500 leading-relaxed">
                          Groups selected stickies (or all stickies) into labelled theme frames.
                        </p>
                        <button
                          onClick={() => triggerAI("cluster")}
                          className="w-full py-2 rounded-xl bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-500 hover:to-violet-500 text-white text-xs font-semibold shadow-sm active:scale-[0.98] transition"
                        >
                          Cluster Stickies
                        </button>
                      </div>

                      <div className="p-3.5 rounded-2xl bg-white border border-slate-200/90 shadow-sm hover:border-indigo-300 transition space-y-2.5">
                        <div className="flex items-center gap-2">
                          <span className="w-6 h-6 rounded-lg bg-violet-50 text-violet-600 flex items-center justify-center text-xs font-bold">
                            ◈
                          </span>
                          <div className="text-xs font-semibold text-slate-900">Text to Diagram</div>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {[
                            { label: "URL Shortener", text: "draw the architecture of a URL shortener" },
                            { label: "Chat App", text: "realtime chat system with websockets and redis" },
                            { label: "Auth Flow", text: "OAuth2 and JWT authentication flow" },
                          ].map((chip) => (
                            <button
                              key={chip.label}
                              type="button"
                              onClick={() => setDiagramPrompt(chip.text)}
                              className="px-2 py-0.5 rounded-full bg-slate-100 hover:bg-indigo-50 text-[10px] font-medium text-slate-600 hover:text-indigo-700 transition"
                            >
                              + {chip.label}
                            </button>
                          ))}
                        </div>
                        <textarea
                          rows={2}
                          placeholder="e.g. draw the architecture of a URL shortener"
                          value={diagramPrompt}
                          onChange={(e) => setDiagramPrompt(e.target.value)}
                          className="w-full p-2.5 text-xs rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 transition"
                        />
                        <button
                          onClick={() => triggerAI("diagram")}
                          className="w-full py-2 rounded-xl bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-500 hover:to-violet-500 text-white text-xs font-semibold shadow-sm active:scale-[0.98] transition"
                        >
                          Generate Diagram
                        </button>
                      </div>

                      <div className="p-3.5 rounded-2xl bg-white border border-slate-200/90 shadow-sm hover:border-slate-300 transition space-y-2.5">
                        <div className="flex items-center gap-2">
                          <span className="w-6 h-6 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center text-xs font-bold">
                            ≡
                          </span>
                          <div className="text-xs font-semibold text-slate-900">Board Summary &amp; Actions</div>
                        </div>
                        <button
                          onClick={() => triggerAI("summary")}
                          className="w-full py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-semibold active:scale-[0.98] transition"
                        >
                          Summarize Board
                        </button>
                      </div>
                    </>
                  )}

                  {hasRole(role, "commenter") && (
                    <div className="p-3.5 rounded-2xl bg-gradient-to-br from-amber-50 to-orange-50/70 border border-amber-200/80 shadow-sm space-y-2.5">
                      <div className="flex items-center gap-2">
                        <span className="w-6 h-6 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center text-xs font-bold">
                          ⚡
                        </span>
                        <div className="text-xs font-semibold text-amber-950">AI System Design Critique</div>
                      </div>
                      <p className="text-[11px] text-amber-800/90 leading-relaxed">
                        Reviews architecture components and leaves threaded comments on your canvas.
                      </p>
                      <button
                        onClick={() => triggerAI("critique")}
                        className="w-full py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold shadow-sm active:scale-[0.98] transition"
                      >
                        Critique My Design
                      </button>
                    </div>
                  )}

                  {aiJob && (
                    <div className="p-3 rounded-xl border border-indigo-200 bg-indigo-50/60 space-y-2">
                      <div className="flex items-center justify-between text-xs font-semibold text-indigo-900">
                        <span className="capitalize">{aiJob.status}</span>
                        <span>{aiJob.progress}%</span>
                      </div>
                      <div className="w-full h-1.5 bg-indigo-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-indigo-600 transition-all"
                          style={{ width: `${aiJob.progress}%` }}
                        />
                      </div>
                      <p className="text-[11px] text-indigo-800">{aiJob.message}</p>
                      {aiJob.result?.summary && (
                        <div className="text-xs text-slate-800 bg-white p-2 rounded border border-indigo-100">
                          <p className="font-medium mb-1">{aiJob.result.summary}</p>
                          <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                            {aiJob.result.actionItems?.map((a, i) => <li key={i}>{a}</li>)}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}

                  {aiActions.length > 0 && canEdit && (
                    <div className="space-y-2 pt-2 border-t border-slate-200">
                      <div className="text-xs font-semibold text-slate-600">AI Edit History (Undoable)</div>
                      {aiActions.slice(0, 5).map((act) => (
                        <div key={act.id} className="flex items-center justify-between text-xs bg-slate-50 p-2 rounded-lg">
                          <span className={`truncate ${act.undone ? "line-through text-slate-400" : "text-slate-700"}`}>
                            {act.label}
                          </span>
                          {!act.undone && (
                            <button
                              onClick={() => undoAIAction(act.id)}
                              className="text-indigo-600 hover:underline flex items-center gap-0.5 shrink-0 ml-2"
                            >
                              <RotateCcw className="w-3 h-3" /> Undo
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col flex-1 overflow-hidden">
                  <div className="flex-1 overflow-y-auto p-4 space-y-3">
                    {comments.length === 0 ? (
                      <div className="text-xs text-slate-400 text-center py-8">
                        No comments yet. Use the Comment tool or select an object to add one.
                      </div>
                    ) : (
                      comments.map((c) => (
                        <div
                          key={c.id}
                          className={`p-3 rounded-xl border text-xs space-y-1.5 ${
                            c.resolved ? "bg-slate-50 border-slate-200 opacity-60" : "bg-white border-slate-200"
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-900">{c.authorName}</span>
                            <button
                              onClick={() => toggleCommentResolved(c)}
                              className="text-[11px] text-indigo-600 hover:underline flex items-center gap-0.5"
                            >
                              <Check className="w-3 h-3" /> {c.resolved ? "Reopen" : "Resolve"}
                            </button>
                          </div>
                          <p className="text-slate-700">{c.body}</p>
                        </div>
                      ))
                    )}
                  </div>
                  {hasRole(role, "commenter") && (
                    <form onSubmit={submitComment} className="p-3 border-t border-slate-200 space-y-2">
                      {renderMentionSuggestions(commentInput, setCommentInput)}
                      <input
                        type="text"
                        placeholder="Add comment... (use @ to mention)"
                        value={commentInput}
                        onChange={(e) => setCommentInput(e.target.value)}
                        className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300"
                      />
                      <button
                        type="submit"
                        className="w-full py-2 rounded-lg bg-indigo-600 text-white text-xs font-medium"
                      >
                        Post Comment
                      </button>
                    </form>
                  )}
                </div>
              )}
            </aside>
          )}
        </div>
      </div>

      {/* Share Modal */}
      {showShare && (
        <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-md w-full p-6 space-y-4 relative">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-bold text-slate-900">Share Board</h3>
                <p className="text-xs text-slate-500">Invite collaborators with role-based access</p>
              </div>
              <button
                onClick={() => setShowShare(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
                title="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex gap-2">
              <select
                value={shareRole}
                onChange={(e) => setShareRole(e.target.value as Role)}
                className="px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
              >
                <option value="editor">Editor</option>
                <option value="commenter">Commenter</option>
                <option value="viewer">Viewer</option>
              </select>
              <button
                onClick={() => {
                  setCopiedShare(false);
                  createShare();
                }}
                className="flex-1 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-medium transition"
              >
                Generate Share Link
              </button>
            </div>
            {shareUrl && (
              <div className="flex items-center gap-2 p-2 bg-slate-50 border border-slate-200 rounded-xl">
                <input
                  readOnly
                  value={shareUrl}
                  className="flex-1 min-w-0 bg-transparent text-xs text-slate-700 px-1.5 focus:outline-none select-all"
                />
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(shareUrl);
                    setCopiedShare(true);
                    setTimeout(() => setCopiedShare(false), 2000);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium flex items-center gap-1 shrink-0 transition"
                >
                  {copiedShare ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedShare ? "Copied" : "Copy"}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Version History Modal */}
      {showHistory && (
        <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-md w-full p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-slate-900">Version History</h3>
              <button
                onClick={() => setShowHistory(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
                title="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {canEdit && (
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Version label..."
                  value={versionLabel}
                  onChange={(e) => setVersionLabel(e.target.value)}
                  className="flex-1 px-3 py-2 rounded-lg border border-slate-300 text-sm"
                />
                <button onClick={saveVersion} className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-medium">
                  Save
                </button>
              </div>
            )}
            <div className="max-h-64 overflow-y-auto space-y-2">
              {versions.length === 0 ? (
                <div className="text-xs text-slate-400 text-center py-6">No saved versions yet</div>
              ) : (
                versions.map((v) => (
                  <div key={v.id} className="flex items-center justify-between p-2.5 rounded-lg border border-slate-200 text-xs">
                    <div>
                      <div className="font-semibold text-slate-800">{v.label}</div>
                      <div className="text-slate-400">{new Date(v.createdAt).toLocaleString()}</div>
                    </div>
                    {canEdit && (
                      <button
                        onClick={() => restoreVersion(v.id)}
                        className="px-2.5 py-1 bg-slate-900 hover:bg-slate-800 text-white rounded text-xs"
                      >
                        Restore
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
      {/* Inline Sign-In / Create Account Modal (when Guest clicks Comment) */}
      {showAuthPrompt && (
        <div className="fixed inset-0 bg-slate-950/45 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-sm w-full p-7 relative">
            <button
              onClick={() => setShowAuthPrompt(false)}
              className="absolute right-4 top-4 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>

            <div className="flex flex-col items-center text-center mb-5">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 text-white flex items-center justify-center font-bold text-lg shadow-md mb-3">
                M
              </div>
              <h3 className="font-bold text-lg text-slate-900">
                {modalAuthMode === "register" ? "Create a free account" : "Sign in to Mirro"}
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                Sign in to post comments, @mention teammates, and save your boards.
              </p>
            </div>

            {modalAuthError && (
              <div className="mb-3 p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs">
                {modalAuthError}
              </div>
            )}

            <div className="flex gap-1 mb-4 bg-slate-100 p-1 rounded-xl">
              <button
                type="button"
                onClick={() => { setModalAuthMode("register"); setModalAuthError(""); }}
                className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition ${
                  modalAuthMode === "register" ? "bg-white shadow-sm text-slate-900" : "text-slate-500"
                }`}
              >
                Create account
              </button>
              <button
                type="button"
                onClick={() => { setModalAuthMode("login"); setModalAuthError(""); }}
                className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition ${
                  modalAuthMode === "login" ? "bg-white shadow-sm text-slate-900" : "text-slate-500"
                }`}
              >
                Sign in
              </button>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setModalAuthError("");
                try {
                  const endpoint = modalAuthMode === "login" ? "/api/auth/login" : "/api/auth/register";
                  const payload =
                    modalAuthMode === "login"
                      ? { email: modalEmail, password: modalPassword }
                      : { email: modalEmail, name: modalName, password: modalPassword };
                  const res = await apiFetch<{ token: string; user: { name: string; email: string } }>(
                    endpoint,
                    {
                      method: "POST",
                      body: JSON.stringify({ ...payload, guestToken: token || undefined }),
                    }
                  );
                  setStoredToken(res.token);
                  setToken(res.token);
                  setUserName(res.user.name);
                  setUserEmail(res.user.email);
                  setShowAuthPrompt(false);
                } catch (err) {
                  setModalAuthError(err instanceof Error ? err.message : "Authentication failed");
                }
              }}
              className="space-y-3"
            >
              {modalAuthMode === "register" && (
                <input
                  type="text"
                  placeholder="Your name"
                  value={modalName}
                  onChange={(e) => setModalName(e.target.value)}
                  required
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              )}
              <input
                type="email"
                placeholder="Enter your email address"
                value={modalEmail}
                onChange={(e) => setModalEmail(e.target.value)}
                required
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <div className="relative">
                <input
                  type={showModalPassword ? "text" : "password"}
                  placeholder="Password"
                  value={modalPassword}
                  onChange={(e) => setModalPassword(e.target.value)}
                  required
                  className="w-full pl-3.5 pr-10 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => setShowModalPassword((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 transition"
                  aria-label={showModalPassword ? "Hide password" : "Show password"}
                >
                  {showModalPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <button
                type="submit"
                className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold transition"
              >
                {modalAuthMode === "register" ? "Continue with email" : "Sign in"}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
