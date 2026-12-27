/**
 * Live dispatch map controller powered by Leaflet (graceful no-op if CDN unavailable).
 */

const DEFAULT_CENTER = [12.9716, 77.5946];

export class DispatchMap {
  constructor(elementId) {
    this.el = document.getElementById(elementId);
    this.map = null;
    this.restaurantMarkers = new Map();
    this.riderMarkers = new Map();
    this.dropoffMarker = null;
    this.routeLine = null;
    this.init();
  }

  init() {
    if (!this.el || typeof window.L === "undefined") {
      if (this.el) {
        this.el.innerHTML =
          '<div class="empty-state" style="margin:40px">Map tiles unavailable offline — all API controls still work live.</div>';
      }
      return;
    }

    this.map = window.L.map(this.el, {
      zoomControl: true,
      attributionControl: false,
    }).setView(DEFAULT_CENTER, 14);

    window.L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      maxZoom: 19,
      subdomains: "abcd",
    }).addTo(this.map);
  }

  clearAll() {
    if (!this.map) return;
    this.restaurantMarkers.forEach((m) => m.remove());
    this.riderMarkers.forEach((m) => m.remove());
    this.restaurantMarkers.clear();
    this.riderMarkers.clear();
    if (this.dropoffMarker) {
      this.dropoffMarker.remove();
      this.dropoffMarker = null;
    }
    if (this.routeLine) {
      this.routeLine.remove();
      this.routeLine = null;
    }
  }

  setRestaurant(id, label, lat, lng) {
    if (!this.map) return;
    const icon = window.L.divIcon({
      className: "",
      html: `<div class="pin-rest" title="${label}">R</div>`,
      iconSize: [26, 26],
      iconAnchor: [13, 13],
    });
    const existing = this.restaurantMarkers.get(id);
    if (existing) {
      existing.setLatLng([lat, lng]);
    } else {
      const m = window.L.marker([lat, lng], { icon }).addTo(this.map).bindTooltip(label);
      this.restaurantMarkers.set(id, m);
    }
  }

  setRider(id, label, lat, lng) {
    if (!this.map) return;
    const short = label.replace("rider_", "").slice(-2).toUpperCase();
    const icon = window.L.divIcon({
      className: "",
      html: `<div class="pin-rider">🛵 ${short}</div>`,
      iconSize: [48, 22],
      iconAnchor: [24, 11],
    });
    const existing = this.riderMarkers.get(id);
    if (existing) {
      existing.setLatLng([lat, lng]);
    } else {
      const m = window.L.marker([lat, lng], { icon }).addTo(this.map).bindTooltip(label);
      this.riderMarkers.set(id, m);
    }
  }

  setDropoff(lat, lng, label = "Customer Dropoff") {
    if (!this.map) return;
    const icon = window.L.divIcon({
      className: "",
      html: `<div class="pin-drop">D</div>`,
      iconSize: [26, 26],
      iconAnchor: [13, 13],
    });
    if (this.dropoffMarker) {
      this.dropoffMarker.setLatLng([lat, lng]);
    } else {
      this.dropoffMarker = window.L.marker([lat, lng], { icon }).addTo(this.map).bindTooltip(label);
    }
  }

  drawRoute(points) {
    if (!this.map || points.length < 2) return;
    if (this.routeLine) {
      this.routeLine.setLatLngs(points);
    } else {
      this.routeLine = window.L.polyline(points, {
        color: "#ff4b3e",
        weight: 3,
        dashArray: "6 6",
        opacity: 0.85,
      }).addTo(this.map);
    }
  }

  fitToPoints(points) {
    if (!this.map || points.length === 0) return;
    const bounds = window.L.latLngBounds(points);
    this.map.fitBounds(bounds.pad(0.28), { maxZoom: 15 });
  }
}
