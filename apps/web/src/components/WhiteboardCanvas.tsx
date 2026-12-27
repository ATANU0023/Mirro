"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import type { BoardObject, BoardObjectType, BoardComment, Role } from "@mirro/shared";
import { hasRole } from "@mirro/shared";

export type ToolMode =
  | "select"
  | "pan"
  | "sticky"
  | "rect"
  | "ellipse"
  | "text"
  | "connector"
  | "frame"
  | "comment";

export interface CollaboratorPresence {
  clientId: number;
  name: string;
  color: string;
  cursor?: { x: number; y: number };
  viewport?: { cx: number; cy: number; zoom: number };
  selectedIds?: string[];
}

interface WhiteboardCanvasProps {
  objects: BoardObject[];
  comments: BoardComment[];
  role: Role;
  tool: ToolMode;
  setTool: (t: ToolMode) => void;
  selectedIds: string[];
  setSelectedIds: (ids: string[]) => void;
  presences: CollaboratorPresence[];
  onCursorMove: (x: number, y: number) => void;
  onCreateObject: (input: {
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
  }) => string;
  onUpdateObjects: (patches: Array<{ id: string; patch: Partial<BoardObject> }>) => void;
  onDeleteObjects: (ids: string[]) => void;
  onAddCommentAt: (x: number, y: number, sx: number, sy: number, objectId?: string) => void;
  onSelectComment?: (commentId: string, sx: number, sy: number) => void;
  onDismissOverlays?: () => void;
  onUndo: () => void;
  onRedo: () => void;
  canvasRefOut: React.MutableRefObject<HTMLCanvasElement | null>;
  zoom: number;
  setZoom: React.Dispatch<React.SetStateAction<number>>;
  focusRequest?: { ids: string[]; seq: number } | null;
  followingClientId?: number | null;
  onViewportChange?: (cx: number, cy: number, zoom: number) => void;
  onStopFollowing?: () => void;
}

type HandleDir = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

function getShapeAnchorPoint(shape: BoardObject, towardX: number, towardY: number): { x: number; y: number } {
  const cx = shape.x + shape.w / 2;
  const cy = shape.y + shape.h / 2;
  const dx = towardX - cx;
  const dy = towardY - cy;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return { x: cx, y: cy };

  if (shape.type === "ellipse") {
    const rx = shape.w / 2;
    const ry = shape.h / 2;
    const angle = Math.atan2(dy, dx);
    return { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) };
  }

  // Pick the closest edge center (top, bottom, left, right) for clean diagram routing
  if (Math.abs(dx) * shape.h > Math.abs(dy) * shape.w) {
    return dx >= 0 ? { x: shape.x + shape.w, y: cy } : { x: shape.x, y: cy };
  } else {
    return dy >= 0 ? { x: cx, y: shape.y + shape.h } : { x: cx, y: shape.y };
  }
}

function getObjectBounds(o: BoardObject) {
  if (o.type === "connector" && o.x2 !== undefined && o.y2 !== undefined) {
    const minX = Math.min(o.x, o.x2);
    const minY = Math.min(o.y, o.y2);
    const maxX = Math.max(o.x, o.x2);
    const maxY = Math.max(o.y, o.y2);
    return { x: minX, y: minY, w: Math.max(12, maxX - minX), h: Math.max(12, maxY - minY) };
  }
  return { x: o.x, y: o.y, w: o.w, h: o.h };
}

function hitTestObject(o: BoardObject, wx: number, wy: number): boolean {
  if (o.type === "connector" && o.x2 !== undefined && o.y2 !== undefined) {
    // Distance from point to line segment
    const dx = o.x2 - o.x;
    const dy = o.y2 - o.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(wx - o.x, wy - o.y) < 10;
    const t = Math.max(0, Math.min(1, ((wx - o.x) * dx + (wy - o.y) * dy) / lenSq));
    const px = o.x + t * dx;
    const py = o.y + t * dy;
    return Math.hypot(wx - px, wy - py) <= 10;
  }
  return wx >= o.x && wx <= o.x + o.w && wy >= o.y && wy <= o.y + o.h;
}

function wrapTextLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const paragraphs = text.split("\n");
  const lines: string[] = [];
  for (const para of paragraphs) {
    const words = para.split(" ");
    let current = "";
    for (const word of words) {
      const test = current ? `${current} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && current) {
        lines.push(current);
        current = word;
      } else {
        current = test;
      }
      // Break ultra-long words that exceed maxWidth on their own
      while (ctx.measureText(current).width > maxWidth && current.length > 1) {
        let sliceIdx = current.length - 1;
        while (sliceIdx > 1 && ctx.measureText(current.slice(0, sliceIdx)).width > maxWidth) {
          sliceIdx--;
        }
        lines.push(current.slice(0, sliceIdx));
        current = current.slice(sliceIdx);
      }
    }
    lines.push(current);
  }
  return lines;
}

export function WhiteboardCanvas({
  objects,
  comments,
  role,
  tool,
  setTool,
  selectedIds,
  setSelectedIds,
  presences,
  onCursorMove,
  onCreateObject,
  onUpdateObjects,
  onDeleteObjects,
  onAddCommentAt,
  onSelectComment,
  onDismissOverlays,
  onUndo,
  onRedo,
  canvasRefOut,
  zoom,
  setZoom,
  focusRequest,
  followingClientId,
  onViewportChange,
  onStopFollowing,
}: WhiteboardCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canEdit = hasRole(role, "editor");
  const canComment = hasRole(role, "commenter");

  const [pan, setPan] = useState({ x: 80, y: 80 });
  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const objectsRef = useRef(objects);
  objectsRef.current = objects;
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const presencesRef = useRef(presences);
  presencesRef.current = presences;
  const lastCursorSentRef = useRef(0);
  const rafPatchRef = useRef<number | null>(null);
  const pendingPatchesRef = useRef<Array<{ id: string; patch: Partial<BoardObject> }> | null>(null);

  const [spaceDown, setSpaceDown] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);

  const dragStateRef = useRef<{
    mode: "none" | "pan" | "move" | "resize" | "marquee" | "connector" | "connector-endpoint";
    startScreenX: number;
    startScreenY: number;
    startWorldX: number;
    startWorldY: number;
    startPanX: number;
    startPanY: number;
    resizeHandle?: HandleDir;
    connectorEndpoint?: "start" | "end" | "mid";
    initialObjects?: Map<string, BoardObject>;
    connectorStartObjId?: string;
    connectorCurrent?: { x: number; y: number };
  }>({
    mode: "none",
    startScreenX: 0,
    startScreenY: 0,
    startWorldX: 0,
    startWorldY: 0,
    startPanX: 0,
    startPanY: 0,
  });

  useEffect(() => {
    canvasRefOut.current = canvasRef.current;
  }, [canvasRefOut]);

  // Auto-pan & zoom to newly generated AI objects
  useEffect(() => {
    if (!focusRequest || focusRequest.ids.length === 0) return;
    const container = containerRef.current;
    if (!container) return;
    const targets = objectsRef.current.filter((o) => focusRequest.ids.includes(o.id));
    if (targets.length === 0) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const o of targets) {
      const b = getObjectBounds(o);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }

    const rect = container.getBoundingClientRect();
    const bw = Math.max(100, maxX - minX);
    const bh = Math.max(100, maxY - minY);
    const nextZoom = Math.min(1.1, Math.max(0.35, Math.min((rect.width - 160) / bw, (rect.height - 160) / bh)));
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    setZoom(nextZoom);
    setPan({
      x: rect.width / 2 - centerX * nextZoom,
      y: rect.height / 2 - centerY * nextZoom,
    });
  }, [focusRequest, setZoom]);

  // Report own viewport center to Awareness
  useEffect(() => {
    if (!onViewportChange || followingClientId) return;
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const cx = (rect.width / 2 - pan.x) / zoom;
    const cy = (rect.height / 2 - pan.y) / zoom;
    onViewportChange(cx, cy, zoom);
  }, [pan, zoom, followingClientId, onViewportChange]);

  // Follow collaborator's viewport (pan/zoom) so their cursor moves naturally across the board
  useEffect(() => {
    if (!followingClientId) return;
    const target = presences.find((p) => p.clientId === followingClientId);
    const container = containerRef.current;
    if (!target || !container) return;
    const rect = container.getBoundingClientRect();

    if (target.viewport) {
      const z = target.viewport.zoom || zoomRef.current;
      setZoom(z);
      setPan({
        x: rect.width / 2 - target.viewport.cx * z,
        y: rect.height / 2 - target.viewport.cy * z,
      });
    } else if (target.cursor) {
      // Only pan if their cursor is outside our visible screen (never lock cursor to center)
      const z = zoomRef.current;
      const sx = target.cursor.x * z + panRef.current.x;
      const sy = target.cursor.y * z + panRef.current.y;
      if (sx < 40 || sx > rect.width - 40 || sy < 40 || sy > rect.height - 40) {
        setPan({
          x: rect.width / 2 - target.cursor.x * z,
          y: rect.height / 2 - target.cursor.y * z,
        });
      }
    }
  }, [followingClientId, presences, setZoom]);

  const screenToWorld = useCallback((sx: number, sy: number) => {
    return {
      x: (sx - panRef.current.x) / zoomRef.current,
      y: (sy - panRef.current.y) / zoomRef.current,
    };
  }, []);

  const clipboardRef = useRef<BoardObject[]>([]);

  // Keyboard shortcuts (Undo/Redo, Copy/Paste/Duplicate, Delete, Tool hotkeys)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (editingId) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;

      const key = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;

      if (e.code === "Space") {
        setSpaceDown(true);
      } else if (mod && key === "z") {
        e.preventDefault();
        if (e.shiftKey) onRedo();
        else onUndo();
      } else if (mod && key === "y") {
        e.preventDefault();
        onRedo();
      } else if (mod && key === "c" && selectedIds.length > 0) {
        e.preventDefault();
        clipboardRef.current = objects
          .filter((o) => selectedIds.includes(o.id))
          .map((o) => ({ ...o }));
      } else if (mod && key === "v" && canEdit && clipboardRef.current.length > 0) {
        e.preventDefault();
        const newIds: string[] = [];
        const idMap = new Map<string, string>();
        // First pass: create non-connectors
        for (const item of clipboardRef.current) {
          if (item.type === "connector") continue;
          const newId = onCreateObject({
            type: item.type,
            x: item.x + 28,
            y: item.y + 28,
            w: item.w,
            h: item.h,
            text: item.text,
            fontSize: item.fontSize,
            lineStyle: item.lineStyle,
            shapeKind: item.shapeKind,
            color: item.color,
            strokeColor: item.strokeColor,
          });
          idMap.set(item.id, newId);
          newIds.push(newId);
        }
        // Second pass: create connectors
        for (const item of clipboardRef.current) {
          if (item.type !== "connector") continue;
          const newId = onCreateObject({
            type: "connector",
            x: item.x + 28,
            y: item.y + 28,
            x2: item.x2 !== undefined ? item.x2 + 28 : undefined,
            y2: item.y2 !== undefined ? item.y2 + 28 : undefined,
            fromId: item.fromId ? idMap.get(item.fromId) : undefined,
            toId: item.toId ? idMap.get(item.toId) : undefined,
            text: item.text,
            lineStyle: item.lineStyle,
            connectorType: item.connectorType,
            arrowHead: item.arrowHead,
            strokeColor: item.strokeColor,
          });
          newIds.push(newId);
        }
        // Shift clipboard so repeated Ctrl+V cascades neatly
        clipboardRef.current = clipboardRef.current.map((item) => ({
          ...item,
          x: item.x + 28,
          y: item.y + 28,
          x2: item.x2 !== undefined ? item.x2 + 28 : undefined,
          y2: item.y2 !== undefined ? item.y2 + 28 : undefined,
        }));
        if (newIds.length > 0) setSelectedIds(newIds);
      } else if ((e.key === "Delete" || e.key === "Backspace") && canEdit && selectedIds.length > 0) {
        e.preventDefault();
        onDeleteObjects(selectedIds);
        setSelectedIds([]);
      } else if (!mod && key === "v") setTool("select");
      else if (!mod && key === "h") setTool("pan");
      else if (!mod && key === "s") setTool("sticky");
      else if (!mod && key === "r") setTool("rect");
      else if (!mod && key === "o") setTool("ellipse");
      else if (!mod && key === "t") setTool("text");
      else if (!mod && key === "c") setTool("connector");
      else if (!mod && key === "f") setTool("frame");
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpaceDown(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [editingId, canEdit, objects, selectedIds, onCreateObject, onDeleteObjects, setSelectedIds, onUndo, onRedo, setTool]);

  // High-performance Canvas 2D Render Loop with Viewport Culling
  useEffect(() => {
    let rafId = 0;
    const render = () => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const dpr = window.devicePixelRatio || 1;
      const rect = container.getBoundingClientRect();
      if (canvas.width !== Math.floor(rect.width * dpr) || canvas.height !== Math.floor(rect.height * dpr)) {
        canvas.width = Math.floor(rect.width * dpr);
        canvas.height = Math.floor(rect.height * dpr);
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = "#F8FAFC";
      ctx.fillRect(0, 0, rect.width, rect.height);

      // Subtle dot grid
      const gridSize = 32 * zoom;
      if (gridSize >= 8) {
        ctx.fillStyle = "#CBD5E1";
        const offsetX = ((pan.x % gridSize) + gridSize) % gridSize;
        const offsetY = ((pan.y % gridSize) + gridSize) % gridSize;
        for (let gx = offsetX; gx < rect.width; gx += gridSize) {
          for (let gy = offsetY; gy < rect.height; gy += gridSize) {
            ctx.fillRect(gx - 0.75, gy - 0.75, 1.5, 1.5);
          }
        }
      }

      // World transform
      ctx.translate(pan.x, pan.y);
      ctx.scale(zoom, zoom);

      // Visible world bounds for viewport culling (critical for 2,000+ objects!)
      const viewMinX = -pan.x / zoom - 100;
      const viewMinY = -pan.y / zoom - 100;
      const viewMaxX = (rect.width - pan.x) / zoom + 100;
      const viewMaxY = (rect.height - pan.y) / zoom + 100;

      const objMap = new Map(objects.map((o) => [o.id, o]));

      // Draw frames first, then shapes/stickies, then connectors
      const ordered = [
        ...objects.filter((o) => o.type === "frame"),
        ...objects.filter((o) => o.type !== "frame" && o.type !== "connector"),
        ...objects.filter((o) => o.type === "connector"),
      ];

      for (const obj of ordered) {
        const bounds = getObjectBounds(obj);
        // Viewport culling
        if (
          bounds.x + bounds.w < viewMinX ||
          bounds.x > viewMaxX ||
          bounds.y + bounds.h < viewMinY ||
          bounds.y > viewMaxY
        ) {
          continue;
        }

        const isSelected = selectedIds.includes(obj.id);
        const fill = obj.color || (obj.type === "sticky" ? "#FEF08A" : "#DBEAFE");
        const stroke = obj.strokeColor || "#334155";

        if (obj.type === "frame") {
          ctx.fillStyle = fill;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = 2;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.roundRect(obj.x, obj.y, obj.w, obj.h, 10);
          ctx.fill();
          ctx.stroke();
          ctx.setLineDash([]);
          if (obj.text && zoom > 0.25) {
            ctx.fillStyle = "#334155";
            ctx.font = "600 15px Inter, sans-serif";
            ctx.fillText(obj.text, obj.x + 14, obj.y + 26);
          }
        } else if (obj.type === "sticky") {
          ctx.save();
          ctx.shadowColor = "rgba(15, 23, 42, 0.12)";
          ctx.shadowBlur = 8;
          ctx.shadowOffsetY = 3;
          ctx.fillStyle = fill;
          ctx.fillRect(obj.x, obj.y, obj.w, obj.h);
          ctx.restore();
          ctx.strokeStyle = "rgba(15,23,42,0.12)";
          ctx.lineWidth = 1;
          ctx.strokeRect(obj.x, obj.y, obj.w, obj.h);
        } else if (obj.type === "rect") {
          ctx.fillStyle = fill;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = 2;
          if (obj.lineStyle === "dashed") ctx.setLineDash([8, 6]);
          else if (obj.lineStyle === "dotted") ctx.setLineDash([2, 5]);
          ctx.beginPath();
          const sk = obj.shapeKind ?? "rect";
          if (sk === "diamond") {
            ctx.moveTo(obj.x + obj.w / 2, obj.y);
            ctx.lineTo(obj.x + obj.w, obj.y + obj.h / 2);
            ctx.lineTo(obj.x + obj.w / 2, obj.y + obj.h);
            ctx.lineTo(obj.x, obj.y + obj.h / 2);
            ctx.closePath();
          } else if (sk === "triangle") {
            ctx.moveTo(obj.x + obj.w / 2, obj.y);
            ctx.lineTo(obj.x + obj.w, obj.y + obj.h);
            ctx.lineTo(obj.x, obj.y + obj.h);
            ctx.closePath();
          } else if (sk === "hexagon") {
            const dx = obj.w * 0.22;
            ctx.moveTo(obj.x + dx, obj.y);
            ctx.lineTo(obj.x + obj.w - dx, obj.y);
            ctx.lineTo(obj.x + obj.w, obj.y + obj.h / 2);
            ctx.lineTo(obj.x + obj.w - dx, obj.y + obj.h);
            ctx.lineTo(obj.x + dx, obj.y + obj.h);
            ctx.lineTo(obj.x, obj.y + obj.h / 2);
            ctx.closePath();
          } else if (sk === "star") {
            const cx = obj.x + obj.w / 2;
            const cy = obj.y + obj.h / 2;
            const outerR = Math.min(obj.w, obj.h) / 2;
            const innerR = outerR * 0.45;
            for (let i = 0; i < 10; i++) {
              const r = i % 2 === 0 ? outerR : innerR;
              const ang = -Math.PI / 2 + (i * Math.PI) / 5;
              const px = cx + r * Math.cos(ang);
              const py = cy + r * Math.sin(ang);
              if (i === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.closePath();
          } else if (sk === "cloud") {
            const x = obj.x;
            const y = obj.y;
            const w = obj.w;
            const h = obj.h;
            ctx.moveTo(x + w * 0.25, y + h * 0.8);
            ctx.bezierCurveTo(x, y + h * 0.8, x, y + h * 0.45, x + w * 0.2, y + h * 0.4);
            ctx.bezierCurveTo(x + w * 0.2, y + h * 0.1, x + w * 0.55, y + h * 0.05, x + w * 0.65, y + h * 0.28);
            ctx.bezierCurveTo(x + w * 0.85, y + h * 0.2, x + w, y + h * 0.45, x + w * 0.9, y + h * 0.65);
            ctx.bezierCurveTo(x + w, y + h * 0.85, x + w * 0.75, y + h * 0.85, x + w * 0.25, y + h * 0.8);
            ctx.closePath();
          } else {
            ctx.roundRect(obj.x, obj.y, obj.w, obj.h, 8);
          }
          ctx.fill();
          ctx.stroke();
          ctx.setLineDash([]);
        } else if (obj.type === "ellipse") {
          ctx.fillStyle = fill;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = 2;
          if (obj.lineStyle === "dashed") ctx.setLineDash([8, 6]);
          else if (obj.lineStyle === "dotted") ctx.setLineDash([2, 5]);
          ctx.beginPath();
          ctx.ellipse(obj.x + obj.w / 2, obj.y + obj.h / 2, obj.w / 2, obj.h / 2, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.setLineDash([]);
        } else if (obj.type === "connector") {
          let x1 = obj.x;
          let y1 = obj.y;
          let x2 = obj.x2 ?? obj.x + obj.w;
          let y2 = obj.y2 ?? obj.y + obj.h;
          const fromShape = obj.fromId ? objMap.get(obj.fromId) : undefined;
          const toShape = obj.toId ? objMap.get(obj.toId) : undefined;
          const toCenter = toShape ? { x: toShape.x + toShape.w / 2, y: toShape.y + toShape.h / 2 } : { x: x2, y: y2 };
          const fromCenter = fromShape ? { x: fromShape.x + fromShape.w / 2, y: fromShape.y + fromShape.h / 2 } : { x: x1, y: y1 };

          if (fromShape) {
            const p1 = getShapeAnchorPoint(fromShape, toCenter.x, toCenter.y);
            x1 = p1.x;
            y1 = p1.y;
          }
          if (toShape) {
            const p2 = getShapeAnchorPoint(toShape, fromCenter.x, fromCenter.y);
            x2 = p2.x;
            y2 = p2.y;
          }

          const cType = obj.connectorType ?? "straight";
          const arrowMode = obj.arrowHead ?? "end";

          ctx.save();
          ctx.strokeStyle = isSelected ? "#4F46E5" : stroke;
          ctx.lineWidth = isSelected ? 2.5 : 2;
          if (obj.lineStyle === "dashed") ctx.setLineDash([8, 6]);
          else if (obj.lineStyle === "dotted") ctx.setLineDash([2, 5]);

          ctx.beginPath();
          ctx.moveTo(x1, y1);
          let endAngle = Math.atan2(y2 - y1, x2 - x1);
          let startAngle = Math.atan2(y1 - y2, x1 - x2);
          let midHandleX = obj.cx ?? (x1 + x2) / 2;
          let midHandleY = obj.cy ?? (y1 + y2) / 2;

          if (cType === "curved") {
            const ctrlX = 2 * midHandleX - (x1 + x2) / 2;
            const ctrlY = 2 * midHandleY - (y1 + y2) / 2;
            ctx.quadraticCurveTo(ctrlX, ctrlY, x2, y2);
            endAngle = Math.atan2(y2 - ctrlY, x2 - ctrlX) || endAngle;
            startAngle = Math.atan2(y1 - ctrlY, x1 - ctrlX) || startAngle;
          } else if (cType === "elbow") {
            const midX = obj.cx ?? (x1 + x2) / 2;
            midHandleX = midX;
            midHandleY = (y1 + y2) / 2;
            ctx.lineTo(midX, y1);
            ctx.lineTo(midX, y2);
            ctx.lineTo(x2, y2);
            endAngle = x2 >= midX ? 0 : Math.PI;
            startAngle = x1 <= midX ? Math.PI : 0;
          } else {
            ctx.lineTo(x2, y2);
          }
          ctx.stroke();
          ctx.setLineDash([]);

          const drawArrowHead = (px: number, py: number, ang: number) => {
            const headLen = 11;
            ctx.fillStyle = isSelected ? "#4F46E5" : stroke;
            ctx.beginPath();
            ctx.moveTo(px, py);
            ctx.lineTo(px - headLen * Math.cos(ang - Math.PI / 6), py - headLen * Math.sin(ang - Math.PI / 6));
            ctx.lineTo(px - headLen * Math.cos(ang + Math.PI / 6), py - headLen * Math.sin(ang + Math.PI / 6));
            ctx.closePath();
            ctx.fill();
          };

          if (arrowMode === "end" || arrowMode === "both") {
            drawArrowHead(x2, y2, endAngle);
          }
          if (arrowMode === "start" || arrowMode === "both") {
            drawArrowHead(x1, y1, startAngle);
          }

          // Draggable start, middle, and end handles when selected
          if (isSelected && canEdit) {
            const r = 6 / zoom;
            for (const [hx, hy] of [
              [x1, y1],
              [midHandleX, midHandleY],
              [x2, y2],
            ]) {
              ctx.fillStyle = "#FFFFFF";
              ctx.strokeStyle = "#4F46E5";
              ctx.lineWidth = 2 / zoom;
              ctx.beginPath();
              ctx.arc(hx, hy, r, 0, Math.PI * 2);
              ctx.fill();
              ctx.stroke();
            }
          }
          ctx.restore();

          if (obj.text && zoom > 0.35) {
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2;
            ctx.fillStyle = "#FFFFFF";
            ctx.fillRect(mx - 28, my - 10, 56, 20);
            ctx.fillStyle = "#334155";
            ctx.font = "500 12px Inter, sans-serif";
            ctx.textAlign = "center";
            ctx.fillText(obj.text, mx, my + 4);
            ctx.textAlign = "left";
          }
        }

        // Draw text for sticky, rect, ellipse, text (skip if zoomed far out for LOD speed)
        if (obj.text && obj.type !== "frame" && obj.type !== "connector" && zoom > 0.25 && editingId !== obj.id) {
          ctx.save();
          ctx.fillStyle = "#0F172A";
          const fs = obj.fontSize ?? 14;
          ctx.font = `${fs}px Inter, sans-serif`;
          ctx.textBaseline = "top";
          const isCenteredShape = obj.type === "rect" || obj.type === "ellipse";
          const padX = isCenteredShape ? Math.max(24, obj.w * 0.2) : 24;
          const lines = wrapTextLines(ctx, obj.text, Math.max(40, obj.w - padX));
          const lineH = fs * 1.25;
          const maxLines = Math.max(1, Math.floor((obj.h - 20) / lineH));
          const visibleLines = lines.slice(0, maxLines);

          if (isCenteredShape) {
            ctx.textAlign = "center";
            const totalH = visibleLines.length * lineH;
            const startY = obj.y + Math.max(10, (obj.h - totalH) / 2);
            visibleLines.forEach((line, idx) => {
              ctx.fillText(line, obj.x + obj.w / 2, startY + idx * lineH);
            });
          } else {
            ctx.textAlign = "left";
            visibleLines.forEach((line, idx) => {
              ctx.fillText(line, obj.x + 12, obj.y + 12 + idx * lineH);
            });
          }
          ctx.restore();
        }

        // Selection outline & 8 resize handles
        if (isSelected && obj.type !== "connector") {
          ctx.strokeStyle = "#4F46E5";
          ctx.lineWidth = 2 / zoom;
          ctx.strokeRect(obj.x - 2, obj.y - 2, obj.w + 4, obj.h + 4);

          if (selectedIds.length === 1 && canEdit) {
            const hs = 8 / zoom;
            const handles = [
              [obj.x, obj.y],
              [obj.x + obj.w / 2, obj.y],
              [obj.x + obj.w, obj.y],
              [obj.x + obj.w, obj.y + obj.h / 2],
              [obj.x + obj.w, obj.y + obj.h],
              [obj.x + obj.w / 2, obj.y + obj.h],
              [obj.x, obj.y + obj.h],
              [obj.x, obj.y + obj.h / 2],
            ];
            ctx.fillStyle = "#FFFFFF";
            ctx.strokeStyle = "#4F46E5";
            ctx.lineWidth = 1.5 / zoom;
            for (const [hx, hy] of handles) {
              ctx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
              ctx.strokeRect(hx - hs / 2, hy - hs / 2, hs, hs);
            }
          }
        }
      }

      // Draw active connector preview
      if (dragStateRef.current.mode === "connector" && dragStateRef.current.connectorCurrent) {
        ctx.strokeStyle = "#4F46E5";
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(dragStateRef.current.startWorldX, dragStateRef.current.startWorldY);
        ctx.lineTo(dragStateRef.current.connectorCurrent.x, dragStateRef.current.connectorCurrent.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Draw comment pins (teardrop/circle badge with author's initial)
      for (const c of comments) {
        if (c.resolved || c.parentId) continue;
        let cx = c.x;
        let cy = c.y;
        if (c.objectId && objMap.has(c.objectId)) {
          const target = objMap.get(c.objectId)!;
          // When attached to an object, (x, y) is stored as relative offset from (target.x, target.y)
          cx = c.x !== undefined ? target.x + c.x : target.x + target.w - 10;
          cy = c.y !== undefined ? target.y + c.y : target.y - 10;
        }
        if (cx === undefined || cy === undefined) continue;
        const r = 14 / Math.max(0.65, zoom);
        const outerR = r + 2.5 / Math.max(0.65, zoom);
        const drawBubblePin = (radius: number) => {
          ctx.beginPath();
          ctx.moveTo(cx - radius, cy + radius);
          ctx.lineTo(cx - radius, cy);
          ctx.arc(cx, cy, radius, Math.PI, Math.PI * 0.5, false);
          ctx.closePath();
        };

        ctx.save();
        ctx.shadowColor = "rgba(15, 23, 42, 0.22)";
        ctx.shadowBlur = 7;
        ctx.shadowOffsetY = 2;
        ctx.fillStyle = "#FFFFFF";
        drawBubblePin(outerR);
        ctx.fill();
        ctx.restore();

        ctx.save();
        ctx.fillStyle = "#EA580C";
        ctx.beginPath();
        ctx.arc(cx, cy, r - 1 / Math.max(0.65, zoom), 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.font = `700 ${Math.round(12 / Math.max(0.65, zoom))}px Inter, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText((c.authorName || "U").slice(0, 1).toUpperCase(), cx, cy + 0.5);
        ctx.restore();
      }

      // Draw marquee selection box
      if (marquee) {
        const mx = Math.min(marquee.x1, marquee.x2);
        const my = Math.min(marquee.y1, marquee.y2);
        const mw = Math.abs(marquee.x2 - marquee.x1);
        const mh = Math.abs(marquee.y2 - marquee.y1);
        ctx.fillStyle = "rgba(79, 70, 229, 0.08)";
        ctx.strokeStyle = "#4F46E5";
        ctx.lineWidth = 1.5 / zoom;
        ctx.fillRect(mx, my, mw, mh);
        ctx.strokeRect(mx, my, mw, mh);
      }

      // Draw collaborator live cursors & names
      for (const p of presences) {
        if (!p.cursor) continue;
        const { x: cx, y: cy } = p.cursor;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.scale(1 / zoom, 1 / zoom);

        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, 16);
        ctx.lineTo(5, 12);
        ctx.lineTo(12, 12);
        ctx.closePath();
        ctx.fill();

        ctx.font = "600 11px Inter, sans-serif";
        const tw = ctx.measureText(p.name).width;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.roundRect(10, 14, tw + 12, 20, 4);
        ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.fillText(p.name, 16, 28);
        ctx.restore();
      }

      ctx.restore();
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [objects, comments, selectedIds, presences, pan, zoom, marquee, editingId, canEdit]);

  const getResizeHandleAt = (obj: BoardObject, wx: number, wy: number): HandleDir | null => {
    const tol = 10 / zoom;
    const pts: Array<[HandleDir, number, number]> = [
      ["nw", obj.x, obj.y],
      ["n", obj.x + obj.w / 2, obj.y],
      ["ne", obj.x + obj.w, obj.y],
      ["e", obj.x + obj.w, obj.y + obj.h / 2],
      ["se", obj.x + obj.w, obj.y + obj.h],
      ["s", obj.x + obj.w / 2, obj.y + obj.h],
      ["sw", obj.x, obj.y + obj.h],
      ["w", obj.x, obj.y + obj.h / 2],
    ];
    for (const [dir, hx, hy] of pts) {
      if (Math.abs(wx - hx) <= tol && Math.abs(wy - hy) <= tol) return dir;
    }
    return null;
  };

  const flushPatches = useCallback(
    (patches: Array<{ id: string; patch: Partial<BoardObject> }>) => {
      pendingPatchesRef.current = patches;
      if (rafPatchRef.current !== null) return;
      rafPatchRef.current = requestAnimationFrame(() => {
        rafPatchRef.current = null;
        if (pendingPatchesRef.current) {
          onUpdateObjects(pendingPatchesRef.current);
          pendingPatchesRef.current = null;
        }
      });
    },
    [onUpdateObjects]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if synthetic event
    }
    if (document.activeElement instanceof HTMLElement && document.activeElement.tagName !== "TEXTAREA") {
      document.activeElement.blur();
    }
    if (editingId) {
      commitInlineEdit();
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorld(sx, sy);

    // Middle mouse, spacebar, or Pan tool
    if (e.button === 1 || spaceDown || tool === "pan") {
      if (followingClientId) onStopFollowing?.();
      dragStateRef.current = {
        mode: "pan",
        startScreenX: sx,
        startScreenY: sy,
        startWorldX: world.x,
        startWorldY: world.y,
        startPanX: pan.x,
        startPanY: pan.y,
      };
      return;
    }

    if (tool === "comment") {
      if (!canComment) return;
      const hit = [...objects].reverse().find((o) => hitTestObject(o, world.x, world.y));
      onAddCommentAt(world.x, world.y, sx, sy, hit?.id);
      setTool("select");
      return;
    }

    onDismissOverlays?.();

    // Check if user clicked on an existing unresolved comment pin
    if (tool === "select" && onSelectComment) {
      const objMapLocal = new Map(objects.map((o) => [o.id, o]));
      const pinTol = 16 / Math.max(0.65, zoom);
      const hitPin = [...comments].reverse().find((c) => {
        if (c.resolved || c.parentId) return false;
        let cx = c.x;
        let cy = c.y;
        if (c.objectId && objMapLocal.has(c.objectId)) {
          const t = objMapLocal.get(c.objectId)!;
          cx = c.x !== undefined ? t.x + c.x : t.x + t.w - 10;
          cy = c.y !== undefined ? t.y + c.y : t.y - 10;
        }
        if (cx === undefined || cy === undefined) return false;
        return Math.hypot(world.x - cx, world.y - cy) <= pinTol;
      });
      if (hitPin) {
        onSelectComment(hitPin.id, sx, sy);
        return;
      }
    }

    // Creation tools
    if (tool !== "select") {
      if (!canEdit) return;
      if (tool === "connector") {
        const startObj = [...objects].reverse().find((o) => o.type !== "connector" && hitTestObject(o, world.x, world.y));
        dragStateRef.current = {
          mode: "connector",
          startScreenX: sx,
          startScreenY: sy,
          startWorldX: world.x,
          startWorldY: world.y,
          startPanX: pan.x,
          startPanY: pan.y,
          connectorStartObjId: startObj?.id,
          connectorCurrent: { x: world.x, y: world.y },
        };
        return;
      }

      const id = onCreateObject({
        type: tool,
        x: world.x - 90,
        y: world.y - 60,
        text: tool === "sticky" ? "New note" : tool === "frame" ? "Frame" : tool === "text" ? "Text" : "",
      });
      setSelectedIds([id]);
      setTool("select");
      return;
    }

    // Check resize handle or connector endpoint handle on single selected object
    if (selectedIds.length === 1 && canEdit) {
      const selObj = objects.find((o) => o.id === selectedIds[0]);
      if (selObj && selObj.type === "connector") {
        const tol = 12 / zoom;
        let x1 = selObj.x;
        let y1 = selObj.y;
        let x2 = selObj.x2 ?? selObj.x + selObj.w;
        let y2 = selObj.y2 ?? selObj.y + selObj.h;
        const fromShape = selObj.fromId ? objects.find((o) => o.id === selObj.fromId) : undefined;
        const toShape = selObj.toId ? objects.find((o) => o.id === selObj.toId) : undefined;
        if (fromShape) {
          const p = getShapeAnchorPoint(
            fromShape,
            toShape ? toShape.x + toShape.w / 2 : x2,
            toShape ? toShape.y + toShape.h / 2 : y2
          );
          x1 = p.x;
          y1 = p.y;
        }
        if (toShape) {
          const p = getShapeAnchorPoint(
            toShape,
            fromShape ? fromShape.x + fromShape.w / 2 : x1,
            fromShape ? fromShape.y + fromShape.h / 2 : y1
          );
          x2 = p.x;
          y2 = p.y;
        }
        const midX = selObj.cx ?? (x1 + x2) / 2;
        const midY = selObj.connectorType === "elbow" ? (y1 + y2) / 2 : (selObj.cy ?? (y1 + y2) / 2);
        if (Math.hypot(world.x - midX, world.y - midY) <= tol) {
          dragStateRef.current = {
            mode: "connector-endpoint",
            connectorEndpoint: "mid",
            startScreenX: sx,
            startScreenY: sy,
            startWorldX: world.x,
            startWorldY: world.y,
            startPanX: pan.x,
            startPanY: pan.y,
            initialObjects: new Map([[selObj.id, { ...selObj }]]),
          };
          return;
        }
        if (Math.hypot(world.x - x1, world.y - y1) <= tol) {
          dragStateRef.current = {
            mode: "connector-endpoint",
            connectorEndpoint: "start",
            startScreenX: sx,
            startScreenY: sy,
            startWorldX: world.x,
            startWorldY: world.y,
            startPanX: pan.x,
            startPanY: pan.y,
            initialObjects: new Map([[selObj.id, { ...selObj }]]),
          };
          return;
        }
        if (Math.hypot(world.x - x2, world.y - y2) <= tol) {
          dragStateRef.current = {
            mode: "connector-endpoint",
            connectorEndpoint: "end",
            startScreenX: sx,
            startScreenY: sy,
            startWorldX: world.x,
            startWorldY: world.y,
            startPanX: pan.x,
            startPanY: pan.y,
            initialObjects: new Map([[selObj.id, { ...selObj }]]),
          };
          return;
        }
      } else if (selObj && selObj.type !== "connector") {
        const handle = getResizeHandleAt(selObj, world.x, world.y);
        if (handle) {
          dragStateRef.current = {
            mode: "resize",
            startScreenX: sx,
            startScreenY: sy,
            startWorldX: world.x,
            startWorldY: world.y,
            startPanX: pan.x,
            startPanY: pan.y,
            resizeHandle: handle,
            initialObjects: new Map([[selObj.id, { ...selObj }]]),
          };
          return;
        }
      }
    }

    // Hit test objects (top-most first; frames behind shapes)
    const hitOrder = [
      ...objects.filter((o) => o.type !== "frame"),
      ...objects.filter((o) => o.type === "frame"),
    ];
    const hit = [...hitOrder].reverse().find((o) => hitTestObject(o, world.x, world.y));

    if (hit) {
      let nextSelection = selectedIds;
      if (e.shiftKey) {
        nextSelection = selectedIds.includes(hit.id)
          ? selectedIds.filter((id) => id !== hit.id)
          : [...selectedIds, hit.id];
      } else if (!selectedIds.includes(hit.id)) {
        nextSelection = [hit.id];
      }
      setSelectedIds(nextSelection);

      if (canEdit) {
        const initMap = new Map<string, BoardObject>();
        for (const id of nextSelection) {
          const obj = objects.find((o) => o.id === id);
          if (obj) initMap.set(id, { ...obj });
        }
        dragStateRef.current = {
          mode: "move",
          startScreenX: sx,
          startScreenY: sy,
          startWorldX: world.x,
          startWorldY: world.y,
          startPanX: pan.x,
          startPanY: pan.y,
          initialObjects: initMap,
        };
      }
    } else {
      setSelectedIds([]);
      dragStateRef.current = {
        mode: "marquee",
        startScreenX: sx,
        startScreenY: sy,
        startWorldX: world.x,
        startWorldY: world.y,
        startPanX: pan.x,
        startPanY: pan.y,
      };
      setMarquee({ x1: world.x, y1: world.y, x2: world.x, y2: world.y });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorld(sx, sy);
    const now = performance.now();
    if (now - lastCursorSentRef.current >= 32) {
      lastCursorSentRef.current = now;
      onCursorMove(world.x, world.y);
    }

    const ds = dragStateRef.current;
    if (ds.mode === "pan") {
      setPan({
        x: ds.startPanX + (sx - ds.startScreenX),
        y: ds.startPanY + (sy - ds.startScreenY),
      });
    } else if (ds.mode === "move" && ds.initialObjects) {
      const dx = world.x - ds.startWorldX;
      const dy = world.y - ds.startWorldY;
      const patches: Array<{ id: string; patch: Partial<BoardObject> }> = [];
      const movedIds = new Set(ds.initialObjects.keys());
      ds.initialObjects.forEach((orig, id) => {
        if (orig.type === "connector" && orig.x2 !== undefined && orig.y2 !== undefined) {
          patches.push({
            id,
            patch: {
              x: orig.x + dx,
              y: orig.y + dy,
              x2: orig.x2 + dx,
              y2: orig.y2 + dy,
              ...(orig.cx !== undefined ? { cx: orig.cx + dx } : {}),
              ...(orig.cy !== undefined ? { cy: orig.cy + dy } : {}),
            },
          });
        } else {
          patches.push({ id, patch: { x: orig.x + dx, y: orig.y + dy } });
        }
      });
      // Keep bound connectors' curve/elbow midpoint smooth when a connected shape moves
      for (const conn of objects) {
        if (conn.type !== "connector" || movedIds.has(conn.id)) continue;
        const fromMoved = conn.fromId ? movedIds.has(conn.fromId) : false;
        const toMoved = conn.toId ? movedIds.has(conn.toId) : false;
        if ((fromMoved || toMoved) && (conn.cx !== undefined || conn.cy !== undefined)) {
          patches.push({ id: conn.id, patch: { cx: undefined, cy: undefined } });
        }
      }
      flushPatches(patches);
    } else if (ds.mode === "resize" && ds.initialObjects && ds.resizeHandle) {
      const dx = world.x - ds.startWorldX;
      const dy = world.y - ds.startWorldY;
      const [id, orig] = Array.from(ds.initialObjects.entries())[0];
      let left = orig.x;
      let right = orig.x + orig.w;
      let top = orig.y;
      let bottom = orig.y + orig.h;
      const hDir = ds.resizeHandle;

      if (hDir.includes("w")) left = orig.x + dx;
      if (hDir.includes("e")) right = orig.x + orig.w + dx;
      if (hDir.includes("n")) top = orig.y + dy;
      if (hDir.includes("s")) bottom = orig.y + orig.h + dy;

      const x = Math.min(left, right);
      const y = Math.min(top, bottom);
      const w = Math.max(12, Math.abs(right - left));
      const h = Math.max(12, Math.abs(bottom - top));
      flushPatches([{ id, patch: { x, y, w, h } }]);
    } else if (ds.mode === "connector-endpoint" && ds.initialObjects && ds.connectorEndpoint) {
      const [id, orig] = Array.from(ds.initialObjects.entries())[0];
      if (ds.connectorEndpoint === "start") {
        flushPatches([{ id, patch: { x: world.x, y: world.y, fromId: "" } }]);
      } else if (ds.connectorEndpoint === "end") {
        flushPatches([{ id, patch: { x2: world.x, y2: world.y, toId: "" } }]);
      } else {
        // Middle handle: slide elbow bend or bend straight/curved line
        const nextType = orig.connectorType === "elbow" ? "elbow" : "curved";
        flushPatches([{ id, patch: { cx: world.x, cy: world.y, connectorType: nextType } }]);
      }
    } else if (ds.mode === "marquee") {
      setMarquee({ x1: ds.startWorldX, y1: ds.startWorldY, x2: world.x, y2: world.y });
    } else if (ds.mode === "connector") {
      ds.connectorCurrent = { x: world.x, y: world.y };
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    if (rafPatchRef.current !== null) {
      cancelAnimationFrame(rafPatchRef.current);
      rafPatchRef.current = null;
    }
    if (pendingPatchesRef.current) {
      onUpdateObjects(pendingPatchesRef.current);
      pendingPatchesRef.current = null;
    }
    const ds = dragStateRef.current;
    const rect = e.currentTarget.getBoundingClientRect();
    const world = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);

    if (ds.mode === "marquee" && marquee) {
      const minX = Math.min(marquee.x1, marquee.x2);
      const minY = Math.min(marquee.y1, marquee.y2);
      const maxX = Math.max(marquee.x1, marquee.x2);
      const maxY = Math.max(marquee.y1, marquee.y2);
      const inside = objects
        .filter((o) => {
          const b = getObjectBounds(o);
          return b.x >= minX && b.y >= minY && b.x + b.w <= maxX && b.y + b.h <= maxY;
        })
        .map((o) => o.id);
      setSelectedIds(inside);
      setMarquee(null);
    } else if (ds.mode === "connector") {
      const dist = Math.hypot(world.x - ds.startWorldX, world.y - ds.startWorldY);
      if (dist >= 12) {
        const endObj = [...objects].reverse().find((o) => o.type !== "connector" && hitTestObject(o, world.x, world.y));
        onCreateObject({
          type: "connector",
          x: ds.startWorldX,
          y: ds.startWorldY,
          x2: world.x,
          y2: world.y,
          fromId: ds.connectorStartObjId,
          toId: endObj?.id,
        });
      }
      setTool("select");
    } else if (ds.mode === "connector-endpoint" && ds.initialObjects && ds.connectorEndpoint) {
      const [id] = Array.from(ds.initialObjects.keys());
      const hitShape = [...objects]
        .reverse()
        .find((o) => o.type !== "connector" && o.type !== "frame" && hitTestObject(o, world.x, world.y));
      if (hitShape) {
        if (ds.connectorEndpoint === "start") {
          onUpdateObjects([{ id, patch: { fromId: hitShape.id } }]);
        } else if (ds.connectorEndpoint === "end") {
          onUpdateObjects([{ id, patch: { toId: hitShape.id } }]);
        }
      }
    }

    dragStateRef.current.mode = "none";
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!canEdit) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const world = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    const hit = [...objects].reverse().find((o) => hitTestObject(o, world.x, world.y));
    if (hit) {
      setEditingId(hit.id);
      setEditingText(hit.text || "");
    }
  };

  const commitInlineEdit = () => {
    if (editingId) {
      onUpdateObjects([{ id: editingId, patch: { text: editingText } }]);
      setEditingId(null);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (followingClientId) onStopFollowing?.();
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    const factor = e.deltaY < 0 ? 1.08 : 0.92;
    const nextZoom = Math.min(3, Math.max(0.15, zoom * factor));
    const wx = (sx - pan.x) / zoom;
    const wy = (sy - pan.y) / zoom;

    setZoom(nextZoom);
    setPan({
      x: sx - wx * nextZoom,
      y: sy - wy * nextZoom,
    });
  };

  const editingObj = editingId ? objects.find((o) => o.id === editingId) : null;

  return (
    <div ref={containerRef} className="relative w-full h-full overflow-hidden select-none">
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
        style={
          tool === "comment"
            ? {
                cursor: `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='26' height='26' viewBox='0 0 26 26'><circle cx='13' cy='13' r='11' fill='%23EA580C' stroke='white' stroke-width='2'/><path d='M9 11h8M9 14.5h5' stroke='white' stroke-width='1.8' stroke-linecap='round'/></svg>") 13 13, crosshair`,
              }
            : undefined
        }
        className={`w-full h-full block ${
          tool === "pan" || spaceDown
            ? "cursor-grab active:cursor-grabbing"
            : tool === "select"
              ? "cursor-default"
              : "cursor-crosshair"
        }`}
      />

      {editingObj && (() => {
        const isCentered = editingObj.type === "rect" || editingObj.type === "ellipse";
        const boxW = Math.max(120, editingObj.w * zoom);
        const boxH = Math.max(48, editingObj.h * zoom);
        const fs = (editingObj.fontSize ?? 14) * zoom;
        return (
          <div
            style={{
              position: "absolute",
              left: editingObj.x * zoom + pan.x,
              top: editingObj.y * zoom + pan.y,
              width: boxW,
              height: boxH,
            }}
            className={`z-20 flex ${isCentered ? "items-center justify-center px-4" : "items-start justify-start"}`}
          >
            <textarea
              autoFocus
              value={editingText}
              onChange={(e) => setEditingText(e.target.value)}
              onBlur={commitInlineEdit}
              onKeyDown={(e) => {
                if (e.key === "Escape" || (e.key === "Enter" && !e.shiftKey)) {
                  e.preventDefault();
                  commitInlineEdit();
                }
              }}
              rows={isCentered ? 2 : 4}
              style={{
                fontSize: `${fs}px`,
                lineHeight: 1.25,
              }}
              className={`w-full resize-none focus:outline-none text-slate-900 ${
                isCentered
                  ? "bg-transparent text-center"
                  : "h-full p-2 rounded border-2 border-indigo-500 bg-white/95 shadow-lg text-left"
              }`}
            />
          </div>
        );
      })()}
    </div>
  );
}
