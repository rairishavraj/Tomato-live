import { AppError } from "../auth/errors.js";
import type { UserRole } from "../auth/jwt.js";

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "READY"
  | "PICKED_UP"
  | "DELIVERED"
  | "CANCELLED";

export type PaymentStatus = "PENDING" | "SUCCEEDED" | "FAILED";

const LEGAL_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

const ROLE_PERMISSIONS: Record<OrderStatus, readonly UserRole[]> = {
  PLACED: ["customer", "admin"],
  ACCEPTED: ["restaurant", "admin"],
  READY: ["restaurant", "admin"],
  PICKED_UP: ["rider", "admin"],
  DELIVERED: ["rider", "admin"],
  CANCELLED: ["customer", "restaurant", "admin"],
};

export interface TransitionContext {
  from: OrderStatus;
  to: OrderStatus;
  paymentStatus: PaymentStatus;
  riderId: string | null;
  actorRole: UserRole;
  actorId: string;
  orderCustomerId: string;
  orderRestaurantId: string;
}

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

export function assertLegalTransition(ctx: TransitionContext): void {
  const { from, to, paymentStatus, riderId, actorRole, actorId } = ctx;

  if (!isLegalTransition(from, to)) {
    throw new AppError(
      409,
      "INVALID_TRANSITION",
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed: LEGAL_TRANSITIONS[from] },
    );
  }

  const allowedRoles = ROLE_PERMISSIONS[to];
  if (!allowedRoles.includes(actorRole)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      `Role '${actorRole}' cannot transition order to ${to}`,
      { to, required_roles: allowedRoles },
    );
  }

  // Ownership checks for non-admin actors.
  if (actorRole === "customer" && actorId !== ctx.orderCustomerId) {
    throw new AppError(403, "FORBIDDEN", "Customers can only modify their own orders");
  }
  if (actorRole === "restaurant" && actorId !== ctx.orderRestaurantId) {
    throw new AppError(403, "FORBIDDEN", "Restaurants can only modify their own orders");
  }
  if (actorRole === "rider" && riderId && actorId !== riderId) {
    throw new AppError(403, "FORBIDDEN", "Only the assigned rider can update pickup/delivery");
  }

  // M6: An order may only be ACCEPTED after payment has succeeded.
  if (to === "ACCEPTED" && paymentStatus !== "SUCCEEDED") {
    throw new AppError(
      409,
      "PAYMENT_REQUIRED",
      "Order cannot be accepted before payment succeeds",
      { payment_status: paymentStatus },
    );
  }

  // A rider must be assigned before PICKED_UP.
  if (to === "PICKED_UP" && !riderId) {
    throw new AppError(
      409,
      "RIDER_NOT_ASSIGNED",
      "Cannot mark order as PICKED_UP before a rider is assigned",
    );
  }
}
