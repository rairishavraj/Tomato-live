/**
 * Tomato Live API client + Web Crypto HMAC-SHA256 webhook signer.
 */

export async function apiFetch(path, options = {}) {
  const { method = "GET", body, token, headers = {} } = options;
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined && !reqHeaders["Content-Type"]) {
    reqHeaders["Content-Type"] = "application/json";
  }

  const res = await fetch(path, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }

  if (!res.ok) {
    const errMsg = json?.error?.message || `HTTP ${res.status}`;
    const errCode = json?.error?.code || "ERROR";
    const err = new Error(`${errCode}: ${errMsg}`);
    err.status = res.status;
    err.code = errCode;
    err.payload = json;
    throw err;
  }

  return { data: json, status: res.status, headers: res.headers };
}

export async function signWebhookHmac(secret, rawBody, timestampSec = Math.floor(Date.now() / 1000)) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${timestampSec}.${rawBody}`),
  );
  const hex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestampSec},v1=${hex}`;
}

export function getHealth() {
  return apiFetch("/health").then((r) => r.data);
}

export function seedEvalActors(payload) {
  return apiFetch("/api/eval/actors", { method: "POST", body: payload }).then((r) => r.data);
}

export function createOrder(customerToken, idempotencyKey, payload) {
  return apiFetch("/api/orders", {
    method: "POST",
    token: customerToken,
    headers: { "Idempotency-Key": idempotencyKey },
    body: payload,
  });
}

export function getOrder(token, orderId) {
  return apiFetch(`/api/orders/${orderId}`, { token }).then((r) => r.data);
}

export function updateOrderStatus(token, orderId, status, reason) {
  return apiFetch(`/api/orders/${orderId}/status`, {
    method: "POST",
    token,
    body: reason ? { status, reason } : { status },
  }).then((r) => r.data);
}

export async function sendSignedPaymentWebhook(secret, orderId, amount, eventId) {
  const rawBody = JSON.stringify({
    id: eventId || `ui_evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: "payment.succeeded",
    data: { order_id: orderId, amount },
  });
  const signature = await signWebhookHmac(secret, rawBody);
  return apiFetch("/api/payments/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": signature,
    },
    body: rawBody,
  }).then((r) => r.data);
}

export function updateRiderLocation(riderToken, riderId, lat, lng) {
  return apiFetch(`/api/riders/${riderId}/location`, {
    method: "POST",
    token: riderToken,
    body: { lat, lng },
  }).then((r) => r.data);
}

export function getRiderOffers(riderToken, riderId) {
  return apiFetch(`/api/riders/${riderId}/offers`, { token: riderToken }).then((r) => r.data);
}

export function acceptRiderOffer(riderToken, riderId, offerId) {
  return apiFetch(`/api/riders/${riderId}/offers/${offerId}/accept`, {
    method: "POST",
    token: riderToken,
  }).then((r) => r.data);
}

export function askSupport(token, orderId, question) {
  return apiFetch("/api/support/ask", {
    method: "POST",
    token,
    body: { order_id: orderId, question },
  }).then((r) => r.data);
}
