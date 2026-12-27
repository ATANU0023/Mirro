"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { apiFetch, getStoredToken, setStoredToken, clearStoredToken } from "@/lib/api";
import { Plus, Layout, Users, LogOut, Sparkles, ArrowRight, Trash2, AlertTriangle, X, Eye, EyeOff, Pencil } from "lucide-react";

interface User {
  id: string;
  email: string;
  name: string;
}

interface Workspace {
  id: string;
  name: string;
  ownerId: string;
}

interface BoardItem {
  id: string;
  workspaceId: string;
  title: string;
  role: string;
  updatedAt: number;
  members?: Array<{ userId: string; name: string; role: string }>;
}

const AVATAR_COLORS = [
  "bg-indigo-600",
  "bg-emerald-600",
  "bg-amber-600",
  "bg-rose-600",
  "bg-violet-600",
  "bg-sky-600",
];

export default function HomePage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState("");

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [boards, setBoards] = useState<BoardItem[]>([]);
  const [selectedWs, setSelectedWs] = useState<string>("");
  const [newBoardTitle, setNewBoardTitle] = useState("");
  const [newWsName, setNewWsName] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{
    type: "board" | "workspace";
    id: string;
    name: string;
    boardCount?: number;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{
    type: "board" | "workspace";
    id: string;
    name: string;
  } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [upgradeMode, setUpgradeMode] = useState<"register" | "login">("register");
  const [upgradeEmail, setUpgradeEmail] = useState("");
  const [upgradePassword, setUpgradePassword] = useState("");
  const [upgradeName, setUpgradeName] = useState("");
  const [upgradeError, setUpgradeError] = useState("");
  const [showUpgradePw, setShowUpgradePw] = useState(false);

  useEffect(() => {
    const syncAuth = () => {
      const token = getStoredToken();
      if (!token) {
        setUser(null);
        setLoading(false);
        return;
      }
      loadDashboard();
    };
    syncAuth();
    window.addEventListener("pageshow", syncAuth);
    return () => window.removeEventListener("pageshow", syncAuth);
  }, []);

  async function loadDashboard() {
    try {
      const me = await apiFetch<{ user: User }>("/api/auth/me");
      setUser(me.user);
      const [wsRes, bRes] = await Promise.all([
        apiFetch<{ workspaces: Workspace[] }>("/api/workspaces"),
        apiFetch<{ boards: BoardItem[] }>("/api/boards"),
      ]);
      setWorkspaces(wsRes.workspaces);
      setBoards(bRes.boards);
      if (wsRes.workspaces[0]) setSelectedWs(wsRes.workspaces[0].id);
    } catch {
      clearStoredToken();
      setUser(null);
    } finally {
      setLoading(false);
    }
  }

  async function handleAuth(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    try {
      const endpoint = authMode === "login" ? "/api/auth/login" : "/api/auth/register";
      const payload = authMode === "login" ? { email, password } : { email, name, password };
      const res = await apiFetch<{ token: string }>(endpoint, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setStoredToken(res.token);
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    }
  }

  async function handleGuestLogin() {
    setError("");
    try {
      const res = await apiFetch<{ token: string }>("/api/auth/guest", {
        method: "POST",
        body: JSON.stringify({ name: name || "Demo User" }),
      });
      setStoredToken(res.token);
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Guest login failed");
    }
  }

  async function handleCreateBoard(e: React.FormEvent) {
    e.preventDefault();
    if (!newBoardTitle.trim()) return;
    const res = await apiFetch<{ board: BoardItem }>("/api/boards", {
      method: "POST",
      body: JSON.stringify({ title: newBoardTitle.trim(), workspaceId: selectedWs || undefined }),
    });
    router.push(`/board/${res.board.id}`);
  }

  async function handleCreateWorkspace(e: React.FormEvent) {
    e.preventDefault();
    if (!newWsName.trim()) return;
    const res = await apiFetch<{ workspace: Workspace }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ name: newWsName.trim() }),
    });
    setWorkspaces((prev) => [res.workspace, ...prev]);
    setSelectedWs(res.workspace.id);
    setNewWsName("");
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      if (deleteTarget.type === "board") {
        await apiFetch(`/api/boards/${deleteTarget.id}`, { method: "DELETE" });
        setBoards((prev) => prev.filter((b) => b.id !== deleteTarget.id));
      } else {
        await apiFetch(`/api/workspaces/${deleteTarget.id}`, { method: "DELETE" });
        setWorkspaces((prev) => prev.filter((w) => w.id !== deleteTarget.id));
        setBoards((prev) => prev.filter((b) => b.workspaceId !== deleteTarget.id));
        if (selectedWs === deleteTarget.id) setSelectedWs("");
      }
      setDeleteTarget(null);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setDeleting(false);
    }
  }

  async function confirmRename(e: React.FormEvent) {
    e.preventDefault();
    if (!renameTarget || !renameValue.trim()) return;
    setRenaming(true);
    try {
      const nextName = renameValue.trim();
      if (renameTarget.type === "board") {
        await apiFetch(`/api/boards/${renameTarget.id}`, {
          method: "PATCH",
          body: JSON.stringify({ title: nextName }),
        });
        setBoards((prev) =>
          prev.map((b) => (b.id === renameTarget.id ? { ...b, title: nextName } : b))
        );
      } else {
        await apiFetch(`/api/workspaces/${renameTarget.id}`, {
          method: "PATCH",
          body: JSON.stringify({ name: nextName }),
        });
        setWorkspaces((prev) =>
          prev.map((w) => (w.id === renameTarget.id ? { ...w, name: nextName } : w))
        );
      }
      setRenameTarget(null);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Rename failed");
    } finally {
      setRenaming(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#FAFAFB]">
        <div className="text-slate-500 text-sm font-medium">Loading Mirro...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen relative overflow-hidden bg-[#FAFAFB] text-slate-900 flex items-center justify-center p-6">
        {/* Minimal masked dot-grid & soft ambient top glow */}
        <div
          className="pointer-events-none absolute inset-0 opacity-60"
          style={{
            backgroundImage: "radial-gradient(#CBD5E1 1px, transparent 1px)",
            backgroundSize: "24px 24px",
            maskImage: "radial-gradient(ellipse 75% 70% at 50% 45%, #000 35%, transparent 100%)",
            WebkitMaskImage: "radial-gradient(ellipse 75% 70% at 50% 45%, #000 35%, transparent 100%)",
          }}
        />
        <div className="pointer-events-none absolute -top-48 left-1/2 -translate-x-1/2 w-[780px] h-[420px] rounded-full bg-gradient-to-tr from-indigo-200/45 via-violet-200/35 to-sky-200/40 blur-[100px]" />

        {/* Top-Right Smooth Liquid Visual */}
        <svg
          viewBox="0 0 600 600"
          className="pointer-events-none absolute -top-28 -right-28 w-[520px] h-[520px] opacity-80 animate-liquid-slow"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="liquidTopRight" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#818CF8" stopOpacity="0.35" />
              <stop offset="50%" stopColor="#C084FC" stopOpacity="0.28" />
              <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.25" />
            </linearGradient>
          </defs>
          <path
            fill="url(#liquidTopRight)"
            d="M423,98C479,134,536,184,545,247C554,310,515,386,458,437C401,488,326,514,256,500C186,486,121,432,87,366C53,300,50,222,87,162C124,102,201,60,275,58C349,56,367,62,423,98Z"
          />
        </svg>

        {/* Bottom-Left Smooth Liquid Visual */}
        <svg
          viewBox="0 0 600 600"
          className="pointer-events-none absolute -bottom-32 -left-28 w-[540px] h-[540px] opacity-80 animate-liquid-reverse"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="liquidBottomLeft" x1="0%" y1="100%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#6366F1" stopOpacity="0.32" />
              <stop offset="55%" stopColor="#A78BFA" stopOpacity="0.26" />
              <stop offset="100%" stopColor="#FDE68A" stopOpacity="0.35" />
            </linearGradient>
          </defs>
          <path
            fill="url(#liquidBottomLeft)"
            d="M446,133C502,175,532,250,515,317C498,384,434,443,361,477C288,511,206,520,145,480C84,440,44,351,57,269C70,187,136,112,213,82C290,52,390,91,446,133Z"
          />
        </svg>

        <div className="relative z-10 max-w-5xl w-full grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
          {/* Left Hero Showcase */}
          <div className="lg:col-span-7 space-y-6">
            <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-white/90 border border-slate-200/90 shadow-sm text-xs font-medium text-slate-600 backdrop-blur">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
              </span>
              <span className="bg-gradient-to-r from-slate-700 via-indigo-600 to-slate-700 bg-clip-text text-transparent animate-shimmer font-semibold">
                Yjs CRDT • Offline Merge • AI Facilitator
              </span>
            </div>

            <h1 className="text-4xl sm:text-5xl font-bold tracking-tight text-slate-950 leading-[1.08]">
              Think together on an{" "}
              <span className="bg-gradient-to-r from-indigo-600 via-violet-600 to-indigo-500 bg-clip-text text-transparent">
                infinite canvas
              </span>
              .
            </h1>

            <p className="text-base text-slate-500 max-w-xl leading-relaxed">
              Mirro brings multiplayer whiteboarding, conflict-free offline editing, and an async AI
              facilitator that clusters stickies, draws architecture diagrams, and summarizes action items.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
              {[
                { title: "60fps Canvas", desc: "Viewport-culled 2,000+ object rendering" },
                { title: "CRDT Sync", desc: "10+ editors & clean offline merge" },
                { title: "Undoable AI", desc: "Cluster, diagram & critique via CRDT" },
              ].map((feat) => (
                <div
                  key={feat.title}
                  className="p-4 rounded-2xl bg-white/80 backdrop-blur-sm border border-slate-200/80 shadow-sm hover:border-indigo-300 hover:-translate-y-0.5 transition duration-200"
                >
                  <div className="text-xs font-semibold text-slate-900 mb-1">{feat.title}</div>
                  <div className="text-[11px] text-slate-500 leading-snug">{feat.desc}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Right Minimal Auth Card */}
          <div className="lg:col-span-5">
            <div className="bg-white/95 backdrop-blur-xl rounded-3xl border border-slate-200/90 shadow-[0_20px_50px_-15px_rgba(15,23,42,0.12)] p-7">
              <div className="flex items-center gap-3 mb-2">
                <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 text-white flex items-center justify-center font-bold text-lg shadow-sm">
                  M
                </div>
                <div>
                  <h2 className="text-lg font-bold text-slate-900 leading-none">Mirro</h2>
                  <span className="text-[11px] text-slate-400">Collaborative Workspace</span>
                </div>
              </div>

              {error && (
                <div className="my-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">
                  {error}
                </div>
              )}

              <div className="flex gap-1 my-5 bg-slate-100 p-1 rounded-xl">
                <button
                  type="button"
                  onClick={() => setAuthMode("login")}
                  className={`flex-1 py-2 text-xs font-semibold rounded-lg transition ${
                    authMode === "login"
                      ? "bg-white text-slate-900 shadow-sm"
                      : "text-slate-500 hover:text-slate-900"
                  }`}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  onClick={() => setAuthMode("register")}
                  className={`flex-1 py-2 text-xs font-semibold rounded-lg transition ${
                    authMode === "register"
                      ? "bg-white text-slate-900 shadow-sm"
                      : "text-slate-500 hover:text-slate-900"
                  }`}
                >
                  Create account
                </button>
              </div>

              <form onSubmit={handleAuth} className="space-y-3">
                {authMode === "register" && (
                  <input
                    type="text"
                    placeholder="Full name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 transition"
                  />
                )}
                <input
                  type="email"
                  placeholder="Email address"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 transition"
                />
                <div className="relative">
                  <input
                    type={showPassword ? "text" : "password"}
                    placeholder="Password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    className="w-full pl-3.5 pr-10 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 transition"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 transition"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <button
                  type="submit"
                  className="w-full py-2.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white font-semibold text-sm shadow-sm transition"
                >
                  {authMode === "login" ? "Sign in to Workspace" : "Create Account"}
                </button>
              </form>

              <div className="my-5 flex items-center gap-3">
                <div className="h-px flex-1 bg-slate-200" />
                <span className="text-[11px] text-slate-400 uppercase tracking-wider">or</span>
                <div className="h-px flex-1 bg-slate-200" />
              </div>

              <button
                type="button"
                onClick={handleGuestLogin}
                className="w-full py-2.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 font-medium text-sm flex items-center justify-center gap-2 transition"
              >
                <Sparkles className="w-4 h-4 text-indigo-500" />
                Continue as Instant Guest
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const activeWorkspace = workspaces.find((w) => w.id === selectedWs);
  const visibleBoards = boards.filter((b) => !selectedWs || b.workspaceId === selectedWs);
  const isGuestUser = user.email.endsWith("@mirro.local");

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white/90 backdrop-blur border-b border-slate-200 px-6 py-3.5 flex items-center justify-between sticky top-0 z-20">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-indigo-600 to-violet-600 text-white flex items-center justify-center font-bold shadow-sm">
            M
          </div>
          <span className="font-bold text-lg text-slate-900">Mirro</span>
          <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-indigo-50 border border-indigo-100 text-indigo-700 font-semibold">
            CRDT + AI
          </span>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 text-sm text-slate-600">
            <div className="w-7 h-7 rounded-full bg-indigo-100 text-indigo-700 font-bold text-xs flex items-center justify-center">
              {user.name.slice(0, 1).toUpperCase()}
            </div>
            <span>
              <strong className="text-slate-900">{user.name}</strong>
            </span>
            {isGuestUser && (
              <span className="text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-700">
                Guest
              </span>
            )}
          </div>
          {isGuestUser ? (
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  setUpgradeMode("login");
                  setUpgradeError("");
                  setShowUpgradeModal(true);
                }}
                className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-xs font-medium text-slate-700 transition"
              >
                Sign in
              </button>
              <button
                onClick={() => {
                  setUpgradeMode("register");
                  setUpgradeError("");
                  setShowUpgradeModal(true);
                }}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold transition"
              >
                Save Account
              </button>
            </div>
          ) : (
            <button
              onClick={async () => {
                try {
                  await apiFetch("/api/auth/logout", { method: "POST" });
                } catch {
                  // ignore logout cleanup errors
                }
                clearStoredToken();
                setUser(null);
              }}
              className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-xs font-medium text-slate-600 hover:text-slate-900 flex items-center gap-1.5 transition"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign out
            </button>
          )}
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-6 py-8 grid grid-cols-1 md:grid-cols-[340px_1fr] gap-8">
        <aside className="space-y-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4">
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3 flex items-center gap-1.5">
              <Users className="w-3.5 h-3.5" /> Workspaces
            </h2>
            <div className="space-y-1 mb-4">
              <button
                onClick={() => setSelectedWs("")}
                className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-sm font-medium transition ${
                  selectedWs === ""
                    ? "bg-indigo-600 text-white shadow-sm"
                    : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                <span className="truncate">All Workspaces</span>
                <span
                  className={`text-[11px] px-1.5 py-0.5 rounded-md font-semibold ${
                    selectedWs === "" ? "bg-white/20 text-white" : "bg-slate-100 text-slate-500"
                  }`}
                >
                  {boards.length}
                </span>
              </button>
              {workspaces.map((ws) => {
                const count = boards.filter((b) => b.workspaceId === ws.id).length;
                const isSelected = selectedWs === ws.id;
                const isWsOwner = ws.ownerId === user.id;
                return (
                  <div
                    key={ws.id}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-sm font-medium transition group ${
                      isSelected
                        ? "bg-indigo-600 text-white shadow-sm"
                        : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedWs(ws.id)}
                      className="flex items-center gap-2 truncate flex-1 text-left"
                    >
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          isSelected ? "bg-emerald-300" : "bg-slate-300"
                        }`}
                      />
                      <span className="truncate">{ws.name}</span>
                    </button>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        className={`text-[11px] px-1.5 py-0.5 rounded-md font-semibold ${
                          isSelected ? "bg-white/20 text-white" : "bg-slate-100 text-slate-500"
                        }`}
                      >
                        {count}
                      </span>
                      {isWsOwner && (
                        <>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setRenameValue(ws.name);
                              setRenameTarget({ type: "workspace", id: ws.id, name: ws.name });
                            }}
                            title="Rename workspace"
                            className={`p-1 rounded-md opacity-70 group-hover:opacity-100 transition ${
                              isSelected
                                ? "hover:bg-white/20 text-white"
                                : "hover:bg-slate-200 text-slate-400 hover:text-slate-700"
                            }`}
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteTarget({
                                type: "workspace",
                                id: ws.id,
                                name: ws.name,
                                boardCount: count,
                              });
                            }}
                            title="Delete workspace"
                            className={`p-1 rounded-md opacity-70 group-hover:opacity-100 transition ${
                              isSelected
                                ? "hover:bg-white/20 text-white"
                                : "hover:bg-red-50 text-slate-400 hover:text-red-600"
                            }`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <form onSubmit={handleCreateWorkspace} className="flex gap-1.5">
              <input
                type="text"
                placeholder="New workspace..."
                value={newWsName}
                onChange={(e) => setNewWsName(e.target.value)}
                className="flex-1 min-w-0 px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <button
                type="submit"
                className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-medium transition"
              >
                Add
              </button>
            </form>
          </div>
        </aside>

        <section className="min-w-0 space-y-6">
          <div className="bg-gradient-to-r from-indigo-600 to-violet-600 rounded-2xl p-6 text-white shadow-lg shadow-indigo-500/15">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider px-2.5 py-1 rounded-full bg-white/15 border border-white/20 text-white">
                <Users className="w-3 h-3" />
                {activeWorkspace ? `Workspace: ${activeWorkspace.name}` : "All Workspaces"}
              </span>
              <span className="text-xs text-indigo-100">
                {visibleBoards.length} {visibleBoards.length === 1 ? "board" : "boards"}
              </span>
            </div>
            <h1 className="text-xl font-bold mb-1">
              {activeWorkspace ? activeWorkspace.name : "All Collaborative Whiteboards"}
            </h1>
            <p className="text-xs text-indigo-100 mb-4">
              {activeWorkspace
                ? `New boards created here will be added to "${activeWorkspace.name}".`
                : "Viewing boards across all your workspaces."}
            </p>
            <form
              onSubmit={handleCreateBoard}
              className="bg-white/10 backdrop-blur rounded-xl p-2 flex flex-wrap gap-2 items-center border border-white/20"
            >
              <input
                type="text"
                placeholder={
                  activeWorkspace
                    ? `New board in "${activeWorkspace.name}"...`
                    : "New board title (e.g. Q1 Architecture Brainstorm)"
                }
                value={newBoardTitle}
                onChange={(e) => setNewBoardTitle(e.target.value)}
                className="flex-1 min-w-[220px] px-3.5 py-2 rounded-lg bg-white text-slate-900 placeholder:text-slate-400 text-sm focus:outline-none"
              />
              <button
                type="submit"
                className="px-4 py-2 rounded-lg bg-slate-950 hover:bg-slate-900 text-white text-sm font-semibold flex items-center gap-1.5 transition"
              >
                <Plus className="w-4 h-4" />
                Create Board
              </button>
            </form>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {visibleBoards.map((board) => (
              <div
                key={board.id}
                onClick={() => router.push(`/board/${board.id}`)}
                className="cursor-pointer text-left bg-white rounded-2xl border border-slate-200/90 overflow-hidden hover:border-indigo-400 hover:shadow-[0_16px_36px_-12px_rgba(79,70,229,0.22)] hover:-translate-y-1 transition duration-200 group"
              >
                {/* Mini Canvas Diagram Preview */}
                <div className="h-28 bg-gradient-to-br from-slate-50 via-indigo-50/40 to-violet-50/50 border-b border-slate-100 relative p-3.5 flex items-start justify-between overflow-hidden">
                  {/* Subtle mini diagram sketch */}
                  <svg
                    viewBox="0 0 180 76"
                    className="absolute left-3 bottom-2 w-40 h-16 opacity-80 group-hover:scale-105 transition duration-300"
                    aria-hidden="true"
                  >
                    <rect x="6" y="14" width="44" height="28" rx="6" fill="#EEF2FF" stroke="#818CF8" strokeWidth="1.5" />
                    <path d="M50 28 C 72 28, 72 48, 94 48" fill="none" stroke="#94A3B8" strokeWidth="1.5" strokeDasharray="3 2" />
                    <rect x="94" y="34" width="46" height="28" rx="6" fill="#ECFDF5" stroke="#34D399" strokeWidth="1.5" />
                    <rect x="112" y="6" width="34" height="22" rx="4" fill="#FEF3C7" stroke="#FBBF24" strokeWidth="1.5" />
                    <circle cx="82" cy="18" r="3.5" fill="#6366F1" />
                  </svg>

                  <div className="w-8 h-8 rounded-xl bg-white/90 border border-slate-200/80 shadow-xs flex items-center justify-center text-indigo-600 z-10">
                    <Layout className="w-4 h-4" />
                  </div>

                  <div className="flex items-center gap-1.5 z-10">
                    <span className="text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full bg-white/95 border border-slate-200 text-slate-600 shadow-xs">
                      {board.role}
                    </span>
                    {board.role === "owner" && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenameValue(board.title);
                            setRenameTarget({ type: "board", id: board.id, name: board.title });
                          }}
                          title="Rename board"
                          className="p-1.5 rounded-lg bg-white/95 border border-slate-200 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 transition"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteTarget({ type: "board", id: board.id, name: board.title });
                          }}
                          title="Delete board"
                          className="p-1.5 rounded-lg bg-white/95 border border-slate-200 text-slate-400 hover:text-red-600 hover:bg-red-50 transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="p-4">
                  <h3 className="font-semibold text-slate-900 group-hover:text-indigo-600 transition mb-2.5 truncate">
                    {board.title}
                  </h3>
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span>Updated {new Date(board.updatedAt).toLocaleDateString()}</span>
                    <div className="flex items-center gap-2">
                      {board.members && board.members.length > 0 && (
                        <div className="flex -space-x-1.5">
                          {board.members.slice(0, 4).map((m, idx) => (
                            <div
                              key={m.userId}
                              title={`${m.name} (${m.role})`}
                              className={`w-6 h-6 rounded-full border-2 border-white text-white text-[10px] font-bold flex items-center justify-center ${
                                AVATAR_COLORS[idx % AVATAR_COLORS.length]
                              }`}
                            >
                              {m.name.slice(0, 1).toUpperCase()}
                            </div>
                          ))}
                          {board.members.length > 4 && (
                            <div className="w-6 h-6 rounded-full border-2 border-white bg-slate-200 text-slate-700 text-[10px] font-bold flex items-center justify-center">
                              +{board.members.length - 4}
                            </div>
                          )}
                        </div>
                      )}
                      <ArrowRight className="w-3.5 h-3.5 opacity-0 group-hover:opacity-100 transition" />
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {visibleBoards.length === 0 && (
            <div className="bg-white rounded-2xl border border-dashed border-slate-300 p-12 text-center space-y-2">
              <div className="w-12 h-12 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center mx-auto mb-2">
                <Layout className="w-6 h-6" />
              </div>
              <div className="font-semibold text-slate-800 text-sm">
                {activeWorkspace ? `No boards in "${activeWorkspace.name}" yet` : "No boards yet"}
              </div>
              <p className="text-slate-500 text-xs max-w-sm mx-auto">
                Enter a title above and click <strong>Create Board</strong> to launch your first realtime whiteboard.
              </p>
            </div>
          )}
        </section>
      </main>

      {/* Upgrade Guest Account Modal (preserves all guest workspaces, boards & shared links) */}
      {showUpgradeModal && (
        <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="animate-pop-in bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-sm w-full p-6 relative">
            <button
              onClick={() => setShowUpgradeModal(false)}
              className="absolute right-4 top-4 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
            >
              <X className="w-4 h-4" />
            </button>
            <h3 className="font-bold text-slate-900 text-lg mb-1">
              {upgradeMode === "register" ? "Save your Guest Account" : "Sign in to your Account"}
            </h3>
            <p className="text-xs text-slate-500 mb-4">
              All your workspaces, boards, and shared links will be preserved.
            </p>

            {upgradeError && (
              <div className="mb-3 p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs">
                {upgradeError}
              </div>
            )}

            <div className="flex gap-1 mb-4 bg-slate-100 p-1 rounded-xl">
              <button
                type="button"
                onClick={() => { setUpgradeMode("register"); setUpgradeError(""); }}
                className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition ${
                  upgradeMode === "register" ? "bg-white shadow-sm text-slate-900" : "text-slate-500"
                }`}
              >
                Create account
              </button>
              <button
                type="button"
                onClick={() => { setUpgradeMode("login"); setUpgradeError(""); }}
                className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition ${
                  upgradeMode === "login" ? "bg-white shadow-sm text-slate-900" : "text-slate-500"
                }`}
              >
                Sign in
              </button>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setUpgradeError("");
                try {
                  const guestToken = getStoredToken();
                  const endpoint = upgradeMode === "login" ? "/api/auth/login" : "/api/auth/register";
                  const payload =
                    upgradeMode === "login"
                      ? { email: upgradeEmail, password: upgradePassword, guestToken: guestToken || undefined }
                      : { email: upgradeEmail, name: upgradeName, password: upgradePassword, guestToken: guestToken || undefined };
                  const res = await apiFetch<{ token: string }>(endpoint, {
                    method: "POST",
                    body: JSON.stringify(payload),
                  });
                  setStoredToken(res.token);
                  setShowUpgradeModal(false);
                  await loadDashboard();
                } catch (err) {
                  setUpgradeError(err instanceof Error ? err.message : "Failed to save account");
                }
              }}
              className="space-y-3"
            >
              {upgradeMode === "register" && (
                <input
                  type="text"
                  placeholder="Full name"
                  value={upgradeName}
                  onChange={(e) => setUpgradeName(e.target.value)}
                  required
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              )}
              <input
                type="email"
                placeholder="Email address"
                value={upgradeEmail}
                onChange={(e) => setUpgradeEmail(e.target.value)}
                required
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <div className="relative">
                <input
                  type={showUpgradePw ? "text" : "password"}
                  placeholder="Password"
                  value={upgradePassword}
                  onChange={(e) => setUpgradePassword(e.target.value)}
                  required
                  className="w-full pl-3.5 pr-10 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => setShowUpgradePw((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                >
                  {showUpgradePw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <button
                type="submit"
                className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold transition"
              >
                {upgradeMode === "register" ? "Save Account & Keep Boards" : "Sign in & Merge Boards"}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Rename Modal (Owner Only) */}
      {renameTarget && (
        <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <form
            onSubmit={confirmRename}
            className="animate-pop-in bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-sm w-full p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-slate-900">
                Rename {renameTarget.type === "workspace" ? "Workspace" : "Board"}
              </h3>
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              autoFocus
              type="text"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              placeholder={renameTarget.type === "workspace" ? "Workspace name" : "Board title"}
              required
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                disabled={renaming}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={renaming}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-50"
              >
                {renaming ? "Saving..." : "Save"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete Confirmation Modal (Owner Only) */}
      {deleteTarget && (
        <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="animate-pop-in bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-md w-full p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-red-50 text-red-600 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-bold text-slate-900">
                    Delete {deleteTarget.type === "workspace" ? "Workspace" : "Board"}
                  </h3>
                  <p className="text-xs text-slate-500">This action is permanent and cannot be undone.</p>
                </div>
              </div>
              <button
                onClick={() => setDeleteTarget(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3.5 rounded-xl bg-red-50/70 border border-red-100 text-xs text-red-900 leading-relaxed">
              {deleteTarget.type === "workspace" ? (
                <>
                  Are you sure you want to delete workspace <strong>&ldquo;{deleteTarget.name}&rdquo;</strong>?{" "}
                  <strong>
                    All {deleteTarget.boardCount ?? 0} board{deleteTarget.boardCount === 1 ? "" : "s"} inside this
                    workspace will also be permanently deleted.
                  </strong>
                </>
              ) : (
                <>
                  Are you sure you want to delete board <strong>&ldquo;{deleteTarget.name}&rdquo;</strong>? All objects,
                  comments, and version history will be permanently removed.
                </>
              )}
            </div>

            <div className="flex gap-2 justify-end">
              <button
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                onClick={confirmDelete}
                disabled={deleting}
                className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold disabled:opacity-50"
              >
                {deleting ? "Deleting..." : `Delete ${deleteTarget.type === "workspace" ? "Workspace" : "Board"}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
