// Automation execution engine — see api/automations.js for the CRUD
// side and src/SimpleCRM.jsx's "Automations" tab for the builder UI.
// An automation is one trigger + an ordered list of steps (email, sms,
// or wait), same linear shape as GoHighLevel's workflow builder (no
// branching for this first version).
//
// Why a durable queue instead of just running every step in one pass:
// a "wait" step can mean hours or days, and this app runs as
// serverless functions — the request that fired the trigger is long
// gone by the time a multi-day wait is up. So a trigger firing
// doesn't run the automation itself; it creates one `automation_runs`
// row (see server/db.js) and immediately tries to advance it as far
// as it can. advanceAutomationRun() executes steps one at a time,
// stopping the moment it hits a "wait" (rescheduling the row's run_at
// instead) or runs out of steps (marking it done). Whatever's left
// waiting gets picked up later by processDueAutomationRuns(), called
// on a schedule — api/automations-process-runs.js (Vercel Cron in
// production) and a setInterval poller in server/index.js (local dev,
// which has no cron of its own).
import {
  getActiveAutomationsByTrigger,
  getAutomationById,
  getCalendarBookingById,
  createAutomationRun,
  claimAutomationRunById,
  claimDueAutomationRuns,
  updateAutomationRunProgress,
  appendAutomationRunStep,
  getUserById,
  getPool,
  saveOutgoingEmail,
  getRunsWithSentEmails,
  claimOneTimeJob,
} from "./db.js";
import { sendEmail, missingEmailEnv } from "./email.js";
import { sendCrazytelSms } from "./crazytelSms.js";
import { pickSenderDid } from "./sms.js";
import { SmsStore } from "./smsStore.js";
import { auToInternational } from "./smsPolicy.js";

// Picks the Crazytel sender for an automation SMS. Same scoping rule
// as the inbox (smsPolicy.didsForTags): a DID mapped to the contact's
// tag wins. Otherwise every automation SMS goes out from one shared
// sender — the FIRST admin-scoped DID (empty allowedTags + clientScope
// "admin") in CRAZYTEL_SMS_DIDS order. Deterministic, never random, so
// contacts always see the same number. Automations run with no
// signed-in user, so there's no user scope to match against.
function pickAutomationDid(context) {
  return pickSenderDid({ tag: context.tag || context.contact?.tag });
}

// One Crazytel send for an automation step — shared by "Send SMS"
// (to the contact) and "Send SMS to user" (to a team member), so both
// use the same sender choice, AU number handling and error reporting.
// Throws on anything but a confirmed send; advanceAutomationRun()
// logs that, records it as the run's lastError, and moves on.
// `record`: also file the text into the contact's Crazytel SMS thread
// (Conversations → Crazytel SMS), where their reply lands too. Off for
// "Send SMS to user" — a heads-up to a team member isn't a conversation.
async function sendAutomationSms(to, text, context, stepKey, { record = false } = {}) {
  if (!process.env.CRAZYTEL_API_KEY) throw new Error("Crazytel SMS is not configured (CRAZYTEL_API_KEY)");
  const did = pickAutomationDid(context);
  if (!did) throw new Error("No Crazytel sender number available (CRAZYTEL_SMS_DIDS)");
  const result = await sendCrazytelSms({
    from: did.number,
    to: auToInternational(to),
    text,
    // Stable per run + step, so Crazytel dedupes if this step is ever re-sent.
    idempotencyKey: stepKey,
  });
  if (record) {
    // Never lets a logging problem turn a sent text into a failed step.
    try {
      await new SmsStore(getPool()).recordOutbound(did, to, text, result);
    } catch (err) {
      console.error("[automations] sent SMS could not be added to its Crazytel thread", err);
    }
  }
  if (result.status === "failed") {
    // e.g. provider_http_422 — Crazytel refused it outright (bad number, no credit, auth).
    throw new Error(`Crazytel rejected the SMS (${result.error.replace("provider_http_", "HTTP ")}${result.detail ? `: ${result.detail}` : ""})`);
  }
  if (result.status !== "queued") {
    throw new Error(`Crazytel didn't confirm the SMS was sent (${result.error}) — check the Crazytel portal before resending`);
  }
}

function fillTemplate(text, data) {
  return String(text || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => data[key] ?? "");
}

// Whether one automation's trigger_config matches this firing's
// context. An empty/missing filter always matches — e.g. a
// "Booking Created" automation with no calendar picked fires for
// every calendar, not none.
function triggerMatches(triggerType, config, context) {
  if (triggerType === "contact_tag_added") {
    if (!config?.tag) return true;
    return String(config.tag).toLowerCase() === String(context.tag || "").toLowerCase();
  }
  if (triggerType === "booking_created") {
    if (!config?.calendarId) return true;
    return Number(config.calendarId) === Number(context.calendarId);
  }
  return false;
}

const WAIT_UNIT_MS = { minutes: 60 * 1000, hours: 60 * 60 * 1000, days: 24 * 60 * 60 * 1000 };

// "Wait for X" waits from whenever this step is reached. "Wait
// before appointment" counts backwards from the booking's start time
// instead — only meaningful for a booking_created run, which is the
// only case context.appointmentStartUTC is ever set; falling back to
// a plain "from now" wait if it's missing (e.g. a contact_tag_added
// run that somehow has a before_appointment step on file) is a
// reasonable degrade rather than a hard failure.
function computeWaitRunAt(step, context) {
  const amountMs = (Number(step.amount) || 0) * (WAIT_UNIT_MS[step.unit] || WAIT_UNIT_MS.minutes);
  if (step.mode === "before_appointment" && context.appointmentStartUTC) {
    return new Date(new Date(context.appointmentStartUTC).getTime() - amountMs);
  }
  return new Date(Date.now() + amountMs);
}

// Runs one non-wait step. A step with no recipient (no email/phone on
// the contact) or an unconfigured email provider is skipped rather than
// failing the whole run — same fail-open philosophy as the Calendars
// feature's own confirmation sends. SMS config problems and Crazytel
// rejections throw instead, so advanceAutomationRun() logs them and
// records lastError, then carries on with the next step.
// `log` is filled in as the step goes (to, text, skipped) so the run's
// step log can say exactly what was sent, even when the send throws.
// The merge fields every step's text is filled from.
function templateData(context) {
  return {
    name: context.contact?.name || "",
    email: context.contact?.email || "",
    phone: context.contact?.phone || "",
    tag: context.tag || "",
    calendar: context.calendarName || "",
    appointment_date_time: context.whenText || "",
    // Kept as an alias — an automation saved before {{when}} was
    // renamed to {{appointment_date_time}} still has the old token in
    // its subject/body, and would otherwise render it as literal,
    // unfilled "{{when}}" text forever.
    when: context.whenText || "",
    timezone: context.timezone || "",
    // Who the call is with — on a round-robin calendar, the user it went to.
    host_name: context.hostName || "",
  };
}

// Puts an automation email into Conversations → Email (marked Sent),
// next to emails sent by hand. Keyed by run + step, so the backfill
// below and a live send can never add the same email twice.
// Best-effort: a failure here never fails the step.
async function recordAutomationEmail({ stepKey, automationName, to, subject, html, text, sentAt, fromName }) {
  try {
    await saveOutgoingEmail({
      resendId: `auto:${stepKey}`,
      fromEmail: process.env.RESEND_FROM_EMAIL || "",
      fromName: fromName ?? (process.env.RESEND_FROM_NAME || ""),
      to: String(to || "").trim().toLowerCase(),
      subject,
      text,
      html,
      sentBy: `Automation: ${automationName}`,
      sentAt,
    });
  } catch (err) {
    console.error("[automations] could not record sent email in Conversations", err);
  }
}

// The name this automation's emails are sent from — set once per
// automation (merge fields allowed, e.g. "{{tag}} Team"). A step-level
// fromName is only a fallback for automations saved while that briefly
// existed. Blank → undefined, so sendEmail uses the CRM's default
// sender name (RESEND_FROM_NAME). The address never changes.
function automationFromName(automation, step, data) {
  const raw = automation?.fromName || step?.fromName || "";
  const name = fillTemplate(raw, data).replace(/[<>"\r\n]/g, "").trim().slice(0, 100);
  return name || undefined;
}

async function runStep(step, automation, context, stepKey, log = {}) {
  const data = templateData(context);
  if (step.type === "email") {
    log.to = context.contact?.email || "";
    log.text = fillTemplate(step.subject, data) || automation.name;
    if (!context.contact?.email) { log.skipped = "Contact has no email address"; return; }
    if (missingEmailEnv().length) { log.skipped = "Email sending is not set up"; return; }
    const body = fillTemplate(step.body, data);
    const html = body.replace(/\n/g, "<br/>");
    const fromName = automationFromName(automation, step, data);
    if (fromName) log.from = fromName;
    await sendEmail({ to: context.contact.email, subject: log.text, html, fromName });
    await recordAutomationEmail({
      stepKey,
      automationName: automation.name,
      to: context.contact.email,
      subject: log.text,
      html,
      text: body,
      fromName,
    });
  } else if (step.type === "sms") {
    log.to = context.contact?.phone || "";
    log.text = fillTemplate(step.body, data);
    if (!context.contact?.phone) { log.skipped = "Contact has no phone number"; return; }
    await sendAutomationSms(context.contact.phone, log.text, context, stepKey, { record: true });
  } else if (step.type === "sms_user") {
    // Texts a team member (e.g. "new booking from {{name}}") rather
    // than the contact. A manually typed number wins — it's the exact
    // number asked for; otherwise the picked user's saved phone.
    const manual = String(step.phone || "").trim();
    log.text = fillTemplate(step.body, data);
    let to = manual;
    let who = manual;
    if (!to && step.userId) {
      const user = await getUserById(step.userId);
      if (!user) throw new Error(`Send SMS to user: user #${step.userId} no longer exists and no manual number is set`);
      to = String(user.phone || "").trim();
      who = user.name;
    }
    if (!to) {
      throw new Error(
        step.userId
          ? `Send SMS to user: ${who} has no phone number saved (Settings → Users) and no manual number is set`
          : "Send SMS to user: no user picked and no manual number is set"
      );
    }
    log.to = who && who !== to ? `${who} (${to})` : to;
    await sendAutomationSms(to, log.text, context, stepKey);
  }
  // "call" isn't executed automatically yet — see its disabled option
  // in the Automations builder UI.
}

// "Test this automation" in the builder: runs every step right now
// against a test recipient instead of a real lead. Emails and texts go
// only to the test email / mobile (subject and text prefixed "[TEST]"),
// a "Send SMS to user" step texts the test mobile instead of the team
// member, waits are skipped, and nothing is written to Conversations
// or the run log. Merge fields get sample values. Uses the automation
// as passed in (the unsaved draft), so changes can be tried before Save.
export async function testAutomation(automation, { name, email, phone } = {}) {
  const now = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const context = {
    contact: { name: String(name || "").trim() || "Test Lead", email: String(email || "").trim(), phone: String(phone || "").trim() },
    tag: automation.triggerConfig?.tag || "Test tag",
    calendarName: "Test calendar",
    whenText: now.toLocaleString("en-AU", { dateStyle: "full", timeStyle: "short", timeZone: "Australia/Sydney" }),
    timezone: "Australia/Sydney",
  };
  const data = templateData(context);
  const results = [];
  const stamp = Date.now();
  const actions = Array.isArray(automation.actions) ? automation.actions : [];
  for (let i = 0; i < actions.length; i++) {
    const step = actions[i];
    const r = { step: i + 1, type: step.type };
    try {
      if (step.type === "wait") {
        r.status = "skipped";
        r.detail = "Waits are skipped in a test";
      } else if (step.type === "email") {
        r.to = context.contact.email;
        if (!r.to) { r.status = "skipped"; r.detail = "Enter a test email to test email steps"; }
        else if (missingEmailEnv().length) { r.status = "skipped"; r.detail = "Email sending is not set up"; }
        else {
          const subject = `[TEST] ${fillTemplate(step.subject, data) || automation.name || "Automation"}`;
          const fromName = automationFromName(automation, step, data);
          await sendEmail({ to: r.to, subject, html: fillTemplate(step.body, data).replace(/\n/g, "<br/>"), fromName });
          r.status = "sent";
          r.detail = `"${subject}"${fromName ? ` from ${fromName}` : ""}`;
        }
      } else if (step.type === "sms" || step.type === "sms_user") {
        r.to = context.contact.phone;
        if (!r.to) { r.status = "skipped"; r.detail = "Enter a test mobile to test SMS steps"; }
        else {
          const text = `[TEST] ${fillTemplate(step.body, data)}`;
          await sendAutomationSms(r.to, text, context, `automation-test-${stamp}-${i}`);
          r.status = "sent";
          r.detail = step.type === "sms_user" ? "Team text sent to your test mobile instead" : text.slice(0, 80);
        }
      } else {
        r.status = "skipped";
        r.detail = "This step type isn't run automatically";
      }
    } catch (err) {
      r.status = "failed";
      r.detail = String(err.message || err).slice(0, 300);
    }
    results.push(r);
  }
  return results;
}

const LOGGED_STEP_TYPES = new Set(["email", "sms", "sms_user"]);

// One time: emails automations sent before they were recorded in
// Conversations → Email. The run log kept who and the subject; the body
// is re-filled from the step's template with the run's own merge data —
// the same way it was written at the time (unless the template has been
// edited since).
export async function backfillAutomationEmails() {
  if (!(await claimOneTimeJob("backfill-automation-emails-v1"))) return 0;
  let added = 0;
  for (const run of await getRunsWithSentEmails()) {
    const actions = Array.isArray(run.actions) ? run.actions : [];
    const data = templateData(run.context || {});
    for (const entry of Array.isArray(run.step_log) ? run.step_log : []) {
      if (entry?.type !== "email" || entry.status !== "sent" || !entry.to) continue;
      const index = Number(entry.step) - 1;
      const step = actions[index];
      const body = step?.type === "email" ? fillTemplate(step.body, data) : "";
      await recordAutomationEmail({
        stepKey: `automation-run-${run.id}-step-${index}`,
        automationName: run.automation_name,
        to: entry.to,
        subject: entry.text || run.automation_name,
        html: body.replace(/\n/g, "<br/>"),
        text: body,
        sentAt: entry.at || null,
        fromName: entry.from || undefined,
      });
      added++;
    }
  }
  console.log(`[automations] backfilled ${added} automation email(s) into Conversations`);
  return added;
}

// Best-effort: a failure to write the log never changes what the run does.
async function recordStep(runId, entry) {
  try {
    await appendAutomationRunStep(runId, { ...entry, at: new Date().toISOString() });
  } catch (err) {
    console.error(`[automations] run ${runId}: could not record step`, err);
  }
}

// Moves one claimed/newly-created run forward as far as it can go
// right now: runs steps in order, stopping (and rescheduling) at the
// next "wait" step, or marking the run 'done' once the actions array
// is exhausted. A step that throws is logged and skipped rather than
// aborting the rest of the chain — one bad send shouldn't block a
// later step in the same automation. A "before appointment" wait whose
// time has already passed skips its reminder step instead of waiting.
export async function advanceAutomationRun(run) {
  // Wrapped end-to-end: a run is claimed ('processing') before this is
  // called, and 'processing' is never re-claimed by anything else (see
  // claimDueAutomationRuns/claimAutomationRunById) — so any exception
  // that escapes this function uncaught leaves that row stuck at
  // 'processing' forever, indistinguishable in Recent Activity from
  // one that's genuinely still working. Every exit path below
  // explicitly sets a terminal or resumable status instead.
  try {
    const automation = await getAutomationById(run.automationId);
    if (!automation || !automation.active) {
      await updateAutomationRunProgress(run.id, { status: "done" });
      return;
    }
    // A booking_created run belongs to one booking (bookingId in its
    // context — absent on runs from before that was recorded, which
    // carry on as they always have). Cancelling the booking already
    // stops its pending runs (cancelCalendarBooking); this catches one
    // that was mid-advance at the time, so a cancelled appointment
    // never gets its later reminders.
    if (run.context?.bookingId != null) {
      const booking = await getCalendarBookingById(run.context.bookingId);
      if (booking?.status !== "confirmed") {
        await updateAutomationRunProgress(run.id, { status: "done", lastError: "booking_cancelled" });
        return;
      }
    }
    const actions = automation.actions || [];
    let index = run.nextStepIndex;
    while (index < actions.length) {
      const step = actions[index];
      if (step.type === "wait") {
        const runAt = computeWaitRunAt(step, run.context);
        // "Wait until before appointment" whose moment has already gone
        // (e.g. booked 2 hours out, "24 hours before" reminder): sending
        // the reminder now would be wrong, so skip every step of that
        // reminder (all steps up to the next wait, e.g. its SMS and its
        // email) and carry on — a later "10 minutes before" wait still
        // schedules normally.
        if (step.mode === "before_appointment" && run.context.appointmentStartUTC && runAt.getTime() <= Date.now()) {
          let next = index + 1;
          while (next < actions.length && actions[next].type !== "wait") {
            const note = `Step ${next + 1}: skipped – reminder time already passed`;
            console.log(`[automations] "${automation.name}" run ${run.id}: ${note}`);
            await updateAutomationRunProgress(run.id, { lastError: note });
            await recordStep(run.id, {
              step: next + 1,
              type: actions[next]?.type || null,
              status: "skipped",
              error: "Reminder time had already passed",
            });
            next += 1;
          }
          index = next;
          continue;
        }
        await updateAutomationRunProgress(run.id, { nextStepIndex: index + 1, runAt, status: "pending" });
        return;
      }
      const log = { step: index + 1, type: step.type };
      try {
        await runStep(step, automation, run.context, `automation-run-${run.id}-step-${index}`, log);
        if (LOGGED_STEP_TYPES.has(step.type)) {
          await recordStep(run.id, { ...log, status: log.skipped ? "skipped" : "sent", error: log.skipped || null, skipped: undefined });
        }
      } catch (err) {
        console.error(`[automations] "${automation.name}" step ${index} failed`, err);
        const message = String(err.message || err).slice(0, 500);
        await updateAutomationRunProgress(run.id, { lastError: message });
        await recordStep(run.id, { ...log, status: "failed", error: message, skipped: undefined });
      }
      index += 1;
    }
    await updateAutomationRunProgress(run.id, { nextStepIndex: index, status: "done" });
  } catch (err) {
    console.error(`[automations] run ${run.id} failed to advance`, err);
    await updateAutomationRunProgress(run.id, {
      status: "failed",
      lastError: String(err.message || err).slice(0, 500),
    }).catch(() => {});
  }
}

// `triggerType`: "contact_tag_added" | "booking_created".
// `context` shapes:
//   contact_tag_added: { tag, contact: { name, email, phone } }
//   booking_created: { bookingId, calendarId, calendarName, contact,
//     whenText, timezone, appointmentStartUTC }
// Creates a pending run for every active automation matching this
// trigger and returns them, without running anything yet. Once a run
// row exists it's durable: if nothing else advances it, the every-
// minute cron (claimDueAutomationRuns) will.
export async function queueAutomationsForTrigger(triggerType, context) {
  let automations;
  try {
    automations = await getActiveAutomationsByTrigger(triggerType);
  } catch (err) {
    console.error("[automations] failed to load automations", err);
    return [];
  }
  const runs = [];
  for (const automation of automations) {
    if (!triggerMatches(triggerType, automation.triggerConfig, context)) continue;
    try {
      runs.push({ run: await createAutomationRun({ automationId: automation.id, context, runAt: new Date() }), automation });
    } catch (err) {
      console.error(`[automations] failed to start run for "${automation.name}"`, err);
    }
  }
  return runs;
}

// Runs queued runs straight away. Each is claimed first — the atomic
// 'pending' -> 'processing' guard means if the cron poller got to one
// first, this skips it instead of sending twice.
export async function startQueuedRuns(queued) {
  for (const { run, automation } of queued) {
    try {
      const claimed = await claimAutomationRunById(run.id);
      if (!claimed) continue; // the poller already has it
      await advanceAutomationRun(claimed).catch((err) => console.error(`[automations] "${automation.name}" failed`, err));
    } catch (err) {
      console.error(`[automations] failed to run "${automation.name}"`, err);
    }
  }
}

// Queue and run in one go (awaited end to end) — for callers that don't
// need to answer before the sends finish.
export async function runAutomationsForTrigger(triggerType, context) {
  await startQueuedRuns(await queueAutomationsForTrigger(triggerType, context));
}

// Whether an active automation exists for this trigger that would
// match this context — used by api/calendar-book.js to skip its own
// built-in confirmation email/SMS once a calendar has a custom
// "Booking Created" automation covering it, so a booker gets one
// confirmation (the one actually configured) instead of both the
// generic built-in one and a separate custom one.
export async function hasMatchingAutomation(triggerType, context) {
  let automations;
  try {
    automations = await getActiveAutomationsByTrigger(triggerType);
  } catch (err) {
    console.error("[automations] failed to check for a matching automation", err);
    return false;
  }
  return automations.some((a) => triggerMatches(triggerType, a.triggerConfig, context));
}

// Called on a schedule (Vercel Cron in production, a setInterval in
// local dev — see api/automations-process-runs.js and
// server/index.js) to move forward whatever's due. Returns how many
// runs it claimed, purely for the endpoint's own response/logging.
export async function processDueAutomationRuns(limit = 20) {
  const runs = await claimDueAutomationRuns(limit);
  for (const run of runs) {
    await advanceAutomationRun(run).catch((err) => console.error("[automations] failed to advance a run", err));
  }
  return runs.length;
}
