import React, { useEffect, useState } from "react";
import { CalendarCheck, ShieldAlert, Trash2, UserPlus, Users } from "lucide-react";
import Dropdown from "./Dropdown";
import { ClashCalendarChecklist } from "./CalendarAccounts";
import { api } from "../lib/api";

// Calendar settings → Users: the people this booking calendar shares its
// calls between, round robin. Under each user: where their conflicts come
// from (which signed-in accounts/calendars block their time) and where
// their bookings go. Their hours are set under Availability. The booking
// page shows a time when any user is free; each booking goes to the free
// user who was given a call least recently (server/calendarHosts.js).
// `onSave(patch)` PATCHes the calendar with the whole `hosts` list.
export default function CalendarUsers({ calendar, teamUsers = [], onSave, saving }) {
  const connections = calendar.connections || [];
  const hosts = calendar.hosts || [];
  const connectionKey = connections.map((c) => c.id).join(",");

  // Each account's calendars: { loading, error, list: [{ id, summary, primary, writable }] }.
  const [calendarsByConnection, setCalendarsByConnection] = useState({});
  useEffect(() => {
    let cancelled = false;
    setCalendarsByConnection({});
    for (const c of connections) {
      setCalendarsByConnection((m) => ({ ...m, [c.id]: { loading: true, error: "", list: [] } }));
      api
        .get(`/api/calendar-${c.provider}-calendars?calendarId=${calendar.id}&connectionId=${c.id}&all=1`)
        .then((list) => !cancelled && setCalendarsByConnection((m) => ({ ...m, [c.id]: { loading: false, error: "", list } })))
        .catch(
          (err) =>
            !cancelled &&
            setCalendarsByConnection((m) => ({
              ...m,
              [c.id]: { loading: false, error: err.message || "Could not load this account's calendars.", list: [] },
            }))
        );
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calendar.id, connectionKey]);

  const save = (next) => onSave({ hosts: next });
  const update = (id, change) => save(hosts.map((h) => (h.id === id ? { ...h, ...change } : h)));

  // "primary" is the server's name for an account's main calendar.
  const primaryOf = (connectionId) => (calendarsByConnection[connectionId]?.list || []).find((c) => c.primary)?.id;
  const shown = (connectionId, ids) => {
    const p = primaryOf(connectionId);
    return [...new Set((ids || []).map((id) => (id === "primary" && p ? p : id)))];
  };

  const eligible = teamUsers.filter((u) => ["owner", "super_admin", "admin", "client_team"].includes(u.role));
  const available = eligible.filter((u) => !hosts.some((h) => h.userId === Number(u.id)));

  const addUser = (userId) => {
    const u = eligible.find((x) => String(x.id) === String(userId));
    if (!u) return;
    // Best guess for a new user: the signed-in account with their email.
    const own = connections.find((c) => (c.email || "").toLowerCase() === (u.email || "").toLowerCase());
    save([
      ...hosts,
      {
        id: `u${u.id}`,
        userId: Number(u.id),
        name: u.name || u.email,
        conflicts: own ? [{ connectionId: own.id, calendarIds: ["primary"] }] : [],
        bookingConnectionId: own ? own.id : null,
        bookingCalendarId: null,
        availability: null,
      },
    ]);
  };

  const accountLabel = (c) => `${c.email || c.provider} (${c.provider === "google" ? "Google" : "Outlook"})`;

  return (
    <div className="max-w-2xl space-y-5">
      <div>
        <h2 className="text-base font-bold flex items-center gap-2">
          <Users size={17} /> Users
        </h2>
        <p className="text-sm text-gray-500 mt-1">
          Share this calendar&apos;s calls between people, round robin. The booking page shows a time when any user here is
          free, and each booking goes to the free user who had a call least recently. Set each user&apos;s hours under
          Availability. With no users, the calendar works as one person (Integrate).
        </p>
      </div>

      {connections.length === 0 && (
        <p className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
          Sign in to everyone&apos;s Google or Outlook accounts under Integrate first, then pick them here.
        </p>
      )}

      {hosts.map((h, i) => {
        const target = connections.find((c) => c.id === h.bookingConnectionId) || null;
        const targetList = target ? calendarsByConnection[target.id] || { loading: true, list: [] } : null;
        const targetValue = target
          ? h.bookingCalendarId && h.bookingCalendarId !== "primary"
            ? h.bookingCalendarId
            : primaryOf(target.id) || "primary"
          : "";
        return (
          <div key={h.id} className="border border-gray-200 rounded-xl p-4 space-y-4" data-user={h.name}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-semibold">
                  {i + 1}. {h.name}
                </p>
                <p className="text-xs text-gray-500">
                  Hours: {h.availability ? "their own (Availability)" : "calendar default (Availability)"}
                </p>
              </div>
              <button
                onClick={() => window.confirm(`Remove ${h.name} from this calendar? They'll stop getting its calls.`) && save(hosts.filter((x) => x.id !== h.id))}
                disabled={saving}
                className="text-gray-400 hover:text-red-600 p-1"
                title="Remove user"
              >
                <Trash2 size={15} />
              </button>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700 flex items-center gap-1.5">
                <CalendarCheck size={13} /> Bookings go into
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-medium block mb-1.5 text-gray-500">Account</label>
                  <Dropdown
                    value={target ? target.id : ""}
                    onChange={(id) => update(h.id, { bookingConnectionId: id || null, bookingCalendarId: null })}
                    options={[{ value: "", label: "— Not set —" }, ...connections.map((c) => ({ value: c.id, label: accountLabel(c) }))]}
                    searchable
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1.5 text-gray-500">Calendar</label>
                  <Dropdown
                    value={targetValue}
                    onChange={(bookingCalendarId) => update(h.id, { bookingCalendarId })}
                    options={
                      !target
                        ? []
                        : targetList.list.some((o) => o.writable !== false)
                        ? targetList.list.filter((o) => o.writable !== false).map((o) => ({ value: o.id, label: o.summary }))
                        : [{ value: targetValue, label: targetList.loading ? "Loading…" : "Main calendar" }]
                    }
                    placeholder="—"
                    disabled={!target || targetList.loading}
                    searchable
                  />
                </div>
              </div>
              {!target && <p className="text-xs text-amber-700">Pick where {h.name}&apos;s calls are added.</p>}
            </div>

            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-red-700 flex items-center gap-1.5">
                <ShieldAlert size={13} /> Conflicts from
              </p>
              <p className="text-xs text-gray-500">
                Busy time on the calendars ticked here blocks {h.name}. Their booking calendar always counts.
              </p>
              {connections.map((c) => {
                const state = calendarsByConnection[c.id] || { loading: true, error: "", list: [] };
                const conflict = (h.conflicts || []).find((x) => x.connectionId === c.id);
                return (
                  <div key={c.id} className="pl-1">
                    {state.error ? (
                      <p className="text-xs text-red-600">
                        {c.email}: {state.error}
                      </p>
                    ) : state.loading ? (
                      <p className="text-xs text-gray-400">{c.email}: loading calendars…</p>
                    ) : (
                      <ClashCalendarChecklist
                        title={accountLabel(c)}
                        options={state.list.map((o) => ({ value: o.id, label: o.summary, writable: o.writable }))}
                        selected={shown(c.id, conflict?.calendarIds)}
                        onChange={(calendarIds) =>
                          update(h.id, {
                            conflicts: [
                              ...(h.conflicts || []).filter((x) => x.connectionId !== c.id),
                              ...(calendarIds.length ? [{ connectionId: c.id, calendarIds }] : []),
                            ],
                          })
                        }
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      <div className="flex items-center gap-2">
        <UserPlus size={16} className="text-gray-400" />
        <Dropdown
          value=""
          onChange={addUser}
          options={available.map((u) => ({ value: u.id, label: `${u.name || u.email} (${u.email})` }))}
          placeholder={available.length ? "Add a user…" : "Everyone eligible is already added"}
          disabled={saving || !available.length}
          searchable
          className="w-80"
        />
      </div>
    </div>
  );
}
