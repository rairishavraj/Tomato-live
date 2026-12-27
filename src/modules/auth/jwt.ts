import jwt from "jsonwebtoken";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "./errors.js";

export type UserRole = "customer" | "restaurant" | "rider" | "admin";

export interface AuthUser {
  id: string;
  role: UserRole;
  name?: string;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

interface JwtPayload {
  sub: string;
  role: UserRole;
  name?: string;
}

export function signToken(
  user: AuthUser,
  secret: string,
  expiresIn: string = "7d",
): string {
  return jwt.sign(
    { sub: user.id, role: user.role, ...(user.name ? { name: user.name } : {}) },
    secret,
    { expiresIn } as jwt.SignOptions,
  );
}

export function verifyToken(token: string, secret: string): AuthUser {
  try {
    const decoded = jwt.verify(token, secret) as JwtPayload;
    if (!decoded || typeof decoded.sub !== "string" || typeof decoded.role !== "string") {
      throw new AppError(401, "UNAUTHORIZED", "Invalid token payload");
    }
    return { id: decoded.sub, role: decoded.role, name: decoded.name };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, "UNAUTHORIZED", "Invalid or expired token");
  }
}

export function extractBearerToken(request: FastifyRequest): string | null {
  const auth = request.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  // Allow ?token= for SSE EventSource clients that cannot set Authorization headers.
  const query = request.query as Record<string, unknown> | undefined;
  if (query && typeof query.token === "string" && query.token.trim()) {
    return query.token.trim();
  }
  return null;
}

export function createAuthGuard(secret: string, allowedRoles?: UserRole[]) {
  return async function authGuard(
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    const token = extractBearerToken(request);
    if (!token) {
      throw new AppError(401, "UNAUTHORIZED", "Missing Bearer token");
    }
    const user = verifyToken(token, secret);
    if (allowedRoles && allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
      throw new AppError(
        403,
        "FORBIDDEN",
        `Role '${user.role}' is not permitted for this endpoint`,
        { required_roles: allowedRoles },
      );
    }
    request.authUser = user;
  };
}
