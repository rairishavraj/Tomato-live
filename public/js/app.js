import {
  acceptRiderOffer,
  askSupport,
  createOrder,
  getHealth,
  getOrder,
  getRiderOffers,
  seedEvalActors,
  sendSignedPaymentWebhook,
  updateOrderStatus,
  updateRiderLocation,
} from "./api.js";
import { DispatchMap } from "./map.js";

const STATUS_FLOW = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"];
const BASE_LAT = 12.9716;
const BASE_LNG = 77.5946;

const state = {
  riders: [],
  restaurants: [],
  customers: [],
  riderCoords: new Map(),
  restaurantCoords: new Map(),
  activeOrder: null,
  lastIdemKey: "",
  lastOrderPayload: null,
  offers: [],
  sse: null,
  autoMoveTimer: null,
  offerPollTimer: null,
};

const map = new DispatchMap("map");

const $ = (id) => document.getElementById(id);

function randomIdemKey() {
  return `ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function toast(message, kind = "ok") {
  const container = $("toastContainer");
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function formatEta(seconds) {
  if (seconds == null) return "—";
  const s = Number(seconds);
  if (s <= 0) return "Arrived";
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return mins > 0 ? `${mins}m ${String(rem).padStart(2, "0")}s` : `${rem}s`;
}

function getSelectedCustomer() {
  const id = $("selectCustomer").value;
  return state.customers.find((c) => c.id === id) || state.customers[0];
}

function getSelectedRestaurant() {
  const id = $("selectRestaurant").value;
  return state.restaurants.find((r) => r.id === id) || state.restaurants[0];
}

function getRiderById(id) {
  return state.riders.find((r) => r.id === id);
}

function appendSseLog(type, data) {
  const log = $("sseLog");
  const empty = log.querySelector(".empty-state");
  if (empty) empty.remove();

  const entry = document.createElement("div");
  entry.className = `log-entry ${type}`;
  const ts = new Date().toLocaleTimeString();
  entry.innerHTML = `<div class="log-head"><span>${type}</span><span class="muted">${ts}</span></div><div class="log-body">${JSON.stringify(data)}</div>`;
  log.prepend(entry);
  while (log.children.length > 60) log.lastElementChild.remove();
}

function renderActors() {
  const restSelect = $("selectRestaurant");
  const custSelect = $("selectCustomer");
  restSelect.innerHTML = state.restaurants
    .map((r, i) => `<option value="${r.id}">Restaurant ${i + 1} (${r.id.slice(-4)})</option>`)
    .join("");
  custSelect.innerHTML = state.customers
    .map((c, i) => `<option value="${c.id}">Customer ${i + 1} (${c.id.slice(-4)})</option>`)
    .join("");
  $("statRiders").textContent = `${state.riders.length} riders`;
  renderFleet();
}

function renderFleet() {
  const grid = $("fleetGrid");
  if (state.riders.length === 0) {
    grid.innerHTML =
      '<div class="empty-state small">Click <strong>Seed Demo Fleet</strong> to spawn actors near the map center.</div>';
    return;
  }

  const offersByRider = new Map();
  for (const off of state.offers) {
    offersByRider.set(off.rider_id, off);
  }

  grid.innerHTML = state.riders
    .map((r, i) => {
      const hasOffer = offersByRider.has(r.id);
      const isAssigned = state.activeOrder?.rider_id === r.id;
      const badge = isAssigned
        ? '<span class="badge badge-emerald">Assigned</span>'
        : hasOffer
          ? '<span class="badge badge-amber">Offer</span>'
          : '<span class="badge badge-muted">Online</span>';
      return `<div class="rider-card ${hasOffer ? "has-offer" : ""}">
        <div class="rider-card-top"><span>Rider ${i + 1}</span>${badge}</div>
        <div class="mono muted" style="font-size:10px">${r.id}</div>
        <div class="muted" style="font-size:11px">Cap: ${r.capacity}</div>
      </div>`;
    })
    .join("");
}

function renderOrder() {
  const order = state.activeOrder;
  const badge = $("orderStatusBadge");

  if (!order) {
    badge.textContent = "NO ORDER";
    badge.className = "badge badge-muted";
    $("statActiveOrder").textContent = "—";
    $("metaOrderId").textContent = "—";
    $("metaPayment").textContent = "—";
    $("metaTotal").textContent = "—";
    $("metaSurge").textContent = "—";
    $("liveEta").textContent = "—";
    $("liveRider").textContent = "Unassigned";
    return;
  }

  badge.textContent = order.status;
  badge.className =
    order.status === "DELIVERED"
      ? "badge badge-emerald"
      : order.status === "CANCELLED"
        ? "badge badge-danger"
        : order.status === "READY"
          ? "badge badge-amber"
          : "badge badge-blue";

  $("statActiveOrder").textContent = order.id.slice(0, 12);
  $("metaOrderId").textContent = order.id;
  $("metaPayment").textContent = order.payment_status;
  $("metaTotal").textContent = `₹${Number(order.total).toFixed(2)}`;
  $("metaSurge").textContent = `${Number(order.surge_multiplier ?? 1).toFixed(2)}x`;
  $("liveEta").textContent = formatEta(order.eta_seconds);
  $("liveRider").textContent = order.rider_id || "Unassigned";

  // Stepper
  const currentIdx = STATUS_FLOW.indexOf(order.status);
  document.querySelectorAll("#statusStepper .step").forEach((el) => {
    const idx = STATUS_FLOW.indexOf(el.dataset.step);
    el.classList.remove("done", "current");
    if (order.status === "CANCELLED") return;
    if (idx < currentIdx) el.classList.add("done");
    else if (idx === currentIdx) el.classList.add("current");
  });

  // Buttons enablement
  const isTerminal = order.status === "DELIVERED" || order.status === "CANCELLED";
  $("btnPayWebhook").disabled = order.payment_status === "SUCCEEDED" || isTerminal;
  $("btnMarkAccepted").disabled = order.status !== "PLACED";
  $("btnMarkReady").disabled = order.status !== "ACCEPTED";
  $("btnMarkPickedUp").disabled = order.status !== "READY" || !order.rider_id;
  $("btnMarkDelivered").disabled = order.status !== "PICKED_UP";
  $("btnCancelOrder").disabled = !["PLACED", "ACCEPTED", "READY"].includes(order.status);
  $("btnReplayOrder").disabled = !state.lastOrderPayload;
  $("btnConnectSse").disabled = false;
  $("btnAskSupport").disabled = false;
  $("btnPingRiderStep").disabled = !order.rider_id || isTerminal;
  $("btnStartAutoMove").disabled = !order.rider_id || isTerminal;

  if (order.pickup && order.dropoff) {
    map.setRestaurant(order.restaurant_id, `Restaurant`, order.pickup.lat, order.pickup.lng);
    map.setDropoff(order.dropoff.lat, order.dropoff.lng);
    const pts = [
      [order.pickup.lat, order.pickup.lng],
      [order.dropoff.lat, order.dropoff.lng],
    ];
    map.drawRoute(pts);
  }
}

function renderOffers() {
  const list = $("offersList");
  const summary = $("offerSummary");

  if (state.offers.length === 0) {
    summary.textContent =
      state.activeOrder?.rider_id
        ? `Assigned to ${state.activeOrder.rider_id}`
        : state.activeOrder?.status === "READY"
          ? "Dispatch worker searching..."
          : "Waiting for READY order";
    list.innerHTML =
      '<div class="empty-state small">No pending offers right now. Mark an order <strong>READY</strong> to trigger async dispatch.</div>';
    renderFleet();
    return;
  }

  summary.textContent = `${state.offers.length} pending offer(s)`;
  list.innerHTML = state.offers
    .map(
      (off) => `<div class="offer-item">
        <div>
          <div class="mono small"><strong>${off.rider_id}</strong> → ${off.order_id}</div>
          <div class="muted small">Offer: ${off.offer_id} · Dist: ${off.distance_km != null ? `${Number(off.distance_km).toFixed(2)} km` : "—"} ${off.is_batched ? "· BATCHED" : ""}</div>
        </div>
        <button class="btn btn-primary btn-xs" data-accept-rider="${off.rider_id}" data-accept-offer="${off.offer_id}" type="button">
          Accept
        </button>
      </div>`,
    )
    .join("");

  list.querySelectorAll("[data-accept-offer]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const riderId = btn.getAttribute("data-accept-rider");
      const offerId = btn.getAttribute("data-accept-offer");
      await handleAcceptOffer(riderId, offerId);
    });
  });

  renderFleet();
}

async function checkHealth() {
  try {
    const h = await getHealth();
    const ok = h.status === "ok";
    $("healthDot").className = `dot ${ok ? "dot-ok" : "dot-warn"}`;
    $("healthText").textContent = `${h.db.mode} · ${h.location_store.mode} · eval:${h.eval_hooks_enabled ? "on" : "off"}`;
  } catch (err) {
    $("healthDot").className = "dot dot-err";
    $("healthText").textContent = "Backend unreachable";
    console.error(err);
  }
}

async function handleSeedFleet() {
  try {
    const data = await seedEvalActors({
      riders: 6,
      restaurants: 3,
      customers: 3,
      near: { lat: BASE_LAT, lng: BASE_LNG },
      rider_capacity: 2,
    });
    state.riders = data.riders;
    state.restaurants = data.restaurants;
    state.customers = data.customers;
    state.offers = [];
    map.clearAll();

    const points = [];
    data.restaurants.forEach((r, i) => {
      const lat = BASE_LAT + (Math.random() - 0.5) * 0.006;
      const lng = BASE_LNG + (Math.random() - 0.5) * 0.006;
      state.restaurantCoords.set(r.id, { lat, lng });
      map.setRestaurant(r.id, `Restaurant ${i + 1}`, lat, lng);
      points.push([lat, lng]);
    });
    data.riders.forEach((r) => {
      const lat = BASE_LAT + (Math.random() - 0.5) * 0.009;
      const lng = BASE_LNG + (Math.random() - 0.5) * 0.009;
      state.riderCoords.set(r.id, { lat, lng });
      map.setRider(r.id, r.id, lat, lng);
      points.push([lat, lng]);
    });

    map.fitToPoints(points);
    renderActors();
    toast(`Seeded ${data.riders.length} riders, ${data.restaurants.length} restaurants, ${data.customers.length} customers`);
  } catch (err) {
    toast(err.message, "error");
  }
}

function connectSse(orderId, token) {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  const url = `/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`;
  const es = new EventSource(url);
  state.sse = es;

  $("sseBadge").textContent = "Connecting...";
  $("sseBadge").className = "badge badge-amber";

  es.onopen = () => {
    $("sseBadge").textContent = "Live";
    $("sseBadge").className = "badge badge-emerald";
  };

  es.onerror = () => {
    $("sseBadge").textContent = "Reconnecting";
    $("sseBadge").className = "badge badge-amber";
  };

  const handleEvent = (type) => (ev) => {
    let payload;
    try {
      payload = JSON.parse(ev.data);
    } catch {
      return;
    }
    appendSseLog(type, payload.data ?? payload);
    const d = payload.data || {};
    if (d.status && state.activeOrder) state.activeOrder.status = d.status;
    if (d.payment_status && state.activeOrder) state.activeOrder.payment_status = d.payment_status;
    if (d.rider_id && state.activeOrder) state.activeOrder.rider_id = d.rider_id;
    if (d.eta_seconds !== undefined && state.activeOrder) state.activeOrder.eta_seconds = d.eta_seconds;

    if (d.lat != null && d.lng != null && d.rider_id) {
      state.riderCoords.set(d.rider_id, { lat: d.lat, lng: d.lng });
      map.setRider(d.rider_id, d.rider_id, d.lat, d.lng);
      if (state.activeOrder?.dropoff) {
        map.drawRoute([
          [d.lat, d.lng],
          [state.activeOrder.dropoff.lat, state.activeOrder.dropoff.lng],
        ]);
      }
    }

    if (type === "offer_created") {
      void refreshOffers();
    }

    renderOrder();
  };

  ["snapshot", "status_changed", "rider_assigned", "rider_location", "eta_updated", "offer_created"].forEach(
    (evt) => es.addEventListener(evt, handleEvent(evt)),
  );
}

async function refreshOffers() {
  if (state.riders.length === 0) return;
  try {
    const results = await Promise.all(
      state.riders.map(async (r) => {
        const res = await getRiderOffers(r.token, r.id);
        return (res.offers || []).map((o) => ({ ...o, rider_id: r.id }));
      }),
    );
    state.offers = results.flat();
    renderOffers();
  } catch (err) {
    console.warn("Offer refresh failed:", err);
  }
}

async function handleAcceptOffer(riderId, offerId) {
  const rider = getRiderById(riderId);
  if (!rider) return;
  try {
    await acceptRiderOffer(rider.token, riderId, offerId);
    toast(`Rider ${riderId} accepted offer ${offerId}`);
    if (state.activeOrder) {
      state.activeOrder = await getOrder(getSelectedCustomer().token, state.activeOrder.id);
    }
    await refreshOffers();
    renderOrder();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function handlePlaceOrder(ev) {
  ev?.preventDefault();
  const rest = getSelectedRestaurant();
  const cust = getSelectedCustomer();
  if (!rest || !cust) {
    toast("Seed the demo fleet first!", "warn");
    return;
  }

  const idemKey = $("inputIdemKey").value.trim() || randomIdemKey();
  $("inputIdemKey").value = idemKey;
  const payload = {
    restaurant_id: rest.id,
    items: [
      {
        name: $("inputItemName").value.trim() || "Masala Dosa",
        qty: Number($("inputItemQty").value) || 1,
        price: Number($("inputItemPrice").value) || 200,
      },
    ],
    dropoff: {
      lat: Number((BASE_LAT + (Math.random() - 0.5) * 0.012).toFixed(6)),
      lng: Number((BASE_LNG + (Math.random() - 0.5) * 0.012).toFixed(6)),
    },
  };

  try {
    const res = await createOrder(cust.token, idemKey, payload);
    state.activeOrder = res.data;
    state.lastIdemKey = idemKey;
    state.lastOrderPayload = { token: cust.token, payload };
    state.offers = [];
    renderOrder();
    renderOffers();
    connectSse(res.data.id, cust.token);
    toast(`Order ${res.data.id} placed (total ₹${res.data.total})`);
  } catch (err) {
    toast(err.message, "error");
  }
}

async function handleReplayOrder() {
  if (!state.lastOrderPayload || !state.lastIdemKey) return;
  try {
    const res = await createOrder(
      state.lastOrderPayload.token,
      state.lastIdemKey,
      state.lastOrderPayload.payload,
    );
    const replayed = res.headers.get("x-idempotent-replay") === "true";
    toast(
      replayed
        ? `Idempotent replay returned existing order ${res.data.id} (no duplicate!)`
        : `Order ${res.data.id} returned`,
    );
  } catch (err) {
    toast(err.message, "error");
  }
}

async function handlePayWebhook() {
  if (!state.activeOrder) return;
  const secret = $("inputWebhookSecret").value.trim() || "whsec_aiopen_r2_test";
  try {
    await sendSignedPaymentWebhook(secret, state.activeOrder.id, state.activeOrder.total);
    state.activeOrder = await getOrder(getSelectedCustomer().token, state.activeOrder.id);
    renderOrder();
    toast("Signed payment.succeeded webhook processed");
  } catch (err) {
    toast(err.message, "error");
  }
}

async function handleStatusTransition(targetStatus, actorRole) {
  if (!state.activeOrder) return;
  let token;
  if (actorRole === "restaurant") token = getSelectedRestaurant()?.token;
  else if (actorRole === "rider") token = getRiderById(state.activeOrder.rider_id)?.token;
  else token = getSelectedCustomer()?.token;

  if (!token) {
    toast(`Missing ${actorRole} token`, "warn");
    return;
  }

  try {
    const updated = await updateOrderStatus(token, state.activeOrder.id, targetStatus);
    state.activeOrder = { ...state.activeOrder, ...updated };
    renderOrder();
    toast(`Order transitioned to ${targetStatus}`);
    if (targetStatus === "READY") {
      setTimeout(() => void refreshOffers(), 450);
    }
    if (targetStatus === "DELIVERED" || targetStatus === "CANCELLED") {
      stopAutoMove();
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

async function moveAssignedRiderStep() {
  const order = state.activeOrder;
  if (!order?.rider_id) return;
  const rider = getRiderById(order.rider_id);
  if (!rider) return;

  const target = order.status === "PICKED_UP" ? order.dropoff : order.pickup;
  const cur = state.riderCoords.get(rider.id) || { lat: order.pickup.lat + 0.004, lng: order.pickup.lng + 0.004 };
  const nextLat = cur.lat + (target.lat - cur.lat) * 0.35;
  const nextLng = cur.lng + (target.lng - cur.lng) * 0.35;

  try {
    await updateRiderLocation(rider.token, rider.id, nextLat, nextLng);
    state.riderCoords.set(rider.id, { lat: nextLat, lng: nextLng });
    map.setRider(rider.id, rider.id, nextLat, nextLng);
    map.drawRoute([
      [nextLat, nextLng],
      [order.dropoff.lat, order.dropoff.lng],
    ]);
  } catch (err) {
    toast(err.message, "error");
  }
}

function stopAutoMove() {
  if (state.autoMoveTimer) {
    clearInterval(state.autoMoveTimer);
    state.autoMoveTimer = null;
  }
  $("btnStartAutoMove").textContent = "Start Auto-Move";
}

function toggleAutoMove() {
  if (state.autoMoveTimer) {
    stopAutoMove();
    return;
  }
  $("btnStartAutoMove").textContent = "Stop Auto-Move";
  state.autoMoveTimer = setInterval(() => void moveAssignedRiderStep(), 1500);
}

async function handleAutoPlay() {
  const btn = $("btnAutoPlay");
  btn.disabled = true;
  try {
    if (state.riders.length === 0) await handleSeedFleet();
    $("inputIdemKey").value = randomIdemKey();
    await handlePlaceOrder();
    await sleep(300);
    await handlePayWebhook();
    await sleep(300);
    await handleStatusTransition("ACCEPTED", "restaurant");
    await sleep(300);
    await handleStatusTransition("READY", "restaurant");

    // Wait for async dispatch worker offer.
    let accepted = false;
    for (let i = 0; i < 10; i++) {
      await sleep(400);
      await refreshOffers();
      const offer = state.offers.find((o) => o.order_id === state.activeOrder?.id);
      if (offer) {
        await handleAcceptOffer(offer.rider_id, offer.offer_id);
        accepted = true;
        break;
      }
    }
    if (!accepted) {
      toast("No rider offer appeared yet — check fleet online status", "warn");
      return;
    }

    await sleep(500);
    await handleStatusTransition("PICKED_UP", "rider");

    // Stream 4 smooth rider pings toward dropoff.
    for (let step = 0; step < 4; step++) {
      await sleep(900);
      await moveAssignedRiderStep();
    }

    await sleep(500);
    await handleStatusTransition("DELIVERED", "rider");
    toast("Full end-to-end delivery simulation complete!");
  } finally {
    btn.disabled = false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function handleAskSupport(ev) {
  ev?.preventDefault();
  if (!state.activeOrder) return;
  const question = $("inputSupportQuestion").value.trim();
  if (!question) return;

  try {
    const res = await askSupport(getSelectedCustomer().token, state.activeOrder.id, question);
    $("supportAnswerBox").hidden = false;
    $("supportDelayBadge").textContent = res.delay_reason;
    $("supportDelayBadge").className =
      res.delay_reason === "ON_TIME" || res.delay_reason === "DELIVERED"
        ? "badge badge-emerald"
        : "badge badge-amber";
    $("supportStatusBadge").textContent = res.status;
    $("supportProviderText").textContent = `provider: ${res.provider}`;
    $("supportAnswerText").textContent = res.answer;
    $("supportToolTrace").textContent = JSON.stringify(res.tool_calls, null, 2);
  } catch (err) {
    toast(err.message, "error");
  }
}

// Tabs
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-body").forEach((b) => b.classList.remove("active"));
    tab.classList.add("active");
    $(`tab-${tab.dataset.tab}`).classList.add("active");
  });
});

document.querySelectorAll("[data-prompt]").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("inputSupportQuestion").value = btn.dataset.prompt;
    if (state.activeOrder) void handleAskSupport();
  });
});

// Wire controls
$("btnSeedFleet").addEventListener("click", handleSeedFleet);
$("btnNewIdemKey").addEventListener("click", () => {
  $("inputIdemKey").value = randomIdemKey();
});
$("orderForm").addEventListener("submit", handlePlaceOrder);
$("btnReplayOrder").addEventListener("click", handleReplayOrder);
$("btnPayWebhook").addEventListener("click", handlePayWebhook);
$("btnMarkAccepted").addEventListener("click", () => handleStatusTransition("ACCEPTED", "restaurant"));
$("btnMarkReady").addEventListener("click", () => handleStatusTransition("READY", "restaurant"));
$("btnMarkPickedUp").addEventListener("click", () => handleStatusTransition("PICKED_UP", "rider"));
$("btnMarkDelivered").addEventListener("click", () => handleStatusTransition("DELIVERED", "rider"));
$("btnCancelOrder").addEventListener("click", () => handleStatusTransition("CANCELLED", "customer"));
$("btnRefreshOffers").addEventListener("click", refreshOffers);
$("btnConnectSse").addEventListener("click", () => {
  if (state.activeOrder && getSelectedCustomer()) {
    connectSse(state.activeOrder.id, getSelectedCustomer().token);
  }
});
$("btnClearLog").addEventListener("click", () => {
  $("sseLog").innerHTML = "";
});
$("btnPingRiderStep").addEventListener("click", moveAssignedRiderStep);
$("btnStartAutoMove").addEventListener("click", toggleAutoMove);
$("btnAutoPlay").addEventListener("click", handleAutoPlay);
$("supportForm").addEventListener("submit", handleAskSupport);

// Auth session guard: verify stored JWT against /api/auth/me or redirect to /auth.
function redirectToAuth() {
  localStorage.removeItem("tomato_auth");
  window.location.replace("/auth");
}

function getStoredSession() {
  try {
    const raw = localStorage.getItem("tomato_auth");
    const session = raw ? JSON.parse(raw) : null;
    if (session?.token) return session;
  } catch {
    // Ignore malformed storage.
  }
  return null;
}

function applyAuthPill(user) {
  $("authUserPill").hidden = false;
  $("authUserRole").textContent = user.role;
  $("authUserName").textContent = user.name || user.email || user.id;
  $("btnAuthLink").hidden = true;
  $("btnSignOut").hidden = false;
}

async function ensureAuthenticated() {
  const session = getStoredSession();
  if (!session) {
    redirectToAuth();
    return false;
  }

  if (session.user) {
    applyAuthPill(session.user);
  }

  try {
    const res = await fetch("/api/auth/me", {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    if (!res.ok) {
      redirectToAuth();
      return false;
    }
    const me = await res.json();
    localStorage.setItem(
      "tomato_auth",
      JSON.stringify({ ...session, user: { ...session.user, ...me } }),
    );
    applyAuthPill(me);
    return true;
  } catch {
    // Keep session if offline momentarily; server check runs next reload.
    return true;
  }
}

$("btnSignOut").addEventListener("click", () => {
  redirectToAuth();
});

// Init
$("inputIdemKey").value = randomIdemKey();
void ensureAuthenticated().then((ok) => {
  if (!ok) return;
  void checkHealth();
  state.offerPollTimer = setInterval(() => {
    if (state.activeOrder?.status === "READY" && !state.activeOrder?.rider_id) {
      void refreshOffers();
    }
  }, 2500);
});
