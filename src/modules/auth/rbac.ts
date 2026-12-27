import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "./errors.js";
import { extractBearerToken, verifyToken, type AuthUser, type UserRole } from "./jwt.js";

export type Permission =
  | "order:create"
  | "order:read:own"
  | "order:read:any"
  | "order:status:accept"
  | "order:status:ready"
  | "order:status:pickup"
  | "order:status:deliver"
  | "order:cancel:own"
  | "order:cancel:any"
  | "order:track:own"
  | "order:track:any"
  | "rider:location:write:own"
  | "rider:location:write:any"
  | "rider:offers:read:own"
  | "rider:offers:read:any"
  | "rider:offers:accept:own"
  | "rider:offers:accept:any"
  | "support:ask:own"
  | "support:ask:any"
  | "admin:overview:read"
  | "admin:rbac:read";

export const ALL_ROLES: readonly UserRole[] = ["customer", "restaurant", "rider", "admin"];

export const ROLE_PERMISSIONS: Record<UserRole, readonly Permission[]> = {
  customer: [
    "order:create",
    "order:read:own",
    "order:cancel:own",
    "order:track:own",
    "support:ask:own",
  ],
  restaurant: [
    "order:read:own",
    "order:status:accept",
    "order:status:ready",
    "order:cancel:own",
    "order:track:own",
    "support:ask:own",
  ],
  rider: [
    "order:read:own",
    "order:status:pickup",
    "order:status:deliver",
    "order:track:own",
    "rider:location:write:own",
    "rider:offers:read:own",
    "rider:offers:accept:own",
  ],
  admin: [
    "order:create",
    "order:read:any",
    "order:status:accept",
    "order:status:ready",
    "order:status:pickup",
    "order:status:deliver",
    "order:cancel:any",
    "order:track:any",
    "rider:location:write:any",
    "rider:offers:read:any",
    "rider:offers:accept:any",
    "support:ask:any",
    "admin:overview:read",
    "admin:rbac:read",
  ],
};

export function getPermissionsForRole(role: UserRole): readonly Permission[] {
  return ROLE_PERMISSIONS[role] ?? [];
}

export function hasPermission(role: UserRole, permission: Permission): boolean {
  return getPermissionsForRole(role).includes(permission);
}

export function hasAnyPermission(role: UserRole, permissions: readonly Permission[]): boolean {
  return permissions.some((p) => hasPermission(role, p));
}

export function createPermissionGuard(
  secret: string,
  requiredAny: readonly Permission[],
) {
  return async function permissionGuard(
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    const token = extractBearerToken(request);
    if (!token) {
      throw new AppError(401, "UNAUTHORIZED", "Missing Bearer token");
    }
    const user = verifyToken(token, secret);
    if (!hasAnyPermission(user.role, requiredAny)) {
      throw new AppError(
        403,
        "FORBIDDEN",
        `Role '${user.role}' lacks required permission`,
        { required_permissions: requiredAny, role: user.role },
      );
    }
    request.authUser = user;
  };
}

export interface OrderOwnershipFields {
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
}

/**
 * Centralized object-level RBAC check for order read, live tracking, and AI support.
 */
export function assertOrderAccess(
  user: AuthUser,
  order: OrderOwnershipFields,
  action: "read" | "track" | "support",
): void {
  const anyPerm: Permission =
    action === "read"
      ? "order:read:any"
      : action === "track"
        ? "order:track:any"
        : "support:ask:any";
  const ownPerm: Permission =
    action === "read"
      ? "order:read:own"
      : action === "track"
        ? "order:track:own"
        : "support:ask:own";

  if (hasPermission(user.role, anyPerm)) {
    return;
  }

  if (!hasPermission(user.role, ownPerm)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      `Role '${user.role}' is not permitted to ${action} orders`,
      { action, role: user.role },
    );
  }

  const isOwner =
    (user.role === "customer" && order.customer_id === user.id) ||
    (user.role === "restaurant" && order.restaurant_id === user.id) ||
    (user.role === "rider" && order.rider_id === user.id);

  if (!isOwner) {
    throw new AppError(
      403,
      "FORBIDDEN",
      `You do not have permission to ${action} this order`,
      { action, role: user.role },
    );
  }
}

/**
 * Centralized object-level RBAC check for rider-scoped resources.
 */
export function assertRiderAccess(
  user: AuthUser,
  riderId: string,
  action: "location" | "offers:read" | "offers:accept",
): void {
  const anyPerm: Permission =
    action === "location"
      ? "rider:location:write:any"
      : action === "offers:read"
        ? "rider:offers:read:any"
        : "rider:offers:accept:any";
  const ownPerm: Permission =
    action === "location"
      ? "rider:location:write:own"
      : action === "offers:read"
        ? "rider:offers:read:own"
        : "rider:offers:accept:own";

  if (hasPermission(user.role, anyPerm)) {
    return;
  }
  if (!hasPermission(user.role, ownPerm) || user.id !== riderId) {
    throw new AppError(
      403,
      "FORBIDDEN",
      `You do not have permission to access rider '${riderId}' (${action})`,
      { action, role: user.role },
    );
  }
}
