// Round-robin booking calendars (Calendar settings → Users).
//
// A calendar with users (calendar.hosts) shares its bookings between
// them. Each user has their own hours (Availability → their name, or the
// calendar's own hours), their own conflict calendars and the calendar
// their calls go into. The booking page offers a time when ANY user is
// free then; a booking goes to whichever free user was given a booking
// least recently (never-assigned first, then the order on the Users tab).
import { getHostBusy } from "./calendarSync.js";
import { computeAvailableSlots, localDateStrInZone } from "./calendarAvailability.js";

export function hasHosts(calendar) {
  return Array.isArray(calendar?.hosts) && calendar.hosts.length > 0;
}

// The bookings that occupy one user. Bookings made before the calendar
// had users carry no host: they block whoever's calendar they were put
// on (or everyone, when that isn't known).
export function bookingsForHost(calendar, host, bookings) {
  return bookings.filter((b) => {
    if (b.hostId) return b.hostId === host.id;
    const conn = b.googleEventConnectionId || b.outlookEventConnectionId || null;
    if (!conn) return true;
    return Number(conn) === Number(host.bookingConnectionId);
  });
}

// Every slot at least one user is free for, with who is free:
// [{ startUTC, endUTC, hostIds }]. `externalBusy` is busy time that
// blocks everyone (the "Other booking calendars" CRM clashes).
export async function computeHostSlots({ calendar, fromDate, toDate, fromISO, toISO, existingBookings, externalBusy = [], logTag, now }) {
  const perHost = await Promise.all(
    calendar.hosts.map(async (host) => {
      const busy = await getHostBusy(calendar, host, fromISO, toISO, logTag).catch(() => []);
      const view = { ...calendar, availability: host.availability || calendar.availability, maxBookingsPerDay: null };
      const slots = computeAvailableSlots({
        calendar: view,
        fromDate,
        toDate,
        googleBusy: [...busy, ...externalBusy],
        existingBookings: bookingsForHost(calendar, host, existingBookings),
        now,
      });
      return { host, slots };
    })
  );
  const byStart = new Map();
  for (const { host, slots } of perHost) {
    for (const s of slots) {
      const entry = byStart.get(s.startUTC) || { startUTC: s.startUTC, endUTC: s.endUTC, hostIds: [] };
      entry.hostIds.push(host.id);
      byStart.set(s.startUTC, entry);
    }
  }
  let merged = [...byStart.values()].sort((a, b) => a.startUTC.localeCompare(b.startUTC));
  // The calendar's "max bookings per day" still applies to the calendar as a whole.
  if (calendar.maxBookingsPerDay != null) {
    const perDay = new Map();
    for (const b of existingBookings) {
      const day = localDateStrInZone(b.startTime, calendar.timezone);
      perDay.set(day, (perDay.get(day) || 0) + 1);
    }
    merged = merged.filter((s) => (perDay.get(localDateStrInZone(s.startUTC, calendar.timezone)) || 0) < calendar.maxBookingsPerDay);
  }
  return merged;
}

// Round robin: of the users free for this slot, the one given a booking
// least recently. `lastAssigned`: { hostId: Date } (see
// getHostLastAssigned). Falls back to every user when none is free
// (a staff override booking outside open times).
export function pickHost(calendar, freeHostIds, lastAssigned = {}) {
  const pool = calendar.hosts.filter((h) => freeHostIds.includes(h.id));
  const candidates = pool.length ? pool : calendar.hosts;
  let best = null;
  for (const h of candidates) {
    const t = lastAssigned[h.id] ? new Date(lastAssigned[h.id]).getTime() : -Infinity;
    if (!best || t < best.t) best = { host: h, t };
  }
  return best?.host || null;
}
