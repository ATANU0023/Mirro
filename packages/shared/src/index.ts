import { z } from "zod";

export const RoleSchema = z.enum(["owner", "editor", "commenter", "viewer"]);
export type Role = z.infer<typeof RoleSchema>;

export const ROLE_RANK: Record<Role, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
  owner: 4,
};

export function hasRole(userRole: Role | undefined | null, required: Role): boolean {
  if (!userRole) return false;
  return ROLE_RANK[userRole] >= ROLE_RANK[required];
}

export const BoardObjectTypeSchema = z.enum([
  "sticky",
  "rect",
  "ellipse",
  "text",
  "connector",
  "frame",
]);
export type BoardObjectType = z.infer<typeof BoardObjectTypeSchema>;

export const BoardObjectSchema = z.object({
  id: z.string(),
  type: BoardObjectTypeSchema,
  x: z.number(),
  y: z.number(),
  w: z.number().default(180),
  h: z.number().default(120),
  text: z.string().default(""),
  color: z.string().optional(),
  strokeColor: z.string().optional(),
  fontSize: z.number().optional(),
  // Connector endpoints
  x2: z.number().optional(),
  y2: z.number().optional(),
  fromId: z.string().optional(),
  toId: z.string().optional(),
  // Grouping / z-index
  frameId: z.string().optional(),
  zIndex: z.number().optional(),
  // Connector & stroke styling
  lineStyle: z.enum(["solid", "dashed", "dotted"]).optional(),
  connectorType: z.enum(["straight", "curved", "elbow"]).optional(),
  arrowHead: z.enum(["none", "start", "end", "both"]).optional(),
  cx: z.number().optional(),
  cy: z.number().optional(),
  shapeKind: z.enum(["rect", "diamond", "triangle", "hexagon", "star", "cloud"]).optional(),
  createdBy: z.string().optional(),
  updatedAt: z.number().optional(),
});

export type BoardObject = z.infer<typeof BoardObjectSchema>;

export const CreateObjectInputSchema = z.object({
  id: z.string().optional(),
  type: BoardObjectTypeSchema,
  x: z.number(),
  y: z.number(),
  w: z.number().optional(),
  h: z.number().optional(),
  text: z.string().optional(),
  color: z.string().optional(),
  strokeColor: z.string().optional(),
  fontSize: z.number().optional(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  fromId: z.string().optional(),
  toId: z.string().optional(),
  frameId: z.string().optional(),
  zIndex: z.number().optional(),
  lineStyle: z.enum(["solid", "dashed", "dotted"]).optional(),
  connectorType: z.enum(["straight", "curved", "elbow"]).optional(),
  arrowHead: z.enum(["none", "start", "end", "both"]).optional(),
  cx: z.number().optional(),
  cy: z.number().optional(),
  shapeKind: z.enum(["rect", "diamond", "triangle", "hexagon", "star", "cloud"]).optional(),
});

export type CreateObjectInput = z.infer<typeof CreateObjectInputSchema>;

export const PatchObjectInputSchema = CreateObjectInputSchema.partial();
export type PatchObjectInput = z.infer<typeof PatchObjectInputSchema>;

export interface BoardComment {
  id: string;
  boardId: string;
  objectId?: string | null;
  x?: number;
  y?: number;
  authorId: string;
  authorName: string;
  body: string;
  mentions: string[];
  resolved: boolean;
  parentId?: string | null;
  createdAt: number;
}

export interface NotificationItem {
  id: string;
  userId: string;
  boardId: string;
  commentId?: string;
  message: string;
  read: boolean;
  createdAt: number;
}

export interface AIJobStatus {
  id: string;
  boardId: string;
  type: "cluster" | "diagram" | "summary" | "critique";
  status: "queued" | "analyzing" | "generating" | "applying" | "done" | "error";
  progress: number;
  message: string;
  result?: {
    summary?: string;
    actionItems?: string[];
    createdIds?: string[];
    aiActionId?: string;
  };
  error?: string;
  createdAt: number;
}

export interface AIActionRecord {
  id: string;
  type: "cluster" | "diagram" | "summary" | "critique";
  label: string;
  createdIds: string[];
  previousObjects: Record<string, BoardObject | null>;
  createdAt: number;
  undone?: boolean;
}
