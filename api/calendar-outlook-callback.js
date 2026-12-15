// GET /api/calendar-outlook-callback — where Microsoft redirects back
// to after sign-in/consent. Public (no CRM session on the redirect),
// so it verifies the signed `state` from
// api/calendar-outlook-connect.js instead. Must be in PUBLIC_PATHS in
// server/index.js and registered as a Web redirect URI on the app in
// Microsoft Entra (Azure) → App registrations.
import jwt from "jsonwebtoken";
import { ensureSchema, getCalendarById, upsertCalendarConnection } from "../server/db.js";
import { requestBaseUrl } from "../server/googleCalendar.js";
import { exchangeOutlookCode, fetchOutlookEmail, hasOutlookWriteScope } from "../server/outlookCalendar.js";

export default async function handler(req, res) {
  const baseUrl = requestBaseUrl(req);

  function redirectToCrm(query) {
    res.writeHead(302, { Location: `${baseUrl}/?${new URLSearchParams(query).toString()}` });
    return res.end();
  }

  // Microsoft's own explanation (error_description / API error), short
  // and without its trace/correlation ids — shown in Calendar settings so
  // the person can see why the connection didn't go through.
  const detailOf = (text) =>
    String(text || "")
      .split(/\r?\n/)[0]
      .replace(/\s*Trace ID:.*$/i, "")
      .replace(/\s*Correlation ID:.*$/i, "")
      .replace(/\s*Timestamp:.*$/i, "")
      .trim()
      .slice(0, 300);

  let calendarId;
  const fail = (reason, detail) => {
    const q = { outlook: "error", reason };
    if (calendarId) q.calendar = calendarId;
    if (detail) q.detail = detailOf(detail);
    return redirectToCrm(q);
  };

  // Back from the IT admin's approval page (no calendar involved).
  if (req.query?.admin_consent && !req.query?.error) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(
      "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><body style='font-family:system-ui,sans-serif;max-width:520px;margin:60px auto;padding:0 16px'><h2>Approved</h2><p>The Scalbl CRM can now connect Outlook calendars for your organisation. Your team can go back to the CRM and click <b>Connect with Outlook</b> again.</p></body>"
    );
  }

  try {
    await ensureSchema();
    const { code, state, error, error_description: errorDescription } = req.query || {};


    // Checked first so even a Microsoft-side error lands back on the
    // right calendar.
    if (state) {
      try {
        const payload = jwt.verify(String(state), process.env.SESSION_SECRET);
        if (payload.provider !== "outlook") throw new Error("wrong provider");
        calendarId = payload.calendarId;
      } catch {
        if (!error) return fail("invalid_state");
      }
    }
    if (error) return fail(String(error), errorDescription);
    if (!code || !state) return fail("missing_code_or_state");
    if (!calendarId) return fail("invalid_state");

    const calendar = await getCalendarById(calendarId);
    if (!calendar) return fail("calendar_not_found");

    const { accessToken, refreshToken, expiresAt, scope } = await exchangeOutlookCode({ code: String(code), baseUrl });
    if (!hasOutlookWriteScope(scope)) {
      return fail("missing_events_permission");
    }
    const outlookEmail = await fetchOutlookEmail(accessToken);
    await upsertCalendarConnection(calendarId, {
      provider: "outlook",
      email: outlookEmail,
      accessToken,
      refreshToken,
      expiry: expiresAt,
    });

    return redirectToCrm({ calendar: calendarId, outlook: "connected" });
  } catch (err) {
    console.error("[api/calendar-outlook-callback]", err);
    return fail("server_error", err?.message);
  }
}
