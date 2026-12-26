import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { config } from "./config.js";
import type { FastifyRequest, FastifyReply } from "fastify";
import { hasRole, type Role } from "@mirro/shared";

export interface AuthTokenPayload {
  userId: string;
  email: string;
  name: string;
}

export function signToken(payload: AuthTokenPayload): string {
  return jwt.sign(payload, config.jwtSecret, { expiresIn: "7d" });
}

export function verifyToken(token: string): AuthTokenPayload | null {
  try {
    return jwt.verify(token, config.jwtSecret) as AuthTokenPayload;
  } catch {
    return null;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function comparePassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function extractBearerToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return null;
  return auth.slice(7).trim();
}

export async function requireAuth(
  req: FastifyRequest,
  reply: FastifyReply
): Promise<AuthTokenPayload | null> {
  const token = extractBearerToken(req);
  if (!token) {
    reply.code(401).send({ error: "Missing or invalid Authorization header" });
    return null;
  }
  const payload = verifyToken(token);
  if (!payload) {
    reply.code(401).send({ error: "Invalid or expired token" });
    return null;
  }
  return payload;
}

export function assertRole(
  role: Role | null | undefined,
  required: Role,
  reply: FastifyReply
): boolean {
  if (!hasRole(role, required)) {
    reply.code(403).send({
      error: `Forbidden: requires ${required} role (current: ${role ?? "none"})`,
    });
    return false;
  }
  return true;
}
