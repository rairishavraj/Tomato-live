const EARTH_RADIUS_KM = 6371;

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export interface EtaInput {
  status: string;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
  riderLat?: number | null;
  riderLng?: number | null;
  avgSpeedKmh?: number;
  prepBufferSeconds?: number;
}

/**
 * Estimates delivery ETA in seconds from current order state and live rider position.
 * Uses city average speed (22 km/h) plus a small handling/prep buffer.
 */
export function estimateEtaSeconds(input: EtaInput): number | null {
  const {
    status,
    pickupLat,
    pickupLng,
    dropoffLat,
    dropoffLng,
    riderLat,
    riderLng,
    avgSpeedKmh = 22,
    prepBufferSeconds = 120,
  } = input;

  if (status === "DELIVERED" || status === "CANCELLED") return 0;

  const kmToSec = (km: number) => Math.max(30, Math.round((km / avgSpeedKmh) * 3600));
  const pickupToDropoffKm = haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng);

  if (status === "PICKED_UP") {
    const startLat = riderLat ?? pickupLat;
    const startLng = riderLng ?? pickupLng;
    const remainingKm = haversineKm(startLat, startLng, dropoffLat, dropoffLng);
    return kmToSec(remainingKm) + 60;
  }

  if (status === "READY") {
    if (riderLat != null && riderLng != null) {
      const toPickupKm = haversineKm(riderLat, riderLng, pickupLat, pickupLng);
      return kmToSec(toPickupKm) + kmToSec(pickupToDropoffKm) + prepBufferSeconds;
    }
    // Rider not assigned yet: assume ~1.5 km pickup + dispatch buffer.
    return kmToSec(1.5) + kmToSec(pickupToDropoffKm) + prepBufferSeconds + 90;
  }

  if (status === "ACCEPTED") {
    return 600 + kmToSec(pickupToDropoffKm) + prepBufferSeconds;
  }

  // PLACED
  return 780 + kmToSec(pickupToDropoffKm) + prepBufferSeconds;
}
