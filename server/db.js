// Shared database layer — used by both the local Express server
// (server/index.js) and the Vercel serverless functions (/api/*.js),
// like the rest of server/*.js. Uses the
// standard `pg` driver over a normal Postgres connection string, so
// it works with any Postgres-compatible provider (Neon, Prisma
// Postgres, Supabase, RDS, …) — whichever one POSTGRES_URL points at.
import pg from "pg";
import { attachDatabasePool } from "@vercel/functions";
import crypto from "crypto";
import { CLIENT_COLUMNS, IMPORTED_CLIENTS } from "./clientImportData.js";
import { CONTACT_COLUMNS, IMPORTED_CONTACTS } from "./contactImportData.js";
import {
  LEAD_STATUSES,
  CLOSED_LEAD_STATUSES,
  REOPENED_LEAD_STATUSES,
  LEGACY_STATUS_FIELD_KEYS,
  normalizeLeadStatus,
  resolveLeadStatus,
  extractLegacyStatusFromFields,
} from "./leadStatus.js";

const { Pool } = pg;

function connectionString() {
  return process.env.POSTGRES_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL_NON_POOLING;
}

export function isDbConfigured() {
  return Boolean(connectionString());
}

let pool = null;
export function getPool() {
  if (!pool) {
    const cs = connectionString();
    if (!cs) {
      throw new Error(
        "No database connection string found. Set POSTGRES_URL (from your Vercel Postgres database) in .env."
      );
    }
    pool = new Pool({
      connectionString: cs,
      // Most hosted Postgres providers require SSL and present a cert
      // chain Node won't fully validate by default — this matches the
      // common Vercel + Postgres deployment pattern.
      ssl: cs.includes("sslmode=disable") ? false : { rejectUnauthorized: false },
      // Kept small deliberately — this app is 45+ separate /api/*.js
      // files, each its own serverless function with its own process
      // and its own Pool. Every one of those adds up against the
      // *database's* single shared connection limit, not just this
      // process's — a generous `max` here multiplies straight into
      // that shared ceiling once more than a couple of functions are
      // warm at once, which is exactly how "remaining connection
      // slots are reserved for roles with the SUPERUSER attribute"
      // showed up in production. Almost nothing in this file issues
      // more than one query concurrently per invocation anyway.
      max: 3,
      // Closes a connection this process isn't using instead of
      // holding it open indefinitely — matters because a frozen
      // serverless container doesn't run its own idle timers, so an
      // idle connection can otherwise sit open from one invocation to
      // the next for as long as the container happens to stay warm.
      idleTimeoutMillis: 5_000,
      // Fail fast and clearly if every slot really is taken, instead
      // of hanging until the platform's own request timeout does it
      // less clearly.
      connectionTimeoutMillis: 8_000,
    });
    // On Vercel, closes this instance's idle connections before it's
    // suspended — otherwise every paused instance keeps holding its
    // connections and the database runs out ("too many connections").
    // A no-op anywhere else (local server, the droplet's gateways).
    try {
      attachDatabasePool(pool);
    } catch {
      // older runtime — the idle timeout above still applies
    }
  }
  return pool;
}

// Matches Postgres' own "out of connections" family of errors —
// SQLSTATE 53300 ("too_many_connections", which is also what's behind
// the "remaining connection slots are reserved for roles with the
// SUPERUSER attribute" message), plus a couple of message-only
// variants some poolers/providers raise instead of a proper code.
// This always fails *before* any SQL runs (Postgres rejects the new
// connection outright), so retrying is safe — there's no risk of a
// write applying twice.
function isConnectionExhaustedError(err) {
  if (err?.code === "53300") return true;
  const msg = String(err?.message || "");
  return /remaining connection slots|too many (clients|connections)/i.test(msg);
}

// Out of connections: wait and try again (0.25s, 0.5s, 1s, 2s, with a
// little jitter so many requests don't retry in lockstep) — usually a
// connection frees up within a second or two. Still full after that:
// a plain-English error instead of Postgres' own message.
const CONNECTION_RETRIES = 4;
async function query(text, params = [], attempt = 0) {
  try {
    const { rows } = await getPool().query(text, params);
    return rows;
  } catch (err) {
    if (isConnectionExhaustedError(err)) {
      if (attempt < CONNECTION_RETRIES) {
        const wait = 250 * 2 ** attempt + Math.random() * 150;
        await new Promise((resolve) => setTimeout(resolve, wait));
        return query(text, params, attempt + 1);
      }
      throw Object.assign(new Error("The database is busy right now — please try again in a moment."), {
        status: 503,
        dbUnavailable: true,
        cause: err,
      });
    }
    throw err;
  }
}

// Runs `fn` over `items` with at most `limit` in flight at once —
// used by /api/sms-bulk-send so a large selection doesn't fire
// hundreds of SMS sends simultaneously, while still going faster
// than one-at-a-time. Order of the returned results matches `items`;
// one item's rejection doesn't stop the others (callers pass an `fn`
// that catches its own errors into the result instead of throwing).
export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Idempotent — safe to call on every request. Creates the schema on
// first use so there's no separate manual migration step.
// For the public booking endpoints, which only read tables that exist
// on any set-up database: run straight away, skipping ensureSchema's
// ~30 sequential round trips on every cold start. If a table or column
// really is missing (a brand-new database, or a migration this process
// hasn't run yet), run ensureSchema once and retry.
export async function withSchemaRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err?.code !== "42P01" && err?.code !== "42703") throw err;
    await ensureSchema();
    return fn();
  }
}

let schemaReady = null;
export async function ensureSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = (async () => {
    // The full migration chain below is ~100 sequential round trips —
    // fine to pay once, expensive to repeat on every cold serverless
    // container. This app is 45+ separate /api/*.js functions, each
    // its own process with its own in-memory `schemaReady` — so
    // "once per warm process" still means paying this chain on every
    // fresh cold start, of which there are many under real traffic.
    // A cold start stuck making ~100 round trips (each holding its
    // connection open the whole time) piling up concurrently across
    // several functions is exactly the kind of thing that occasionally
    // exhausted the database's connection limit ("remaining connection
    // slots are reserved for roles with the SUPERUSER attribute" —
    // seen in production on the Multi Line dialler, whose 400ms status
    // poll keeps its own function's containers churning fastest).
    // Skipping straight past the whole chain once it's already been
    // run turns the overwhelming majority of real invocations —
    // schema already migrated — into a single lightweight check
    // instead. This used to check only for tag_folders (the table
    // that was last in this chain when the fast path was written) —
    // that's exactly what broke production: video_conference_link and
    // ai_voice_settings were both added *after* tag_folders had
    // already shipped to prod (via a branch merge that put them
    // earlier in this file than tag_folders, not later — file order
    // here reflects how branches got merged, not deployment history),
    // so a database that already had tag_folders skipped the whole
    // chain and never picked up either one, surfacing later as
    // "column video_conference_link does not exist" on an unrelated
    // action (picking a Google sub-calendar). A single table's
    // existence can NEVER safely stand in for "the whole chain has
    // run" in this codebase, because merges routinely land new
    // migrations ahead of older ones in file order. Check the actual
    // newest additions instead — whoever adds the NEXT table/column
    // below must add its own check here too (AND it in), or the same
    // class of bug repeats.
    const [{ exists }] = await query(`
      SELECT to_regclass('public.tag_folders') IS NOT NULL
        AND to_regclass('public.contact_tabs') IS NOT NULL
        AND to_regclass('public.ai_voice_settings') IS NOT NULL
        AND to_regclass('public.tag_booking_links') IS NOT NULL
        AND to_regclass('public.csm_entries') IS NOT NULL
        AND to_regclass('public.csm_files') IS NOT NULL
        AND to_regclass('public.csm_seen') IS NOT NULL
        AND to_regclass('public.csm_mentions') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'csm_entries' AND column_name = 'wa_id'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'csm_clients' AND column_name = 'ad_account_url'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'csm_clients' AND column_name = 'ad_account_rule'
        )
        AND to_regclass('public.csm_ad_leads') IS NOT NULL
        AND to_regclass('public.memo_messages') IS NOT NULL
        AND to_regclass('public.memo_files') IS NOT NULL
        AND to_regclass('public.memo_seen') IS NOT NULL
        AND to_regclass('public.proposals') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'proposals' AND column_name = 'includes_email'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'proposals' AND column_name = 'includes_videography'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'proposals' AND column_name = 'video_session_length'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'memo_messages' AND column_name = 'via'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'messages' AND column_name = 'recording_sid'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'calendars' AND column_name = 'video_conference_link'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'automation_runs' AND column_name = 'step_log'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'calendars' AND column_name = 'meta_pixel_id'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'users' AND column_name = 'allowed_tabs'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'users' AND column_name = 'see_all_contacts'
        ) AS exists
    `);
    if (!exists) {
    await query(`
      CREATE TABLE IF NOT EXISTS clients (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        industry TEXT,
        leads INTEGER DEFAULT 0,
        ads_live BOOLEAN DEFAULT false,
        script TEXT,
        script_steps JSONB DEFAULT '[]',
        fields JSONB DEFAULT '{}'
      )
    `);
    // Table already existed before `fields` was added — safe no-op if
    // it's already there.
    await query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS fields JSONB DEFAULT '{}'`);
    // Superseded by tag_webhooks (below) — a per-client token doesn't
    // match how tags are actually named, so this is dropped rather
    // than kept around unused.
    await query(`ALTER TABLE clients DROP COLUMN IF EXISTS webhook_token`);
    await query(`
      CREATE TABLE IF NOT EXISTS client_columns (
        id SERIAL PRIMARY KEY,
        key TEXT UNIQUE NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL,
        options JSONB DEFAULT '[]',
        position INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS contacts (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT,
        phone TEXT NOT NULL,
        client TEXT,
        status TEXT DEFAULT 'New Lead',
        last_contact TEXT,
        notes TEXT,
        fields JSONB DEFAULT '{}',
        lead_date TEXT,
        tag TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Table already existed before these were added — safe no-op once
    // they're there. lead_date is the original date the lead came in
    // (e.g. from an imported sheet), separate from last_contact which
    // tracks outreach. tag is the free-text label shown in the
    // Contacts secondary sidebar — for imported leads, the name of the
    // sheet tab/client they came from.
    await query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS fields JSONB DEFAULT '{}'`);
    await query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS lead_date TEXT`);
    await query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS tag TEXT`);
    await query(`
      CREATE TABLE IF NOT EXISTS contact_columns (
        id SERIAL PRIMARY KEY,
        key TEXT UNIQUE NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL,
        options JSONB DEFAULT '[]',
        position INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS conversations (
        id SERIAL PRIMARY KEY,
        lead_id INTEGER,
        name TEXT NOT NULL,
        preview TEXT,
        time_label TEXT,
        unread BOOLEAN DEFAULT false,
        updated_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS messages (
        id SERIAL PRIMARY KEY,
        conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE,
        type TEXT DEFAULT 'text',
        text TEXT,
        time_label TEXT,
        outgoing BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS dial_lists (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        lead_ids JSONB DEFAULT '[]',
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS called_leads (
        lead_id INTEGER PRIMARY KEY
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS call_log (
        id SERIAL PRIMARY KEY,
        lead_id INTEGER,
        name TEXT,
        phone TEXT,
        client TEXT,
        status TEXT,
        notes TEXT,
        called_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Added for the Reports tab — who placed the call, how long it
    // lasted, and the lead's tag at call time. user_id is TEXT (not
    // INTEGER) because API-key callers resolve to a synthetic id like
    // "api-key:3" rather than a row in `users`.
    await query(`ALTER TABLE call_log ADD COLUMN IF NOT EXISTS user_id TEXT`);
    await query(`ALTER TABLE call_log ADD COLUMN IF NOT EXISTS user_name TEXT`);
    await query(`ALTER TABLE call_log ADD COLUMN IF NOT EXISTS duration_seconds INTEGER`);
    await query(`ALTER TABLE call_log ADD COLUMN IF NOT EXISTS tag TEXT`);
    await query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Role hierarchy: owner > super_admin > admin > client. "client" is
    // scoped to a set of lead tags (allowed_tags) — everywhere the app
    // reads contacts/conversations/calls, a client-role caller only
    // ever gets rows whose tag is in that list. The other three roles
    // all see every tab and every lead; they differ only in whether
    // they can manage other users (see server/auth.js).
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'admin'`);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_tags JSONB DEFAULT '[]'`);
    // Where the Automations "Send SMS to user" step texts this team
    // member (e.g. "you've got a new booking"). Free text as typed in
    // Settings → Users; normalised (04… → +614…) only at send time.
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`);
    // Per-user access, set in Settings → Access. allowed_tabs NULL = the
    // role's default tabs; see_all_contacts NULL = the role's default
    // (staff see everything, clients only their allowed_tags).
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_tabs JSONB`);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS see_all_contacts BOOLEAN`);
    // Client self-signup links (see createPortalInvite/claimPortalInvite
    // below) — there's no email infrastructure to send a per-person
    // portal invite, so an admin generates one of these scoped to a set
    // of tags instead, and whoever holds the link picks their own
    // email/password. Reusable (not one-time) so a single link can
    // onboard everyone at a client; revoked_at is how an admin retires
    // one instead of deleting it, keeping its claim history around.
    await query(`
      CREATE TABLE IF NOT EXISTS portal_invites (
        id SERIAL PRIMARY KEY,
        token TEXT UNIQUE NOT NULL,
        tags JSONB DEFAULT '[]',
        created_by INTEGER,
        created_at TIMESTAMPTZ DEFAULT now(),
        revoked_at TIMESTAMPTZ,
        claim_count INTEGER DEFAULT 0,
        last_claimed_at TIMESTAMPTZ
      )
    `);
    // Single global credential (see getApiKey/regenerateApiKey below) —
    // used both as the Bearer/X-Api-Key for programmatic CRM access
    // and as the ?token= on the public /api/lead-webhook endpoint,
    // replacing what used to be a list of keys plus a separate
    // per-tag webhook token. The table can still only ever hold at
    // most one row; kept as a table rather than a single settings row
    // so the existing hash-lookup/last-used-at plumbing didn't need
    // to change shape.
    await query(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id SERIAL PRIMARY KEY,
        label TEXT NOT NULL,
        key_hash TEXT UNIQUE NOT NULL,
        key_prefix TEXT NOT NULL,
        created_by INTEGER,
        created_at TIMESTAMPTZ DEFAULT now(),
        last_used_at TIMESTAMPTZ
      )
    `);
    // raw_key holds the key in the clear so Settings can always show
    // it (not just once at creation) — needed now that it's also the
    // webhook URL's token, which has to stay copyable indefinitely.
    // Any key created before this column existed only ever had its
    // hash stored and can't be recovered for display, so it's cleared
    // out here — a one-time, self-limiting cleanup (nothing matches
    // once every row has a raw_key) that leaves the account with no
    // key until someone generates the new single one from Settings.
    await query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS raw_key TEXT`);
    await query(`DELETE FROM api_keys WHERE raw_key IS NULL`);
    // ---------- Multi-line dialling (legacy) ----------
    // From the old Twilio conference-based Multi Line; no longer written
    // (the voice gateway handles Multi Line now). Kept so past rows and
    // the schema stay intact.
    // One batch per "dial N leads at once" attempt. winner_call_sid is
    // claimed atomically (first call to answer wins — see
    // claimMultilineWinner below) and is how every other leg in the
    // batch gets identified as a loser and hung up.
    await query(`
      CREATE TABLE IF NOT EXISTS multiline_batches (
        id SERIAL PRIMARY KEY,
        conference_name TEXT UNIQUE NOT NULL,
        created_by TEXT,
        winner_call_sid TEXT,
        winner_lead_id INTEGER,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // One row per lead dialled as part of a batch. call_sid starts
    // null (assigned right after the provider accepted the call
    // request) so a row can be inserted — and its id embedded in that
    // call's own TwiML/status-callback URLs — before the SID exists.
    await query(`
      CREATE TABLE IF NOT EXISTS multiline_batch_calls (
        id SERIAL PRIMARY KEY,
        batch_id INTEGER REFERENCES multiline_batches(id) ON DELETE CASCADE,
        lead_id INTEGER,
        name TEXT,
        phone TEXT,
        call_sid TEXT,
        status TEXT DEFAULT 'placed',
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Added after the table first shipped — which caller ID each leg
    // was dialled from, shown per-line on the Multi Line tab.
    await query(`ALTER TABLE multiline_batch_calls ADD COLUMN IF NOT EXISTS from_number TEXT`);
    // Why a leg never made it out (the provider rejected the call itself).
    await query(`ALTER TABLE multiline_batch_calls ADD COLUMN IF NOT EXISTS error_message TEXT`);
    // ---------- Soundboard (quick-play clips for a live call) ----------
    // Short pre-recorded clips a rep can fire off mid-call — e.g. a
    // canned response to a phone's call-screening prompt ("please
    // state your name and reason for calling") — see
    // src/lib/soundboardProcessor.js for how it actually gets mixed
    // into the live call's outgoing audio. audio_data is base64 —
    // clips are short (capped client-side), so this stays small.
    await query(`
      CREATE TABLE IF NOT EXISTS soundboard_clips (
        id SERIAL PRIMARY KEY,
        label TEXT NOT NULL,
        audio_data TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        created_by TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // ---------- AI Voice tab settings ----------
    // Single global row (see getAiVoiceSettings/updateAiVoiceSettings
    // below) — lets the AI Voice tab's own Settings panel hold the
    // Anthropic/Deepgram/ElevenLabs API keys instead of requiring a
    // .env edit + redeploy. Stored in the clear, same as
    // api_keys.raw_key and calendars.google_access_token above —
    // there's no separate secrets store in this app. Any of these
    // that's left blank here still falls back to the matching env var
    // — see server/aiVoiceCore.js's resolveAiVoiceEnv.
    await query(`
      CREATE TABLE IF NOT EXISTS ai_voice_settings (
        id SERIAL PRIMARY KEY,
        anthropic_api_key TEXT,
        deepgram_api_key TEXT,
        elevenlabs_api_key TEXT,
        elevenlabs_voice_id TEXT,
        system_prompt TEXT,
        updated_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // ---------- Calendars (Google-connected booking calendars) ----------
    // One row per bookable calendar (a rep/team can have more than
    // one, e.g. "Sales call" vs "Onboarding call"). `availability` is
    // a per-weekday map of time ranges in the calendar's own
    // `timezone`, e.g. {"mon":[{"start":"09:00","end":"17:00"}]} — see
    // server/calendarAvailability.js for how it's turned into actual
    // bookable slots. The google_* columns hold the OAuth tokens for
    // whichever Google account was connected via "Integrate with
    // Google" (see server/googleCalendar.js) — stored in the clear,
    // same as api_keys.raw_key above; there's no separate secrets
    // store in this app.
    await query(`
      CREATE TABLE IF NOT EXISTS calendars (
        id SERIAL PRIMARY KEY,
        owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        slug TEXT UNIQUE NOT NULL,
        description TEXT,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        event_length_minutes INTEGER NOT NULL DEFAULT 30,
        buffer_minutes INTEGER NOT NULL DEFAULT 0,
        min_notice_hours INTEGER NOT NULL DEFAULT 4,
        booking_window_days INTEGER NOT NULL DEFAULT 30,
        max_bookings_per_day INTEGER,
        availability JSONB NOT NULL DEFAULT '{}',
        google_connected BOOLEAN NOT NULL DEFAULT false,
        google_email TEXT,
        google_access_token TEXT,
        google_refresh_token TEXT,
        google_token_expiry TIMESTAMPTZ,
        active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Which calendar on the connected Google account events get
    // created on/checked for conflicts against — added after the
    // table first shipped (was hardcoded to "primary"), so existing
    // rows default to the same behavior they already had.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS google_calendar_id TEXT NOT NULL DEFAULT 'primary'`);
    // A video-call link (Zoom, Meet, whatever) for this calendar's
    // bookings. When set, api/calendar-book.js appends it in brackets
    // after the booker's name in the Google event title and sets it as
    // the event's location — there's no per-booking way to override it.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS video_conference_link TEXT`);
    // Meta (Facebook) Pixel ID for this calendar's public booking page.
    // When set, src/BookingWidget.jsx loads the pixel and fires a
    // standard "Schedule" event once a booking is confirmed.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS meta_pixel_id TEXT`);
    // One row per booked slot on a calendar. booker_timezone is the
    // timezone the visitor had selected in the widget at booking time
    // (purely for display in the confirmation email/SMS — start_time/
    // end_time are always stored in UTC). cancel_token is a bearer
    // token embedded in the confirmation email's cancel link, so a
    // booker can cancel without an account. The partial unique index
    // below is what actually prevents double-booking under a race —
    // the availability check alone is a best-effort filter, not a
    // guarantee, once two people can hit "book" on the same slot at
    // the same moment.
    await query(`
      CREATE TABLE IF NOT EXISTS calendar_bookings (
        id SERIAL PRIMARY KEY,
        calendar_id INTEGER REFERENCES calendars(id) ON DELETE CASCADE,
        contact_name TEXT NOT NULL,
        contact_email TEXT,
        contact_phone TEXT,
        notes TEXT,
        start_time TIMESTAMPTZ NOT NULL,
        end_time TIMESTAMPTZ NOT NULL,
        booker_timezone TEXT,
        status TEXT NOT NULL DEFAULT 'confirmed',
        google_event_id TEXT,
        cancel_token TEXT UNIQUE,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // ---------- Automations ----------
    // One trigger + an ordered list of actions, same linear shape as
    // GoHighLevel's workflow builder (no branching in this first
    // version). trigger_type is nullable — a freshly-created
    // automation starts unconfigured until its builder is filled in
    // and saved (see server/automations.js for how trigger_config and
    // actions are actually interpreted).
    await query(`
      CREATE TABLE IF NOT EXISTS automations (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        trigger_type TEXT,
        trigger_config JSONB NOT NULL DEFAULT '{}',
        actions JSONB NOT NULL DEFAULT '[]',
        active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // One row per in-progress (or finished) firing of an automation.
    // Exists because "wait" steps mean an automation can't just run
    // start-to-finish inside the request that triggered it — a
    // serverless function doesn't live long enough to sleep for hours
    // or days. Instead each firing is a durable row: `context` is a
    // snapshot of the trigger's data (contact, calendar, appointment
    // time, …) taken once at trigger time, `next_step_index` is how
    // far through the automation's `actions` array it's gotten, and
    // `run_at` is when it's next due to be advanced — either "now"
    // (nothing to wait on) or the target time a "wait" step computed.
    // See server/automations.js for how a run is actually advanced,
    // and api/automations-process-runs.js for what moves it forward
    // once its wait is up.
    await query(`
      CREATE TABLE IF NOT EXISTS automation_runs (
        id SERIAL PRIMARY KEY,
        automation_id INTEGER REFERENCES automations(id) ON DELETE CASCADE,
        context JSONB NOT NULL DEFAULT '{}',
        next_step_index INTEGER NOT NULL DEFAULT 0,
        run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Bumped every time a run is claimed or advanced — lets a stuck
    // 'processing' row (advanceAutomationRun crashed in a way that
    // somehow still escaped its own catch-all) be told apart from one
    // genuinely mid-flight, by how long ago it last moved rather than
    // by created_at (which for a run that already went through one or
    // more "wait" cycles reflects the original trigger time, not the
    // current step). See reapStuckAutomationRuns below.
    await query(`ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now()`);
    // One entry per message a run sends (or fails/skips) — who it went
    // to, the exact text, the outcome and when — for the builder's Recent
    // activity. Appended by appendAutomationRunStep below.
    await query(`ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS step_log JSONB NOT NULL DEFAULT '[]'`);
    // cancelCalendarBooking stops a booking's still-pending
    // "Booking Created" runs by context->>'bookingId' — this keeps that
    // lookup off a full scan of every run ever recorded.
    await query(
      `CREATE INDEX IF NOT EXISTS automation_runs_pending_booking_idx
       ON automation_runs ((context->>'bookingId')) WHERE status = 'pending'`
    );
    // ---------- Tag folders ----------
    // Purely organizational — a tag is still just free text on a
    // contact (see contacts.tag), never owned by a folder at the
    // model level. A folder is just a name + the list of tag strings
    // it groups in the Contacts sidebar; a tag not listed in any
    // folder's tag_names still shows up ungrouped, exactly as it
    // always has.
    await query(`
      CREATE TABLE IF NOT EXISTS tag_folders (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        tag_names JSONB NOT NULL DEFAULT '[]',
        position INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // A booking link per tag — shown on the dialler hotseat/wrap-up
    // for whichever tag the live lead carries (see Settings → "Booking
    // links by tag"). Keyed by the free-text tag string itself, same
    // as tag_folders.tag_names, since tags have no table of their own.
    // Contacts tabs added ahead of their first lead. A tab otherwise
    // only exists while some lead carries that tag; this keeps a new
    // client's tab in the sidebar (empty) until leads are synced in.
    await query(`
      CREATE TABLE IF NOT EXISTS contact_tabs (
        name TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS tag_booking_links (
        tag_name TEXT PRIMARY KEY,
        booking_link TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Call recordings — a message of type 'recording' carries the id of
    // the recording its player streams: "sip-…" (voice gateway) or an
    // older "RE…" Twilio id (see api/recording-audio.js). Null on every
    // other message type.
    await query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS recording_sid TEXT`);
    // ---------- CSM (client success) tab ----------
    // One row per client being looked after, with the current
    // retention confidence (0.1–1.0) and mood; csm_entries is that
    // client's timeline — comments, plus a line for every confidence /
    // mood change so the history of both is kept.
    await query(`
      CREATE TABLE IF NOT EXISTS csm_clients (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        confidence NUMERIC(2,1),
        mood TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS csm_entries (
        id SERIAL PRIMARY KEY,
        client_id INTEGER NOT NULL REFERENCES csm_clients(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'comment',
        text TEXT,
        value TEXT,
        author TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS csm_entries_client_idx ON csm_entries (client_id, created_at)`);
    // Files and pictures attached to a CSM comment, stored in the
    // database (kept small: pictures are shrunk in the browser first,
    // and each file is capped — see api/csm.js).
    await query(`
      CREATE TABLE IF NOT EXISTS csm_files (
        id SERIAL PRIMARY KEY,
        entry_id INTEGER NOT NULL REFERENCES csm_entries(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        data BYTEA NOT NULL,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS csm_files_entry_idx ON csm_files (entry_id)`);
    // WhatsApp: the chat/group a CSM client is linked to, and each
    // synced message's WhatsApp id so it's only ever stored once per
    // client (see server/whatsapp/).
    await query(`ALTER TABLE csm_clients ADD COLUMN IF NOT EXISTS whatsapp_chat_id TEXT`);
    await query(`ALTER TABLE csm_clients ADD COLUMN IF NOT EXISTS whatsapp_chat_name TEXT`);
    // The client's Meta ad account (a link to it in Ads Manager). NULL =
    // never set; '' = deliberately cleared (so the pre-fill below never
    // puts it back).
    await query(`ALTER TABLE csm_clients ADD COLUMN IF NOT EXISTS ad_account_url TEXT`);
    // Which campaigns count towards the client's leads: those whose name
    // contains this (the tracker's AD ACCOUNT RULES, e.g. "S.IO"). NULL
    // = never set, '' = every campaign.
    await query(`ALTER TABLE csm_clients ADD COLUMN IF NOT EXISTS ad_account_rule TEXT`);
    // Last 30 days of leads per client from Meta, cached for a while so
    // opening clients doesn't hit Meta every time.
    await query(`
      CREATE TABLE IF NOT EXISTS csm_ad_leads (
        client_id INTEGER PRIMARY KEY REFERENCES csm_clients(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        keyword TEXT NOT NULL DEFAULT '',
        days JSONB NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await query(`ALTER TABLE csm_entries ADD COLUMN IF NOT EXISTS wa_id TEXT`);
    await query(
      `CREATE UNIQUE INDEX IF NOT EXISTS csm_entries_wa_idx ON csm_entries (client_id, wa_id) WHERE wa_id IS NOT NULL`
    );
    // When each user last opened each CSM client — drives the unread
    // WhatsApp counts (CSM tab bell, per-client badges). Replaces
    // csm_reads, which marked everything read on a user's first check.
    await query(`DROP TABLE IF EXISTS csm_reads`);
    await query(`
      CREATE TABLE IF NOT EXISTS csm_seen (
        user_id INTEGER NOT NULL,
        client_id INTEGER NOT NULL REFERENCES csm_clients(id) ON DELETE CASCADE,
        last_read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, client_id)
      )
    `);
    // Inbox / Memo tab: chats between team members (never clients).
    // conv_key is "team" (everyone) or "dm:<lower id>:<higher id>".
    await query(`
      CREATE TABLE IF NOT EXISTS memo_messages (
        id SERIAL PRIMARY KEY,
        conv_key TEXT NOT NULL,
        sender_id INTEGER NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS memo_messages_conv_idx ON memo_messages (conv_key, id)`);
    // "api" when sent through the API key on the owner's behalf.
    await query(`ALTER TABLE memo_messages ADD COLUMN IF NOT EXISTS via TEXT`);
    await query(`
      CREATE TABLE IF NOT EXISTS memo_files (
        id SERIAL PRIMARY KEY,
        message_id INTEGER NOT NULL REFERENCES memo_messages(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        data BYTEA NOT NULL
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS memo_files_message_idx ON memo_files (message_id)`);
    await query(`
      CREATE TABLE IF NOT EXISTS memo_seen (
        user_id INTEGER NOT NULL,
        conv_key TEXT NOT NULL,
        last_read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, conv_key)
      )
    `);
    // @mentions in CSM comments: one row per person tagged, until they
    // open that client (the blue bell).
    await query(`
      CREATE TABLE IF NOT EXISTS csm_mentions (
        id SERIAL PRIMARY KEY,
        entry_id INTEGER NOT NULL REFERENCES csm_entries(id) ON DELETE CASCADE,
        client_id INTEGER NOT NULL REFERENCES csm_clients(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (entry_id, user_id)
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS csm_mentions_unread_idx ON csm_mentions (user_id) WHERE read_at IS NULL`);
    // Proposals tab: one row per proposal sent to a lead. `token` is the
    // secret in its public signing link (/proposal/<token>); status goes
    // pending → signed (the lead signs) → finished (an admin closes it).
    await query(`
      CREATE TABLE IF NOT EXISTS proposals (
        id SERIAL PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        client_name TEXT NOT NULL DEFAULT '',
        company TEXT NOT NULL DEFAULT '',
        amount TEXT NOT NULL DEFAULT '',
        period INTEGER NOT NULL DEFAULT 3,
        status TEXT NOT NULL DEFAULT 'pending',
        signature_image TEXT,
        signed_date TEXT,
        signed_at TIMESTAMPTZ,
        signer_ip TEXT,
        created_by INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    // Optional per-proposal pricing. Null pay_in_full keeps the template's
    // $6,000 initial payment; includes_email false keeps email at $500/month.
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS pay_in_full TEXT`);
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS includes_email BOOLEAN NOT NULL DEFAULT false`);
    // The starting client list — only into an empty table, so a client
    // removed later doesn't come back.
    await query(
      `INSERT INTO csm_clients (name)
       SELECT unnest($1::text[]) WHERE NOT EXISTS (SELECT 1 FROM csm_clients)
       ON CONFLICT (name) DO NOTHING`,
      [CSM_SEED_CLIENTS]
    );
    // Ad account links from the team's raw data tracker, matched by
    // client or company name — only for clients that don't have one yet.
    for (const [names, url, rule = ""] of CSM_AD_ACCOUNTS) {
      const lowered = names.map((n) => n.toLowerCase());
      await query(
        `UPDATE csm_clients SET ad_account_url = $2 WHERE ad_account_url IS NULL AND lower(name) = ANY($1::text[])`,
        [lowered, url]
      );
      await query(
        `UPDATE csm_clients SET ad_account_rule = $2 WHERE ad_account_rule IS NULL AND lower(name) = ANY($1::text[])`,
        [lowered, rule]
      );
    }
    }
    // Linda Duong, 4 Dec 2026. Outside the fast path so a database that
    // already has every column still picks this up. Her pending quotes go
    // back to the normal program: $2,500 a month, no email marketing, and
    // the template's own pay-in-full figure. A signed proposal is left as
    // agreed, and this stops matching once the row is updated.
    await query(
      `UPDATE proposals
          SET amount = '2500', includes_email = false, pay_in_full = NULL, updated_at = now()
        WHERE status = 'pending'
          AND lower(btrim(client_name)) = 'linda duong'
          AND (
            (amount = '3000' AND includes_email = true AND pay_in_full = '6500')
            OR (amount = '2500' AND includes_email = false AND pay_in_full = '6500')
          )`
    );
    // Deliberately OUTSIDE the fast path above: a production database
    // that already has every table still needs these once, and they're
    // cheap no-ops afterwards (ADD COLUMN IF NOT EXISTS + one count).
    // closer_notes / deal_outcome are the closer's side of a lead —
    // shown on the kanban card — separate from the setter's pipeline
    // `status`, which is deliberately limited to four values.
    // users.phone ("Send SMS to user") also lives in the chain above,
    // which a fully set-up production database skips — so saving a user
    // failed with "column phone does not exist".
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`);
    // The name an automation's emails are sent from (blank = the CRM's
    // default sender name). Same always-run spot so production gets it.
    await query(`ALTER TABLE automations ADD COLUMN IF NOT EXISTS from_name TEXT`);
    // The call's SIP recording (manual dials and inbound calls), so the
    // Log tab can play it — including calls to numbers with no contact.
    await query(`ALTER TABLE call_log ADD COLUMN IF NOT EXISTS recording_sid TEXT`);
    // Booked / Not Interested leads someone put into a Powerlist on
    // purpose: these stay in the list and get dialled (see SimpleCRM).
    await query(`ALTER TABLE dial_lists ADD COLUMN IF NOT EXISTS keep_closed_ids JSONB NOT NULL DEFAULT '[]'`);
    // Proposal template: 'standard' or 'videography' (see ProposalDocument).
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS template TEXT NOT NULL DEFAULT 'standard'`);
    // Optional booking guarantee: average qualified bookings per month (null = none).
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS guarantee_bookings INTEGER`);
    // Standard template + videography: the monthly option's videography fee.
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS videography_fee TEXT`);
    // "Pricing Tiers" template: [{ months, price }] and a special-offer note.
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS tiers JSONB`);
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS offer_note TEXT`);
    // Prices on the proposal include GST ("…, including GST").
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS gst_included BOOLEAN NOT NULL DEFAULT false`);
    // "Pricing Tiers" with quarterly videography included in the upfront prices.
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS includes_videography BOOLEAN NOT NULL DEFAULT false`);
    // How long each quarterly videography session runs, as worded on the
    // proposal. Added (and filled in for proposals not yet signed) only
    // the first time: a signed proposal keeps the wording it was signed
    // with, and every new proposal gets this by default.
    {
      const [{ has }] = await query(
        `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                         WHERE table_name = 'proposals' AND column_name = 'video_session_length') AS has`
      );
      if (!has) {
        await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS video_session_length TEXT`);
        await query(`UPDATE proposals SET video_session_length = $1 WHERE status = 'pending'`, [VIDEO_SESSION_LENGTH]);
      }
      await query(`ALTER TABLE proposals ALTER COLUMN video_session_length SET DEFAULT '${VIDEO_SESSION_LENGTH.replace(/'/g, "''")}'`);
    }
    // Expected booked calls per month shown on the proposal (e.g. "10-40").
    await query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS expected_bookings TEXT`);
    // One confirmed booking per calendar per start time — except a
    // staff override that deliberately shares a slot (allow_overlap).
    // Replaces the older calendar_bookings_no_double_book index, which
    // had no exception.
    await query(`ALTER TABLE calendar_bookings ADD COLUMN IF NOT EXISTS allow_overlap BOOLEAN NOT NULL DEFAULT false`);
    // Round-robin calendars (Calendar settings → Users): each user's
    // conflicts, booking calendar and hours, and who each booking went to.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS hosts JSONB NOT NULL DEFAULT '[]'`);
    await query(`ALTER TABLE calendar_bookings ADD COLUMN IF NOT EXISTS host_id TEXT`);
    await query(`ALTER TABLE calendar_bookings ADD COLUMN IF NOT EXISTS host_name TEXT`);
    // One booking per slot per user: on a round-robin calendar two users
    // can each have a call at the same time (host_id differs).
    await query(`
      CREATE UNIQUE INDEX IF NOT EXISTS calendar_bookings_no_double_book_v3
      ON calendar_bookings (calendar_id, start_time, (COALESCE(host_id, '')))
      WHERE status = 'confirmed' AND NOT allow_overlap
    `);
    await query(`DROP INDEX IF EXISTS calendar_bookings_no_double_book_v2`);
    await query(`DROP INDEX IF EXISTS calendar_bookings_no_double_book`);
    // Team-wide left-to-right order of the Contacts table's columns
    // (built-in keys like "__phone" plus criteria column keys). One row.
    await query(`CREATE TABLE IF NOT EXISTS contact_table_layout (id INTEGER PRIMARY KEY DEFAULT 1, column_order JSONB NOT NULL DEFAULT '[]', CHECK (id = 1))`);
    // Extra calendars a booking calendar checks for clashes, on top of
    // the Google/Outlook calendar it writes bookings to: more calendars
    // on the connected accounts (ids), and other CRM booking calendars
    // whose bookings should block its slots too.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS clash_google_calendar_ids JSONB NOT NULL DEFAULT '[]'`);
    // Booking rules → "Require attendance confirmation": the booking
    // page asks the booker to tick "Yes I keep my word…" before booking.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS require_attendance_confirm BOOLEAN NOT NULL DEFAULT false`);
    // Calendar settings → Location: zoom | gmeet | teams | phone (null = not shown).
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS meeting_location TEXT`);
    // Calendar settings → General → Host: who takes the calls, shown on
    // the booking page. host_photo is a small resized JPEG data URL.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS host_name TEXT`);
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS host_photo TEXT`);
    // Booking rules → "Send the lead a calendar invite": the Google /
    // Outlook event is created with the lead as a guest AND the provider
    // emails them the invite (and the cancellation, if it's cancelled).
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS send_calendar_invite BOOLEAN NOT NULL DEFAULT false`);
    // Booking rules → custom wording for the attendance-confirmation
    // warning; {time} = the call's time, date and timezone. null = default.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS attendance_confirm_text TEXT`);
    // Booking rules → untick "Show the meeting location note" to hide the
    // "This meeting is on Zoom…" box on the booking page.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS hide_location_note BOOLEAN NOT NULL DEFAULT false`);
    // Booking rules → untick "Require last name" to make it optional.
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS require_last_name BOOLEAN NOT NULL DEFAULT true`);
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS clash_outlook_calendar_ids JSONB NOT NULL DEFAULT '[]'`);
    await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS clash_crm_calendar_ids JSONB NOT NULL DEFAULT '[]'`);
    // Emails received through Resend (see api/email-inbound.js), shown
    // in Conversations → Email. tags = the tags of every contact whose
    // email matched the sender, so a client role sees only emails from
    // their own leads.
    await query(`
      CREATE TABLE IF NOT EXISTS inbound_emails (
        id SERIAL PRIMARY KEY,
        resend_id TEXT UNIQUE NOT NULL,
        from_email TEXT NOT NULL DEFAULT '',
        from_name TEXT NOT NULL DEFAULT '',
        to_emails JSONB NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL DEFAULT '',
        text_body TEXT NOT NULL DEFAULT '',
        html_body TEXT NOT NULL DEFAULT '',
        contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
        contact_name TEXT NOT NULL DEFAULT '',
        tags JSONB NOT NULL DEFAULT '[]',
        unread BOOLEAN NOT NULL DEFAULT true,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS inbound_emails_received ON inbound_emails (received_at DESC)`);
    // Emails sent from Conversations → Email live in the same table
    // (outgoing = true), so a contact's emails read as one list.
    // message_id is the email's Message-ID header, used to thread a
    // reply in the recipient's mail app.
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS outgoing BOOLEAN NOT NULL DEFAULT false`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS message_id TEXT NOT NULL DEFAULT ''`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS sent_by TEXT NOT NULL DEFAULT ''`);
    // Broadcast emails (Broadcast tab, see server/broadcasts.js). One
    // row per recipient so a send can resume where it stopped, and the
    // unsubscribe list every broadcast honours.
    await query(`
      CREATE TABLE IF NOT EXISTS email_unsubscribes (
        email TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS email_broadcasts (
        id SERIAL PRIMARY KEY,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        from_name TEXT NOT NULL DEFAULT '',
        from_email TEXT NOT NULL,
        audience JSONB NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'sending',
        total INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        finished_at TIMESTAMPTZ
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS email_broadcast_recipients (
        id SERIAL PRIMARY KEY,
        broadcast_id INTEGER NOT NULL REFERENCES email_broadcasts(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        contact_id INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT NOT NULL DEFAULT '',
        resend_id TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (broadcast_id, email)
      )
    `);
    await query(
      `CREATE INDEX IF NOT EXISTS email_broadcast_recipients_pending ON email_broadcast_recipients (broadcast_id, status)`
    );
    await query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS closer_notes TEXT`);
    await query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS deal_outcome TEXT DEFAULT 'Pending'`);
    // Calendars: which client_team users a calendar is assigned to
    // (owners/admins see every calendar regardless), an Outlook
    // connection alongside the Google one (same token shape — see
    // server/outlookCalendar.js; outlook_calendar_id NULL = the
    // account's default calendar), and the last error syncing a
    // booking out to Google/Outlook, so a failed sync shows up in
    // Calendar settings instead of only in server logs.
    await query(`
      ALTER TABLE calendars
        ADD COLUMN IF NOT EXISTS assigned_user_ids JSONB NOT NULL DEFAULT '[]',
        ADD COLUMN IF NOT EXISTS outlook_connected BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS outlook_email TEXT,
        ADD COLUMN IF NOT EXISTS outlook_access_token TEXT,
        ADD COLUMN IF NOT EXISTS outlook_refresh_token TEXT,
        ADD COLUMN IF NOT EXISTS outlook_token_expiry TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS outlook_calendar_id TEXT,
        ADD COLUMN IF NOT EXISTS sync_error TEXT,
        ADD COLUMN IF NOT EXISTS sync_error_at TIMESTAMPTZ
    `);
    await query(`
      ALTER TABLE calendar_bookings
        ADD COLUMN IF NOT EXISTS outlook_event_id TEXT,
        ADD COLUMN IF NOT EXISTS sync_error TEXT
    `);
    await migrateLegacyStageToStatus();
    // Whether a booking has been matched to its lead and marked Booked
    // (see markContactsBookedForBooking). Existing rows start false so
    // the sync below catches up everyone who booked before this shipped.
    await query(
      `ALTER TABLE calendar_bookings ADD COLUMN IF NOT EXISTS contacts_synced BOOLEAN NOT NULL DEFAULT false`
    );
    // Outside the fast path for the same reason — see its own comment.
    await ensurePatientReminderSchema();
    await ensureCalendarConnectionsSchema();
    // Never allowed to fail schema init — a booking it couldn't match
    // now is retried on the next cold start.
    await syncBookedContactsFromCalendarBookings().catch((err) =>
      console.error("[db] booking → contact sync failed", err)
    );
    await ensureTransferNumberColumn();
    // ---------- Archived tags ----------
    // Tags hidden from the Contacts sidebar's tag list (the contacts
    // themselves are untouched — archiving is purely a tidy-up of the
    // list, and can be undone from the "Archived" section).
    const [{ existed: archivedTagsExisted }] = await query(
      `SELECT to_regclass('archived_tags') IS NOT NULL AS existed`
    );
    await query(`
      CREATE TABLE IF NOT EXISTS archived_tags (
        tag TEXT PRIMARY KEY,
        archived_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // One-time: the first time this table is created, archive every
    // "56 - …" tag (the Solar Battery campaigns). Only on creation, so
    // un-archiving one of them later sticks.
    if (!archivedTagsExisted) {
      await query(
        `INSERT INTO archived_tags (tag)
         SELECT DISTINCT tag FROM contacts WHERE tag LIKE '56 -%'
         ON CONFLICT DO NOTHING`
      );
    }
    await seedIfEmpty();
    await ensureStageColumn();
    await seedUsersIfMissing();
    // Owner is pinned to specific emails rather than being a role
    // anyone can grant — self-healing here (after seeding, so it also
    // catches a brand-new database where a row didn't exist a moment
    // ago) means even a bad edit elsewhere can't strip it or hand it
    // to someone else.
    await query(`UPDATE users SET role = 'owner' WHERE email = ANY($1) AND role IS DISTINCT FROM 'owner'`, [
      OWNER_EMAILS,
    ]);
    // Former owners are set back to admin.
    await query(`UPDATE users SET role = 'admin' WHERE email = ANY($1) AND role = 'owner'`, [REMOVED_OWNER_EMAILS]);
    // Blocked accounts: a client with no tags (nothing visible even if a
    // check were ever missed).
    await query(
      `UPDATE users SET role = 'client', allowed_tags = '[]'::jsonb
        WHERE email = ANY($1) AND (role IS DISTINCT FROM 'client' OR allowed_tags IS DISTINCT FROM '[]'::jsonb)`,
      [BLOCKED_USER_EMAILS]
    );
  })().catch((err) => {
    schemaReady = null;
    throw err;
  });
  return schemaReady;
}

// The Stage dropdown on the wrap-up screen (Powerdialler + Multi Line)
// and the fixed Stage column on every leads list read their choices
// from the `stage` row of contact_columns — nothing in the app hard-
// codes them. Until now the only thing that ever *created* that row
// was the one-off "Import lead list" reset, so a deployment pointed
// at a fresh database (or one where the row had been deleted, emptied
// or retyped) had no outcomes to choose from at all — the wrap-up
// offered nothing but "—". Self-healed here on every cold start:
// - no `stage` row → insert it with the default option list;
// - a row whose option list is empty (or isn't a select) → restore
//   the defaults, plus whatever stage values are already sitting on
//   contacts so those stay selectable;
// - a row with options → left exactly as-is, so deliberate edits to
//   the list are never overwritten.
const DEFAULT_STAGE_COLUMN = CONTACT_COLUMNS.find((c) => c.key === "stage");

async function ensureStageColumn() {
  if (!DEFAULT_STAGE_COLUMN) return;
  const [existing] = await query("SELECT id, type, options FROM contact_columns WHERE key = 'stage'");
  const hasOptions = existing && existing.type === "select" && Array.isArray(existing.options) && existing.options.length > 0;
  if (hasOptions) return;

  const options = DEFAULT_STAGE_COLUMN.options.map((o) => ({ ...o }));
  const known = new Set(options.map((o) => o.value));
  const inUse = await query(
    `SELECT DISTINCT fields->>'stage' AS value FROM contacts
     WHERE COALESCE(fields->>'stage', '') <> ''
     ORDER BY 1`
  );
  for (const { value } of inUse) {
    if (known.has(value)) continue;
    known.add(value);
    options.push({ value, color: "gray" });
  }

  if (!existing) {
    // Position 0 matches where the import seed puts it; it's shown as
    // its own fixed column regardless, so the number only affects the
    // order it'd appear among the other custom columns.
    await query(
      "INSERT INTO contact_columns (key, label, type, options, position) VALUES ($1,$2,$3,$4,0) ON CONFLICT (key) DO NOTHING",
      [DEFAULT_STAGE_COLUMN.key, DEFAULT_STAGE_COLUMN.label, "select", JSON.stringify(options)]
    );
  } else {
    await query("UPDATE contact_columns SET type = 'select', options = $2 WHERE id = $1", [
      existing.id,
      JSON.stringify(options),
    ]);
  }
  console.log(`[db] ${existing ? "restored" : "created"} the Stage column with ${options.length} options`);
}

// Invite-only accounts: pre-seed the people allowed to ever log in,
// with no password set yet. Each one claims their account once via
// "set password" — anyone else's email just won't exist here, so
// there's no open self-registration. Roles for anyone invited this
// way default to 'admin' (see the users table's column default) —
// every OWNER_EMAILS row is corrected to 'owner' by the self-heal
// above regardless of what's written here.
// OWNER_EMAIL is the primary owner — who the API key speaks as in the
// Inbox. The business account (admin@scalbl.io, so it can always reach
// Settings → Team and set people to the Client role) is an owner with
// exactly the same permissions.
const OWNER_EMAIL = "henryfortunatow@gmail.com";
const OWNER_EMAILS = [OWNER_EMAIL, "admin@scalbl.io"];
// No longer owners: set to admin (see ensureSchema).
const REMOVED_OWNER_EMAILS = ["codyadrury90@gmail.com"];
// Cut off entirely: their account can't log in, a session they already
// have stops working (it's looked up by id on every request), they
// can't re-claim the account with "set password", and they're set to
// a client with no tags. The row is kept so history stays attributed.
const BLOCKED_USER_EMAILS = ["codyadrury90@gmail.com"];
const isBlockedUser = (row) => BLOCKED_USER_EMAILS.includes(String(row?.email || "").toLowerCase());
const INVITED_USERS = [
  { name: "Henry", email: "henryfortunatow@gmail.com" },
  { name: "Jem", email: "jem.scalbl@gmail.com" },
  { name: "Dave", email: "lorddave1513@gmail.com" },
  // Setter (admin, same as the other setters); sets his own password on first sign-in.
  { name: "Letuka", email: "letukateboho59@gmail.com" },
];

// Live transfer (see server/sip/gateway.js) pre-fills "who to
// transfer this lead to" from the lead's client — a plain text
// column on the Clients table, so it's set and edited exactly like
// any other client field rather than needing its own settings UI. A
// column, not a fixed table field, so the Clients tab shows it with
// zero special-casing. Idempotent; also re-run after a client-list
// import, which resets every column definition.
export const TRANSFER_NUMBER_COLUMN_KEY = "transfer_number";

async function ensureTransferNumberColumn() {
  // ON CONFLICT rather than a WHERE NOT EXISTS guard: several
  // serverless instances cold-start and run ensureSchema at the same
  // moment, and two of them racing past that guard is exactly what
  // produced a "duplicate key value violates unique constraint" on
  // every request (login included) the first time this shipped.
  await query(
    `INSERT INTO client_columns (key, label, type, options, position)
     SELECT $1, 'Transfer number', 'text', '[]'::jsonb, COALESCE(MAX(position), 0) + 1 FROM client_columns
     ON CONFLICT (key) DO NOTHING`,
    [TRANSFER_NUMBER_COLUMN_KEY]
  );
}

async function seedUsersIfMissing() {
  for (const u of INVITED_USERS) {
    await query("INSERT INTO users (name, email) VALUES ($1,$2) ON CONFLICT (email) DO NOTHING", [
      u.name,
      u.email,
    ]);
  }
}

// ---------- Seed data (same sample data the app shipped with) ----------
const SEED_CLIENTS = [
  {
    name: "Lux Solar",
    industry: "Solar",
    leads: 42,
    adsLive: true,
    script: "https://scripts.scalbl.io/lux-solar",
    scriptSteps: [
      "Introduce yourself and confirm you're calling about their battery rebate enquiry.",
      "Confirm they own the property and have north/west-facing roof space.",
      "Explain the current rebate amount and typical payback period.",
      "Offer a free site assessment and lock in a time.",
      "If hesitant, offer to send the rebate breakdown by email.",
    ],
  },
  {
    name: "Stoprent Properties",
    industry: "Property",
    leads: 31,
    adsLive: true,
    script: "https://scripts.scalbl.io/stoprent-properties",
    scriptSteps: [
      "Introduce yourself and confirm which listing they enquired about.",
      "Ask their preferred move-in date and household size.",
      "Confirm budget range and any must-have features.",
      "Offer an inspection time and confirm the best contact number.",
      "Send a calendar invite once a time is agreed.",
    ],
  },
  {
    name: "Silverloom Advisory",
    industry: "Finance",
    leads: 18,
    adsLive: true,
    script: "https://scripts.scalbl.io/silverloom-advisory",
    scriptSteps: [
      "Introduce yourself and confirm they requested a financial review.",
      "Ask what prompted the enquiry (super, investing, insurance, etc.).",
      "Briefly explain the free initial consultation and what it covers.",
      "Book a call with an advisor and confirm timezone.",
      "Note any sensitive details in Notes rather than over email.",
    ],
  },
  {
    name: "Lasertronics",
    industry: "Office Equipment",
    leads: 9,
    adsLive: false,
    script: "https://scripts.scalbl.io/lasertronics",
    scriptSteps: [
      "Introduce yourself and confirm the equipment they enquired about.",
      "Ask about current setup, page volume, and lease end date if any.",
      "Explain the current promo pricing and service inclusions.",
      "Offer to send a tailored quote by email.",
      "If no answer, leave a voicemail and log a follow-up for next week.",
    ],
  },
];

const SEED_CONTACTS = [
  {
    name: "Sarah Mitchell",
    email: "sarah.mitchell@gmail.com",
    phone: "0412 334 556",
    client: "Lux Solar",
    status: "New Lead",
    lastContact: "Today",
    notes: "Interested in the battery rebate, wants a quote by Friday.",
  },
  {
    name: "David Chen",
    email: "david.chen@outlook.com",
    phone: "0433 221 908",
    client: "Lux Solar",
    status: "New Lead",
    lastContact: "Yesterday",
    notes: "Asked to be called back after 5pm.",
  },
  {
    name: "Emma Taylor",
    email: "emma.taylor@bigpond.com",
    phone: "0401 887 234",
    client: "Stoprent Properties",
    status: "Booked",
    lastContact: "Mon",
    notes: "Confirmed inspection for Thursday 2pm.",
  },
  {
    name: "James Wilson",
    email: "james.wilson@yahoo.com",
    phone: "0455 112 763",
    client: "Silverloom Advisory",
    status: "New Lead",
    lastContact: "Today",
    notes: "Referred by an existing client, wants a callback.",
  },
  {
    name: "Priya Sharma",
    email: "priya.sharma@hotmail.com",
    phone: "0422 645 190",
    client: "Lasertronics",
    status: "No Answer",
    lastContact: "Tue",
    notes: "Left a voicemail, try again next week.",
  },
  {
    name: "Tom Nguyen",
    email: "tom.nguyen@gmail.com",
    phone: "0466 903 415",
    client: "Stoprent Properties",
    status: "New Lead",
    lastContact: "Today",
    notes: "Asking about deposit requirements.",
  },
];

async function seedIfEmpty() {
  const [{ count }] = await query("SELECT count(*)::int AS count FROM clients");
  if (count > 0) return;

  for (const c of SEED_CLIENTS) {
    await query(
      "INSERT INTO clients (name, industry, leads, ads_live, script, script_steps) VALUES ($1,$2,$3,$4,$5,$6)",
      [c.name, c.industry, c.leads, c.adsLive, c.script, JSON.stringify(c.scriptSteps)]
    );
  }

  for (const c of SEED_CONTACTS) {
    await query(
      "INSERT INTO contacts (name, email, phone, client, status, last_contact, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [c.name, c.email, c.phone, c.client, c.status, c.lastContact, c.notes]
    );
  }
  // Conversations are NOT seeded — they only appear once a real call
  // is logged, so the inbox starts empty rather than full of sample
  // chatter.
}

// ---------- Queries used by the API routes ----------

function clientFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    industry: r.industry,
    leads: r.leads,
    adsLive: r.ads_live,
    script: r.script,
    scriptSteps: r.script_steps || [],
    fields: r.fields || {},
  };
}

export async function getClients() {
  const rows = await query("SELECT * FROM clients ORDER BY id");
  return rows.map(clientFromRow);
}

export async function createClient(c) {
  const rows = await query(
    "INSERT INTO clients (name, industry, leads, ads_live, script, script_steps, fields) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
    [
      c.name,
      c.industry || null,
      c.leads || 0,
      c.adsLive || false,
      c.script || null,
      JSON.stringify(c.scriptSteps || []),
      JSON.stringify(c.fields || {}),
    ]
  );
  return clientFromRow(rows[0]);
}

// Patches a client's name and/or custom fields. `fields` is shallow-
// merged onto the existing JSONB blob so updating one cell doesn't
// clobber the others.
export async function updateClient(id, patch) {
  const rows = await query(
    `UPDATE clients SET
       name = COALESCE($2, name),
       fields = fields || $3::jsonb
     WHERE id = $1
     RETURNING *`,
    [id, patch.name ?? null, JSON.stringify(patch.fields || {})]
  );
  return rows[0] ? clientFromRow(rows[0]) : null;
}

export async function deleteClients(ids) {
  await query("DELETE FROM clients WHERE id = ANY($1::int[])", [ids]);
}

// ---------- Client table columns (dynamic schema) ----------

export async function getClientColumns() {
  const rows = await query("SELECT * FROM client_columns ORDER BY position, id");
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    label: r.label,
    type: r.type,
    options: r.options || [],
    position: r.position,
  }));
}

const COLUMN_TYPES = ["text", "long_text", "number", "currency", "url", "date", "select", "checkbox"];

function slugifyColumnKey(label) {
  return (
    label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || `field_${Date.now()}`
  );
}

export async function createClientColumn({ label, type, options }) {
  if (!COLUMN_TYPES.includes(type)) throw new Error(`Unknown column type: ${type}`);
  const key = slugifyColumnKey(label);
  const [{ next_position }] = await query(
    "SELECT COALESCE(MAX(position), 0) + 1 AS next_position FROM client_columns"
  );
  const rows = await query(
    "INSERT INTO client_columns (key, label, type, options, position) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    [key, label, type, JSON.stringify(options || []), next_position]
  );
  const r = rows[0];
  return { id: r.id, key: r.key, label: r.label, type: r.type, options: r.options || [], position: r.position };
}

export async function deleteClientColumn(id) {
  await query("DELETE FROM client_columns WHERE id = $1", [id]);
}

// Wipes existing clients + column definitions and replaces them with
// the real client-list data imported from the team's CSV. Safe to
// re-run — it's a full reset, not an incremental merge.
export async function importClientData() {
  await query("DELETE FROM clients");
  await query("DELETE FROM client_columns");
  for (let i = 0; i < CLIENT_COLUMNS.length; i++) {
    const c = CLIENT_COLUMNS[i];
    await query(
      "INSERT INTO client_columns (key, label, type, options, position) VALUES ($1,$2,$3,$4,$5)",
      [c.key, c.label, c.type, JSON.stringify(c.options || []), i]
    );
  }
  for (const c of IMPORTED_CLIENTS) {
    await query("INSERT INTO clients (name, fields) VALUES ($1,$2)", [c.name, JSON.stringify(c.fields || {})]);
  }
  await ensureTransferNumberColumn(); // the import wipes every column definition — put this one back
  return { clients: IMPORTED_CLIENTS.length, columns: CLIENT_COLUMNS.length };
}

// One-time fold of the legacy two-field pipeline state into the single
// `status` column. Runs on every schema init but is a no-op once the
// data is clean (one cheap count + one lookup), so it's safe to keep
// around. For each lead the imported STAGE custom column wins (it's
// where the dialler's wrap-up used to write), then the imported
// STATUS custom column, then whatever the fixed column already said;
// anything unrecognisable becomes New Lead. The legacy columns are
// then stripped from every row's `fields` and deleted from
// contact_columns so nothing can read or write them again.
async function migrateLegacyStageToStatus() {
  const dirtyWhere = `status IS NULL OR NOT (status = ANY($1::text[])) OR fields ?| $2::text[]`;
  const [{ n }] = await query(`SELECT count(*)::int AS n FROM contacts WHERE ${dirtyWhere}`, [
    LEAD_STATUSES,
    LEGACY_STATUS_FIELD_KEYS,
  ]);
  const legacyColumns = await query("SELECT key FROM contact_columns WHERE key = ANY($1::text[])", [
    LEGACY_STATUS_FIELD_KEYS,
  ]);
  if (!n && !legacyColumns.length) return;

  const rows = await query(`SELECT id, status, fields FROM contacts WHERE ${dirtyWhere}`, [
    LEAD_STATUSES,
    LEGACY_STATUS_FIELD_KEYS,
  ]);
  const tally = {};
  const BATCH = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const values = [];
    const params = [LEGACY_STATUS_FIELD_KEYS];
    for (const r of batch) {
      const f = r.fields || {};
      const status = resolveLeadStatus(f.stage, f.status, f.lead_status, f.outcome, r.status);
      tally[status] = (tally[status] || 0) + 1;
      params.push(r.id, status);
      values.push(`($${params.length - 1}::int, $${params.length}::text)`);
    }
    await query(
      `UPDATE contacts AS c SET status = v.status, fields = COALESCE(c.fields, '{}'::jsonb) - $1::text[]
       FROM (VALUES ${values.join(",")}) AS v(id, status)
       WHERE c.id = v.id`,
      params
    );
  }
  if (legacyColumns.length) {
    await query("DELETE FROM contact_columns WHERE key = ANY($1::text[])", [LEGACY_STATUS_FIELD_KEYS]);
  }
  console.log(
    `[db] folded legacy stage/status fields into contacts.status for ${rows.length} lead(s)`,
    tally,
    legacyColumns.length ? `— dropped column(s): ${legacyColumns.map((c) => c.key).join(", ")}` : ""
  );
}

// The closer's verdict on a lead — separate from the setter's four-value
// pipeline `status` on purpose. A lead is Booked (status) and then, once
// the closer has run the appointment, Won or Lost (deal_outcome).
export const DEAL_OUTCOMES = ["Pending", "Won", "Lost"];

function contactFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    phone: r.phone,
    client: r.client,
    status: r.status,
    lastContact: r.last_contact,
    notes: r.notes,
    fields: r.fields || {},
    leadDate: r.lead_date,
    tag: r.tag,
    createdAt: r.created_at,
    closerNotes: r.closer_notes || "",
    dealOutcome: DEAL_OUTCOMES.includes(r.deal_outcome) ? r.deal_outcome : "Pending",
  };
}

// Internal team comments on a lead — the setter's notes and the
// imported NOTE column. A client-role user never gets these, in
// responses or by writing over them. Closer notes and Won/Lost are the
// closer's own side of the card (the client's, usually), so a client
// sees and edits those — dropping them silently is how a client's
// closer notes and Won/Lost kept vanishing on the next refresh.
export const INTERNAL_CONTACT_FIELD_KEYS = ["note"];

export function contactForClient(c) {
  if (!c) return c;
  const fields = { ...(c.fields || {}) };
  for (const key of INTERNAL_CONTACT_FIELD_KEYS) delete fields[key];
  return { ...c, notes: "", fields };
}

export function sanitizeClientContactPatch(patch) {
  const out = { ...patch };
  delete out.notes;
  if (out.fields && typeof out.fields === "object") {
    out.fields = { ...out.fields };
    for (const key of INTERNAL_CONTACT_FIELD_KEYS) delete out.fields[key];
  }
  return out;
}

// allowedTags scopes the result to a client-role user's own leads —
// pass null/undefined for full access (owner/super_admin/admin, and
// API keys). Scoped (client) results also have team comments removed.
// hideInternal strips team comments (client logins) — it defaults to
// "whenever scoped" so a caller that forgets it fails closed.
export async function getContacts(allowedTags, hideInternal = Boolean(allowedTags)) {
  const rows = allowedTags
    ? await query("SELECT * FROM contacts WHERE tag = ANY($1::text[]) ORDER BY created_at DESC", [allowedTags])
    : await query("SELECT * FROM contacts ORDER BY created_at DESC");
  const contacts = rows.map(contactFromRow);
  return hideInternal ? contacts.map(contactForClient) : contacts;
}

// Just id + status for every (visible) lead — tiny next to the full
// list, so the app can correct a saved copy's statuses within a moment
// of opening, before the full load finishes.
export async function getContactStatuses(allowedTags) {
  return allowedTags
    ? query("SELECT id, status FROM contacts WHERE tag = ANY($1::text[])", [allowedTags])
    : query("SELECT id, status FROM contacts");
}

// Used by the API layer to check a client-role caller's tag access
// before letting them touch one specific contact (edit/delete).
export async function getContactById(id) {
  const rows = await query("SELECT * FROM contacts WHERE id = $1", [id]);
  return rows[0] ? contactFromRow(rows[0]) : null;
}

// Every write path funnels a record's status through here so the
// contacts table only ever holds one of LEAD_STATUSES. A status-like
// key smuggled in via `fields` (the old "stage" custom column, a
// webhook mapping "Status" as an extra question, …) is folded into
// the real status instead of being stored as a shadow copy. An
// explicit `status` wins over such a field — except for the sheet
// import (preferFieldStatus), whose records all carry a placeholder
// "New Lead" status and keep the real outcome in `fields.stage`.
function normalizeIncomingContact(c, { preferFieldStatus = false } = {}) {
  const { fields, legacyStatus } = extractLegacyStatusFromFields(c.fields, slugifyColumnKey);
  const status = preferFieldStatus
    ? resolveLeadStatus(legacyStatus, c.status)
    : resolveLeadStatus(c.status, legacyStatus);
  return { ...c, fields, status };
}

// Strict version for edits: an explicit status must be one of the
// four (case/whitespace-insensitively), otherwise the request is
// rejected rather than silently turned into "New Lead" — that would
// quietly put a lead back into the dial queue.
function coerceLeadStatusOrThrow(raw) {
  const s = normalizeLeadStatus(raw);
  if (!s) {
    const err = new Error(`Invalid status "${raw}". Must be one of: ${LEAD_STATUSES.join(", ")}`);
    err.statusCode = 400;
    throw err;
  }
  return s;
}

export async function createContact(input) {
  const c = normalizeIncomingContact(input);
  const rows = await query(
    "INSERT INTO contacts (name, email, phone, client, status, last_contact, notes, fields, lead_date, tag) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",
    [
      c.name,
      c.email || "",
      c.phone,
      c.client || "",
      c.status,
      c.lastContact || "Today",
      c.notes || "",
      JSON.stringify(c.fields || {}),
      c.leadDate || null,
      c.tag || null,
    ]
  );
  return contactFromRow(rows[0]);
}

// `fields` is shallow-merged onto the existing JSONB blob, same as
// updateClient, so patching one custom column doesn't clobber others.
export async function updateContact(id, patch) {
  // A client still running the old UI patches the outcome as
  // `fields: { stage: "Booked" }` — honour it as a status change (so a
  // rep mid-session on a stale tab can't reopen the two-field split),
  // then drop the key so it never lands back in `fields`.
  const { fields, legacyStatus } = extractLegacyStatusFromFields(patch.fields, slugifyColumnKey);
  let status = null;
  if (patch.status !== undefined && patch.status !== null && String(patch.status).trim() !== "") {
    status = coerceLeadStatusOrThrow(patch.status);
  } else if (legacyStatus !== null) {
    status = normalizeLeadStatus(legacyStatus);
  }
  let dealOutcome = null;
  if (patch.dealOutcome !== undefined && patch.dealOutcome !== null) {
    const match = DEAL_OUTCOMES.find((o) => o.toLowerCase() === String(patch.dealOutcome).trim().toLowerCase());
    if (!match) {
      const err = new Error(`Invalid deal outcome "${patch.dealOutcome}". Must be one of: ${DEAL_OUTCOMES.join(", ")}`);
      err.statusCode = 400;
      throw err;
    }
    dealOutcome = match;
  }
  // `expectedStatus` is the status the caller's screen showed when the
  // rep made their choice. If someone else has since closed the lead
  // (Booked / Not Interested) the stale screen doesn't get to reopen
  // it — that's how a booked lead kept popping back up as New Lead and
  // getting called (and booked) twice. The response carries the status
  // that actually stuck, so the caller can tell. A request that doesn't
  // say what it saw (a CRM tab opened before this check existed, an
  // outside tool) can never move a Booked / Not Interested lead back to
  // New Lead / No Answer — reopening one takes someone looking at it.
  const expectedStatus =
    patch.expectedStatus !== undefined && patch.expectedStatus !== null ? String(patch.expectedStatus) : null;
  const rows = await query(
    `UPDATE contacts SET
       status = CASE
         WHEN $2::text IS NULL THEN status
         WHEN $11::text IS NOT NULL AND status IS DISTINCT FROM $11::text AND status = ANY($12::text[]) THEN status
         WHEN $11::text IS NULL AND status = ANY($12::text[]) AND $2::text = ANY($13::text[]) THEN status
         ELSE $2::text
       END,
       notes = COALESCE($3, notes),
       last_contact = COALESCE($4, last_contact),
       fields = fields || $5::jsonb,
       lead_date = COALESCE($6, lead_date),
       tag = COALESCE($7, tag),
       phone = COALESCE($8, phone),
       closer_notes = COALESCE($9, closer_notes),
       deal_outcome = COALESCE($10, deal_outcome)
     WHERE id = $1
     RETURNING *`,
    [
      id,
      status,
      patch.notes ?? null,
      patch.lastContact ?? null,
      JSON.stringify(fields || {}),
      patch.leadDate ?? null,
      patch.tag ?? null,
      patch.phone ?? null,
      patch.closerNotes ?? null,
      dealOutcome,
      expectedStatus,
      CLOSED_LEAD_STATUSES,
      REOPENED_LEAD_STATUSES,
    ]
  );
  return rows[0] ? contactFromRow(rows[0]) : null;
}

export async function deleteContacts(ids) {
  await query("DELETE FROM contacts WHERE id = ANY($1::int[])", [ids]);
}

// Used by /api/sms-bulk-send to resolve the selected contact ids to
// names/phones/tags right before sending, rather than trusting
// whatever the client had cached.
export async function getContactsByIds(ids) {
  if (!ids || !ids.length) return [];
  const rows = await query("SELECT * FROM contacts WHERE id = ANY($1::int[])", [ids]);
  return rows.map(contactFromRow);
}

// ---------- Contact table columns (dynamic schema, same pattern as
// client_columns) ----------

export async function getContactColumns() {
  const rows = await query("SELECT * FROM contact_columns ORDER BY position, id");
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    label: r.label,
    type: r.type,
    options: r.options || [],
    position: r.position,
  }));
}

// The Contacts table's saved column order (see contact_table_layout).
export async function getContactColumnOrder() {
  const rows = await query("SELECT column_order FROM contact_table_layout WHERE id = 1");
  return Array.isArray(rows[0]?.column_order) ? rows[0].column_order : [];
}

export async function setContactColumnOrder(order) {
  const clean = Array.from(
    new Set((Array.isArray(order) ? order : []).map((k) => String(k || "").slice(0, 200)).filter(Boolean))
  ).slice(0, 2000);
  await query(
    `INSERT INTO contact_table_layout (id, column_order) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET column_order = EXCLUDED.column_order`,
    [JSON.stringify(clean)]
  );
  return clean;
}

export async function createContactColumn({ label, type, options }) {
  if (!COLUMN_TYPES.includes(type)) throw new Error(`Unknown column type: ${type}`);
  const key = slugifyColumnKey(label);
  // The pipeline status is the fixed `status` field, full stop — a
  // second "Stage"/"Status" column is exactly how leads ended up
  // marked Booked in one place and still dialled from another.
  if (LEGACY_STATUS_FIELD_KEYS.includes(key)) {
    const err = new Error(
      `"${label}" can't be a custom column — use the built-in Status field (${LEAD_STATUSES.join(" / ")}) instead.`
    );
    err.statusCode = 400;
    throw err;
  }
  const [{ next_position }] = await query(
    "SELECT COALESCE(MAX(position), 0) + 1 AS next_position FROM contact_columns"
  );
  const rows = await query(
    "INSERT INTO contact_columns (key, label, type, options, position) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    [key, label, type, JSON.stringify(options || []), next_position]
  );
  const r = rows[0];
  return { id: r.id, key: r.key, label: r.label, type: r.type, options: r.options || [], position: r.position };
}

export async function deleteContactColumn(id) {
  await query("DELETE FROM contact_columns WHERE id = $1", [id]);
}

// Changes an existing column's type/options/label in place — the
// values already stored in each contact's `fields` blob don't need
// to move, since type is purely a display/edit hint (e.g. retyping a
// column "text" -> "select" just changes how the same string values
// render). Looked up by key (e.g. "stage") since that's stable and
// human-guessable, unlike the numeric id. Whichever of label/type/
// options is passed gets updated; everything else is left as-is.
export async function updateContactColumnByKey(key, { label, type, options } = {}) {
  if (type && !COLUMN_TYPES.includes(type)) throw new Error(`Unknown column type: ${type}`);
  const rows = await query(
    `UPDATE contact_columns SET
       label = COALESCE($2, label),
       type = COALESCE($3, type),
       options = COALESCE($4, options)
     WHERE key = $1
     RETURNING *`,
    [key, label ?? null, type ?? null, options ? JSON.stringify(options) : null]
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return { id: r.id, key: r.key, label: r.label, type: r.type, options: r.options || [], position: r.position };
}

const IMPORT_SELECT_COLOR_CYCLE = ["blue", "green", "amber", "red", "purple", "gray"];

// Looks at the actual values a column took across an import batch and
// picks a reasonable column type for it — used so a bulk import of
// leads with wildly different question sets per source doesn't dump
// everything into generic text columns. Conservative on purpose: only
// promotes to "select" or "number" when the data clearly supports it,
// otherwise falls back to "text" (never guesses at date/currency/url,
// which are easy to get wrong from free-form sheet data).
function inferColumnType(values) {
  const nonEmpty = values.map((v) => String(v ?? "").trim()).filter(Boolean);
  if (nonEmpty.length === 0) return { type: "text", options: [] };

  const distinct = Array.from(new Set(nonEmpty));
  if (distinct.length <= 8 && nonEmpty.length >= 3 && distinct.length < nonEmpty.length) {
    return {
      type: "select",
      options: distinct.map((value, i) => ({ value, color: IMPORT_SELECT_COLOR_CYCLE[i % IMPORT_SELECT_COLOR_CYCLE.length] })),
    };
  }
  if (nonEmpty.every((v) => /^-?\d+(\.\d+)?$/.test(v))) {
    return { type: "number", options: [] };
  }
  return { type: "text", options: [] };
}

// Bulk-imports contacts from an external source (e.g. a leads
// spreadsheet). Each record's `fields` keys become contact_columns
// automatically — reusing an existing column by key when the label
// matches one already created (so shared questions like "Notes"
// collapse onto one column instead of duplicating per source), and
// inferring a type for genuinely new ones from the values seen in
// this batch. Runs as plain sequential inserts, which is fine for a
// one-off admin import rather than a hot request path.
export async function importContactsBulk(rawRecords) {
  const records = rawRecords.map((r) => normalizeIncomingContact(r));
  const existingColumns = await getContactColumns();
  const columnByKey = new Map(existingColumns.map((c) => [c.key, c]));

  // Collect every field key -> its values across the whole batch, for
  // columns that don't exist yet.
  const valuesByNewKey = new Map();
  for (const r of records) {
    for (const [label, value] of Object.entries(r.fields || {})) {
      const key = slugifyColumnKey(label);
      if (columnByKey.has(key)) continue;
      if (!valuesByNewKey.has(key)) valuesByNewKey.set(key, { label, values: [] });
      valuesByNewKey.get(key).values.push(value);
    }
  }

  const createdColumns = [];
  const [{ next_position }] = await query(
    "SELECT COALESCE(MAX(position), 0) + 1 AS next_position FROM contact_columns"
  );
  let position = next_position;
  for (const [key, { label, values }] of valuesByNewKey) {
    const { type, options } = inferColumnType(values);
    const rows = await query(
      "INSERT INTO contact_columns (key, label, type, options, position) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (key) DO NOTHING RETURNING *",
      [key, label, type, JSON.stringify(options), position]
    );
    if (rows[0]) {
      const col = { id: rows[0].id, key, label, type, options, position };
      columnByKey.set(key, col);
      createdColumns.push(col);
      position += 1;
    }
  }

  let imported = 0;
  for (const r of records) {
    const fields = {};
    for (const [label, value] of Object.entries(r.fields || {})) {
      const col = columnByKey.get(slugifyColumnKey(label));
      if (col) fields[col.key] = value;
    }
    await query(
      "INSERT INTO contacts (name, email, phone, client, status, last_contact, notes, fields, lead_date, tag) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [
        r.name || "Unknown",
        r.email || "",
        r.phone || "",
        r.client || "",
        r.status,
        r.lastContact || "",
        r.notes || "",
        JSON.stringify(fields),
        r.leadDate || null,
        r.tag || null,
      ]
    );
    imported += 1;
  }

  return { imported, columnsCreated: createdColumns.length };
}

// One multi-row insert instead of 226 one-at-a-time — the latter was
// 226 sequential round trips sharing a request with the DELETEs and
// the first batch of contacts, which was enough on its own to blow
// past Vercel's timeout before a single lead got inserted.
async function seedContactColumnsForImport() {
  const columns = CONTACT_COLUMNS.filter((c) => !LEGACY_STATUS_FIELD_KEYS.includes(c.key));
  if (!columns.length) return;
  const placeholders = [];
  const params = [];
  columns.forEach((c, i) => {
    const base = i * 5;
    placeholders.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5})`);
    params.push(c.key, c.label, c.type, JSON.stringify(c.options || []), i);
  });
  await query(
    `INSERT INTO contact_columns (key, label, type, options, position) VALUES ${placeholders.join(",")}`,
    params
  );
}

// Inserts a batch of already-shaped contact rows in chunks of 300 —
// one query per row would be needlessly slow for a few thousand rows.
async function insertContactRows(rawRows) {
  // The imported sheet rows still carry their tab's own STAGE/STATUS
  // under `fields` — folded into the one real status here, so the
  // import lands every lead on the same four statuses directly.
  const rows = rawRows.map((r) => normalizeIncomingContact(r, { preferFieldStatus: true }));
  const COLS_PER_ROW = 10;
  const BATCH_SIZE = 300;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    const placeholders = [];
    const params = [];
    batch.forEach((c, idx) => {
      const base = idx * COLS_PER_ROW;
      const ph = Array.from({ length: COLS_PER_ROW }, (_, k) => `$${base + k + 1}`).join(",");
      placeholders.push(`(${ph})`);
      params.push(
        c.name || "Unknown",
        c.email || "",
        c.phone || "",
        c.client || "",
        c.status,
        c.lastContact || "",
        c.notes || "",
        JSON.stringify(c.fields || {}),
        c.leadDate || null,
        c.tag || null
      );
    });
    await query(
      `INSERT INTO contacts (name, email, phone, client, status, last_contact, notes, fields, lead_date, tag) VALUES ${placeholders.join(",")}`,
      params
    );
  }
}

// Wipes existing contacts + column definitions and seeds the column
// list fresh — its own step, called once before any row-inserting
// calls, so a wipe never has to share a request (and its slice of
// Vercel's timeout) with actually inserting leads.
export async function resetContactImport() {
  await query("DELETE FROM contacts");
  await query("DELETE FROM contact_columns");
  await seedContactColumnsForImport();
  return { total: IMPORTED_CONTACTS.length, columns: CONTACT_COLUMNS.length };
}

// Inserts one page of the real lead data imported from the team's
// spreadsheet — call resetContactImport() once first, then this
// repeatedly with increasing offsets. Paginated specifically so each
// call finishes well inside Vercel's serverless request timeout — a
// single request trying to insert all ~6,500 rows (or even just
// wiping + seeding 226 columns one at a time) in one go was hitting
// a 504.
export async function importContactDataBatch({ offset = 0, limit = 500 } = {}) {
  const slice = IMPORTED_CONTACTS.slice(offset, offset + limit);
  await insertContactRows(slice);
  const nextOffset = offset + slice.length;
  return {
    inserted: slice.length,
    nextOffset,
    total: IMPORTED_CONTACTS.length,
    done: nextOffset >= IMPORTED_CONTACTS.length,
  };
}

// Full, single-shot import — fine for local dev (no request timeout
// to worry about), but risks a 504 if called against the deployed
// site for a batch this large. Prefer resetContactImport() +
// importContactDataBatch() there.
export async function importContactData() {
  await resetContactImport();
  await insertContactRows(IMPORTED_CONTACTS);
  return { contacts: IMPORTED_CONTACTS.length, columns: CONTACT_COLUMNS.length };
}

// Strips a phone number down to just its Australian local digits
// (drops the country code / leading 0) so a locally-formatted number
// like "0412 334 556" and E.164 "+61412334556" compare equal.
function normalizeAuPhoneDigits(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("61")) return digits.slice(2);
  if (digits.startsWith("0")) return digits.slice(1);
  return digits;
}

// Matches an inbound SMS's From number to a contact, for logging it
// onto the right conversation.
// ---------- Inbound email (Resend) ----------

function inboundEmailFromRow(r, { full = false } = {}) {
  const email = {
    id: r.id,
    fromEmail: r.from_email,
    fromName: r.from_name,
    to: r.to_emails || [],
    subject: r.subject,
    preview: String(r.text_body || "").replace(/\s+/g, " ").trim().slice(0, 160),
    contactId: r.contact_id,
    contactName: r.contact_name,
    unread: r.unread,
    outgoing: Boolean(r.outgoing),
    sentBy: r.sent_by || "",
    receivedAt: r.received_at,
  };
  if (full) {
    email.text = r.text_body;
    email.html = r.html_body;
    email.messageId = r.message_id || "";
  }
  return email;
}

// scopeTags: null = sees every email; an array = only emails from
// contacts under one of those tags (an email from an unknown sender has
// no tags, so it's staff-only).
const INBOUND_EMAIL_SCOPE_SQL = `($1::jsonb IS NULL OR tags ?| ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))`;

export async function findContactsByEmail(rawEmail) {
  const email = String(rawEmail || "").trim().toLowerCase();
  if (!email.includes("@")) return [];
  return query("SELECT id, name, tag FROM contacts WHERE lower(trim(COALESCE(email, ''))) = $1 ORDER BY id", [email]);
}

// Idempotent on resend_id — Resend retries a webhook it isn't sure was
// delivered, and that must not create a second copy.
export async function saveInboundEmail(e) {
  const matches = await findContactsByEmail(e.fromEmail);
  const tags = [...new Set(matches.map((m) => m.tag).filter(Boolean))];
  const rows = await query(
    `INSERT INTO inbound_emails
       (resend_id, from_email, from_name, to_emails, subject, text_body, html_body, contact_id, contact_name, tags, received_at, message_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (resend_id) DO NOTHING
     RETURNING *`,
    [
      e.resendId,
      e.fromEmail || "",
      e.fromName || "",
      JSON.stringify(e.to || []),
      e.subject || "",
      e.text || "",
      e.html || "",
      matches[0]?.id || null,
      matches[0]?.name || "",
      JSON.stringify(tags),
      e.receivedAt || new Date().toISOString(),
      e.messageId || "",
    ]
  );
  return rows[0] ? inboundEmailFromRow(rows[0]) : null;
}

// Records an email sent from Conversations → Email, matched (and so
// scoped) by its recipient the same way a received one is by sender.
export async function saveOutgoingEmail(e) {
  const matches = await findContactsByEmail(e.to);
  const tags = [...new Set(matches.map((m) => m.tag).filter(Boolean))];
  const rows = await query(
    `INSERT INTO inbound_emails
       (resend_id, from_email, from_name, to_emails, subject, text_body, html_body, contact_id, contact_name, tags,
        outgoing, unread, sent_by, received_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,false,$11,COALESCE($12::timestamptz, now()))
     ON CONFLICT (resend_id) DO NOTHING
     RETURNING *`,
    [
      e.resendId,
      e.fromEmail || "",
      e.fromName || "",
      JSON.stringify([e.to]),
      e.subject || "",
      e.text || "",
      e.html || "",
      matches[0]?.id || null,
      matches[0]?.name || "",
      JSON.stringify(tags),
      e.sentBy || "",
      e.sentAt || null,
    ]
  );
  return rows[0] ? inboundEmailFromRow(rows[0]) : null;
}

// Every automation run that logged a sent email step, for the one-time
// backfill into Conversations → Email (see server/automations.js).
export async function getRunsWithSentEmails() {
  return query(
    `SELECT r.id, r.context, r.step_log, a.name AS automation_name, a.actions
     FROM automation_runs r JOIN automations a ON a.id = r.automation_id
     WHERE r.step_log @> '[{"type":"email","status":"sent"}]'::jsonb
     ORDER BY r.id`
  );
}

// One-time jobs keyed by name (e.g. a backfill) — true the first time
// it's claimed, false ever after.
export async function claimOneTimeJob(key) {
  await query(`CREATE TABLE IF NOT EXISTS app_one_time_jobs (key TEXT PRIMARY KEY, done_at TIMESTAMPTZ DEFAULT now())`);
  const rows = await query("INSERT INTO app_one_time_jobs (key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING key", [key]);
  return rows.length > 0;
}

// Whether a tag-scoped user may email this address: only if it belongs
// to a contact under one of their tags (null scope = anyone).
export async function canEmailAddress(address, scopeTags) {
  if (!scopeTags) return true;
  const matches = await findContactsByEmail(address);
  return matches.some((m) => m.tag && scopeTags.includes(m.tag));
}

export async function listInboundEmails(scopeTags, limit = 200) {
  const rows = await query(
    `SELECT * FROM inbound_emails WHERE ${INBOUND_EMAIL_SCOPE_SQL} ORDER BY received_at DESC LIMIT $2`,
    [scopeTags ? JSON.stringify(scopeTags) : null, limit]
  );
  return rows.map((r) => inboundEmailFromRow(r));
}

export async function getInboundEmail(id, scopeTags) {
  const rows = await query(`SELECT * FROM inbound_emails WHERE ${INBOUND_EMAIL_SCOPE_SQL} AND id = $2`, [
    scopeTags ? JSON.stringify(scopeTags) : null,
    Number(id) || 0,
  ]);
  return rows[0] ? inboundEmailFromRow(rows[0], { full: true }) : null;
}

export async function setInboundEmailUnread(id, unread, scopeTags) {
  const rows = await query(
    `UPDATE inbound_emails SET unread = $3 WHERE ${INBOUND_EMAIL_SCOPE_SQL} AND id = $2 RETURNING *`,
    [scopeTags ? JSON.stringify(scopeTags) : null, Number(id) || 0, Boolean(unread)]
  );
  return rows[0] ? inboundEmailFromRow(rows[0]) : null;
}

// ---------- Broadcast email ----------

// Who a broadcast would go to: contacts matching the tag AND status
// filters (an empty filter doesn't narrow), plus hand-picked contacts.
// Contacts without a usable email or who unsubscribed are dropped, and
// each address appears once.
export async function resolveBroadcastAudience({ tags = [], statuses = [], contactIds = [] }) {
  const t = (Array.isArray(tags) ? tags : []).map(String).filter(Boolean);
  const st = (Array.isArray(statuses) ? statuses : []).map(String).filter(Boolean);
  const ids = (Array.isArray(contactIds) ? contactIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const useFilter = t.length > 0 || st.length > 0;
  if (!useFilter && !ids.length) return { recipients: [], skippedNoEmail: 0, skippedUnsubscribed: 0 };
  const rows = await query(
    `SELECT id, name, email, tag, status FROM contacts
     WHERE ($1::boolean AND (cardinality($2::text[]) = 0 OR tag = ANY($2::text[]))
                       AND (cardinality($3::text[]) = 0 OR status = ANY($3::text[])))
        OR id = ANY($4::int[])
     ORDER BY id`,
    [useFilter, t, st, ids]
  );
  const unsub = new Set((await query("SELECT email FROM email_unsubscribes")).map((r) => r.email));
  const seen = new Set();
  const recipients = [];
  let skippedNoEmail = 0;
  let skippedUnsubscribed = 0;
  for (const r of rows) {
    const email = String(r.email || "").trim().toLowerCase();
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
      skippedNoEmail++;
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    if (unsub.has(email)) {
      skippedUnsubscribed++;
      continue;
    }
    recipients.push({ contactId: r.id, name: r.name || "", email });
  }
  return { recipients, skippedNoEmail, skippedUnsubscribed };
}

export async function createBroadcast({ subject, body, fromName, fromEmail, audience, recipients, createdBy }) {
  const [b] = await query(
    `INSERT INTO email_broadcasts (subject, body, from_name, from_email, audience, total, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [subject, body, fromName || "", fromEmail, JSON.stringify(audience || {}), recipients.length, createdBy || ""]
  );
  for (let i = 0; i < recipients.length; i += 500) {
    const chunk = recipients.slice(i, i + 500);
    await query(
      `INSERT INTO email_broadcast_recipients (broadcast_id, email, name, contact_id)
       SELECT $1, x.email, x.name, x.contact_id
       FROM jsonb_to_recordset($2::jsonb) AS x(email text, name text, contact_id int)
       ON CONFLICT DO NOTHING`,
      [b.id, JSON.stringify(chunk.map((r) => ({ email: r.email, name: r.name, contact_id: r.contactId || null })))]
    );
  }
  return b;
}

// Atomically claims up to `limit` unsent recipients of one broadcast
// (or of any broadcast still sending, when id is null) — safe to run
// from the browser's loop and the cron at the same time.
export async function claimBroadcastRecipients(broadcastId, limit = 100) {
  return query(
    `UPDATE email_broadcast_recipients SET status = 'processing', updated_at = now()
     WHERE id IN (
       SELECT r.id FROM email_broadcast_recipients r
       JOIN email_broadcasts b ON b.id = r.broadcast_id
       WHERE r.status = 'pending' AND b.status = 'sending' AND ($1::int IS NULL OR r.broadcast_id = $1)
       ORDER BY r.broadcast_id, r.id
       LIMIT $2
       FOR UPDATE OF r SKIP LOCKED
     )
     RETURNING *`,
    [broadcastId ?? null, limit]
  );
}

export async function getBroadcastRow(id) {
  const rows = await query("SELECT * FROM email_broadcasts WHERE id = $1", [Number(id) || 0]);
  return rows[0] || null;
}

export async function markBroadcastRecipients(results) {
  for (const r of results) {
    await query(
      `UPDATE email_broadcast_recipients SET status = $2, error = $3, resend_id = $4, updated_at = now() WHERE id = $1`,
      [r.id, r.status, r.error || "", r.resendId || ""]
    );
  }
}

// A recipient stuck 'processing' (the function died mid-send) is marked
// failed rather than retried — it may already have gone out, and a
// broadcast must never email someone twice.
export async function reapStuckBroadcastRecipients(olderThanMinutes = 10) {
  await query(
    `UPDATE email_broadcast_recipients SET status = 'failed', error = 'Interrupted — may or may not have been sent', updated_at = now()
     WHERE status = 'processing' AND updated_at < now() - make_interval(mins => $1)`,
    [olderThanMinutes]
  );
}

// Flips finished broadcasts to 'done' and returns one broadcast's summary.
export async function finishBroadcastsIfDone() {
  await query(
    `UPDATE email_broadcasts b SET status = 'done', finished_at = now()
     WHERE b.status = 'sending' AND NOT EXISTS (
       SELECT 1 FROM email_broadcast_recipients r WHERE r.broadcast_id = b.id AND r.status IN ('pending','processing')
     )`
  );
}

export async function listBroadcasts(limit = 50) {
  const rows = await query(
    `SELECT b.*,
       COUNT(r.*) FILTER (WHERE r.status = 'sent')::int AS sent,
       COUNT(r.*) FILTER (WHERE r.status = 'failed')::int AS failed,
       COUNT(r.*) FILTER (WHERE r.status IN ('pending','processing'))::int AS remaining
     FROM email_broadcasts b LEFT JOIN email_broadcast_recipients r ON r.broadcast_id = b.id
     GROUP BY b.id ORDER BY b.created_at DESC LIMIT $1`,
    [limit]
  );
  return rows.map((b) => ({
    id: b.id,
    subject: b.subject,
    fromName: b.from_name,
    fromEmail: b.from_email,
    status: b.status,
    total: b.total,
    sent: b.sent,
    failed: b.failed,
    remaining: b.remaining,
    createdBy: b.created_by,
    createdAt: b.created_at,
    finishedAt: b.finished_at,
  }));
}

export async function listBroadcastFailures(id, limit = 200) {
  return query(
    `SELECT email, name, error FROM email_broadcast_recipients WHERE broadcast_id = $1 AND status = 'failed' ORDER BY id LIMIT $2`,
    [Number(id) || 0, limit]
  );
}

export async function addEmailUnsubscribe(email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e.includes("@")) return false;
  await query("INSERT INTO email_unsubscribes (email) VALUES ($1) ON CONFLICT DO NOTHING", [e]);
  return true;
}

export async function findContactByPhone(rawPhone) {
  const target = normalizeAuPhoneDigits(rawPhone);
  if (!target) return null;
  const rows = await query("SELECT * FROM contacts");
  const match = rows.find((r) => normalizeAuPhoneDigits(r.phone) === target);
  return match ? contactFromRow(match) : null;
}

// allowedTags scopes this to conversations for leads the caller can
// see (client role only) — dropping any conversation with no matching
// contact (e.g. SMS from an unrecognized number), since those aren't
// attributable to any client's leads.
export async function getConversations(allowedTags) {
  const convos = allowedTags
    ? await query(
        `SELECT c.* FROM conversations c
         JOIN contacts ct ON ct.id = c.lead_id
         WHERE ct.tag = ANY($1::text[])
         ORDER BY c.updated_at DESC`,
        [allowedTags]
      )
    : await query("SELECT * FROM conversations ORDER BY updated_at DESC");
  const messages = convos.length
    ? await query("SELECT * FROM messages WHERE conversation_id = ANY($1::int[]) ORDER BY id ASC", [
        convos.map((c) => c.id),
      ])
    : [];
  return convos.map((c) => ({
    id: c.id,
    leadId: c.lead_id,
    name: c.name,
    preview: c.preview,
    time: c.time_label,
    unread: c.unread,
    messages: messages
      .filter((m) => m.conversation_id === c.id)
      .map((m) => ({
        id: m.id,
        type: m.type,
        text: m.text,
        time: m.time_label,
        outgoing: m.outgoing,
        recordingSid: m.recording_sid || null,
      })),
  }));
}

// Logs one message onto a lead's conversation — creates the
// conversation if one doesn't exist yet, otherwise appends and bumps
// it. Shared by call logging, outbound SMS, and inbound SMS.
// `leadId` may be null (SMS from a number with no matching contact) —
// in that case conversations are matched/created by `name` instead.
export async function logMessage({ leadId, name, text, time, type = "text", outgoing = false }) {
  const existingRows = leadId
    ? await query("SELECT id FROM conversations WHERE lead_id = $1", [leadId])
    : await query("SELECT id FROM conversations WHERE lead_id IS NULL AND name = $1", [name]);
  let conversationId = existingRows[0]?.id;
  if (!conversationId) {
    const rows = await query(
      "INSERT INTO conversations (lead_id, name, preview, time_label, unread) VALUES ($1,$2,$3,$4,$5) RETURNING id",
      [leadId, name, text, time, !outgoing]
    );
    conversationId = rows[0].id;
  } else {
    await query(
      "UPDATE conversations SET preview = $2, time_label = $3, unread = $4, updated_at = now() WHERE id = $1",
      [conversationId, text, time, !outgoing]
    );
  }
  await query("INSERT INTO messages (conversation_id, type, text, time_label, outgoing) VALUES ($1,$2,$3,$4,$5)", [
    conversationId,
    type,
    text,
    time,
    outgoing,
  ]);
  return conversationId;
}

// Logs a call onto a lead's conversation — thin wrapper around
// logMessage kept for backwards-compat call sites.
export async function logCall({ leadId, name, text, time, type = "call" }) {
  return logMessage({ leadId, name, text, time, type, outgoing: true });
}

// ---------- Call recordings ----------

// Drops a finished call recording into a lead's conversation. Kept
// separate from logMessage (rather than adding a column to its shared
// INSERT) so SMS/call logging never depends on the recording_sid
// column existing. Doesn't flag the conversation unread — it's the
// rep's own call, not something new from the lead.
export async function logRecordingMessage({ leadId, name, text, time, recordingSid }) {
  const existingRows = await query("SELECT id FROM conversations WHERE lead_id = $1", [leadId]);
  let conversationId = existingRows[0]?.id;
  if (!conversationId) {
    const rows = await query(
      "INSERT INTO conversations (lead_id, name, preview, time_label, unread) VALUES ($1,$2,$3,$4,false) RETURNING id",
      [leadId, name, text, time]
    );
    conversationId = rows[0].id;
  } else {
    await query("UPDATE conversations SET preview = $2, time_label = $3, updated_at = now() WHERE id = $1", [
      conversationId,
      text,
      time,
    ]);
  }
  await query(
    "INSERT INTO messages (conversation_id, type, text, time_label, outgoing, recording_sid) VALUES ($1,'recording',$2,$3,true,$4)",
    [conversationId, text, time, recordingSid]
  );
  return conversationId;
}

// A SIP recording the gateway deleted after its retention period:
// the conversation keeps the entry, minus the player.
export async function expireRecordingMessage(recordingSid, days) {
  await query(
    "UPDATE messages SET recording_sid = NULL, text = text || $2 WHERE recording_sid = $1",
    [recordingSid, ` · deleted after ${days} days`]
  );
  await query("UPDATE call_log SET recording_sid = NULL WHERE recording_sid = $1", [recordingSid]);
}

// The tag of the lead a recording belongs to — so a client-portal
// user (whose access is scoped by tag) can only stream recordings of
// their own leads. `found` false = no such recording in any thread.
export async function getRecordingLeadTag(recordingSid) {
  const rows = await query(
    `SELECT ct.tag
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN contacts ct ON ct.id = c.lead_id
      WHERE m.recording_sid = $1
      LIMIT 1`,
    [recordingSid]
  );
  if (rows[0]) return { found: true, tag: rows[0].tag ?? null };
  // A recording only on the call log (e.g. a number with no contact).
  const logRows = await query("SELECT tag FROM call_log WHERE recording_sid = $1 LIMIT 1", [recordingSid]);
  return logRows[0] ? { found: true, tag: logRows[0].tag ?? null } : { found: false, tag: null };
}

export async function deleteConversations(ids) {
  await query("DELETE FROM conversations WHERE id = ANY($1::int[])", [ids]);
}

function dialListFromRow(r) {
  return { id: r.id, name: r.name, leadIds: r.lead_ids || [], keepClosedIds: r.keep_closed_ids || [] };
}
// Only these tags' closed leads may be kept in a Powerlist (mirrors
// KEEP_CLOSED_TAGS in src/SimpleCRM.jsx); anything else is dropped.
const KEEP_CLOSED_TAGS = ["83 - Edara Systems"];
async function onlyKeepableTags(ids) {
  if (!ids.length) return ids;
  const rows = await query("SELECT id FROM contacts WHERE id = ANY($1::int[]) AND tag = ANY($2::text[])", [ids, KEEP_CLOSED_TAGS]);
  const ok = new Set(rows.map((r) => r.id));
  return ids.filter((id) => ok.has(id));
}
const cleanIds = (ids) => (Array.isArray(ids) ? Array.from(new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))) : []);

export async function getDialLists() {
  const rows = await query("SELECT * FROM dial_lists ORDER BY created_at");
  return rows.map(dialListFromRow);
}

// keepClosedIds: leads that were already Booked / Not Interested when
// they were put in the list — dialled anyway.
export async function createDialList(name, leadIds, keepClosedIds = []) {
  const rows = await query("INSERT INTO dial_lists (name, lead_ids, keep_closed_ids) VALUES ($1,$2,$3) RETURNING *", [
    name,
    JSON.stringify(leadIds),
    JSON.stringify(await onlyKeepableTags(cleanIds(keepClosedIds))),
  ]);
  return dialListFromRow(rows[0]);
}

export async function deleteDialList(id) {
  await query("DELETE FROM dial_lists WHERE id = $1", [id]);
}

// Merges leadIds into an existing dial list (deduped) — used by
// "Add to Powerlist" on the Contacts page, as opposed to
// createDialList which always makes a new one.
export async function addLeadsToDialList(id, leadIds, keepClosedIds = []) {
  const rows = await query("SELECT lead_ids, keep_closed_ids FROM dial_lists WHERE id = $1", [id]);
  if (!rows[0]) return null;
  const merged = Array.from(new Set([...(rows[0].lead_ids || []), ...leadIds]));
  const keep = await onlyKeepableTags(cleanIds([...(rows[0].keep_closed_ids || []), ...cleanIds(keepClosedIds)]));
  const updated = await query("UPDATE dial_lists SET lead_ids = $2, keep_closed_ids = $3 WHERE id = $1 RETURNING *", [
    id,
    JSON.stringify(merged),
    JSON.stringify(keep),
  ]);
  return dialListFromRow(updated[0]);
}

// Removes a lead from every Powerlist it's currently in — called once
// a call to that lead actually completes, so a list's own leadIds
// always just *is* the "still to call" queue: no separate called/
// not-called flag to keep in sync with it.
export async function removeLeadFromDialLists(leadId) {
  const rows = await query("SELECT id, lead_ids FROM dial_lists WHERE lead_ids @> $1::jsonb", [
    JSON.stringify([leadId]),
  ]);
  for (const row of rows) {
    const next = (row.lead_ids || []).filter((id) => id !== leadId);
    await query("UPDATE dial_lists SET lead_ids = $2 WHERE id = $1", [row.id, JSON.stringify(next)]);
  }
}

export async function getCalledLeadIds() {
  const rows = await query("SELECT lead_id FROM called_leads");
  return rows.map((r) => r.lead_id);
}

export async function markLeadCalled(leadId) {
  await query("INSERT INTO called_leads (lead_id) VALUES ($1) ON CONFLICT DO NOTHING", [leadId]);
}

function callLogFromRow(r) {
  return {
    id: r.id,
    leadId: r.lead_id,
    name: r.name,
    phone: r.phone,
    client: r.client,
    tag: r.tag,
    status: r.status,
    notes: r.notes,
    userId: r.user_id,
    userName: r.user_name,
    durationSeconds: r.duration_seconds,
    calledAt: r.called_at,
    recordingSid: r.recording_sid || null,
  };
}

export async function getCallLog(allowedTags, hideInternal = Boolean(allowedTags)) {
  const rows = allowedTags
    ? await query("SELECT * FROM call_log WHERE tag = ANY($1::text[]) ORDER BY called_at DESC", [allowedTags])
    : await query("SELECT * FROM call_log ORDER BY called_at DESC");
  const entries = rows.map(callLogFromRow);
  // A client never sees the team's wrap-up notes or which rep called.
  return hideInternal ? entries.map((e) => ({ ...e, notes: "", userId: null, userName: "" })) : entries;
}

export async function addCallLogEntry(entry) {
  const rows = await query(
    `INSERT INTO call_log (lead_id, name, phone, client, tag, status, notes, user_id, user_name, duration_seconds, recording_sid)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [
      entry.leadId,
      entry.name,
      entry.phone,
      entry.client,
      entry.tag ?? null,
      normalizeLeadStatus(entry.status) || entry.status || null,
      entry.notes,
      entry.userId ?? null,
      entry.userName ?? null,
      entry.durationSeconds ?? null,
      /^sip-[a-f0-9]{16,64}$/.test(String(entry.recordingSid || "")) ? entry.recordingSid : null,
    ]
  );
  return callLogFromRow(rows[0]);
}

// ---------- Users ----------

export async function getUserByEmail(email) {
  const rows = await query("SELECT * FROM users WHERE email = $1", [String(email).toLowerCase().trim()]);
  return rows[0] && !isBlockedUser(rows[0]) ? rows[0] : null;
}

// Sets a user's password — but only if one isn't already set. That's
// what makes this "claim your invited account" rather than "reset
// anyone's password": once password_hash is non-null, this is a
// no-op (returns null), and the normal login flow takes over.
export async function claimUserPassword(email, passwordHash) {
  const rows = await query(
    "UPDATE users SET password_hash = $2 WHERE email = $1 AND password_hash IS NULL RETURNING *",
    [String(email).toLowerCase().trim(), passwordHash]
  );
  return rows[0] || null;
}

function userFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    role: r.role || "admin",
    allowedTags: r.allowed_tags || [],
    phone: r.phone || "",
    allowedTabs: Array.isArray(r.allowed_tabs) ? r.allowed_tabs : null,
    seeAllContacts: typeof r.see_all_contacts === "boolean" ? r.see_all_contacts : null,
    hasPassword: Boolean(r.password_hash),
    createdAt: r.created_at,
  };
}

export async function getUserById(id) {
  const rows = await query("SELECT * FROM users WHERE id = $1", [id]);
  return rows[0] && !isBlockedUser(rows[0]) ? rows[0] : null;
}

// For the Settings → Users list. Never returns password_hash.
export async function getUsers() {
  const rows = await query("SELECT * FROM users ORDER BY created_at ASC");
  return rows.map(userFromRow);
}

// Invites a new user (no password yet — they claim the account the
// same way INVITED_USERS does). role defaults to 'client' (least
// access — staff have to be picked explicitly); 'owner' is
// rejected here — see server/auth.js, which enforces that only the
// one hardcoded owner email can ever hold that role.
export async function inviteUser({ name, email, role, allowedTags }) {
  const rows = await query(
    `INSERT INTO users (name, email, role, allowed_tags) VALUES ($1,$2,$3,$4)
     ON CONFLICT (email) DO NOTHING RETURNING *`,
    [name, String(email).toLowerCase().trim(), role || "client", JSON.stringify(allowedTags || [])]
  );
  return rows[0] ? userFromRow(rows[0]) : null;
}

// `phone` is only touched when passed (undefined = leave as is); an
// empty string clears it, which COALESCE alone couldn't express.
// allowedTabs / seeAllContacts: undefined leaves them alone, null
// resets them to the role's default.
export async function updateUser(id, { name, role, allowedTags, phone, allowedTabs, seeAllContacts }) {
  const rows = await query(
    `UPDATE users SET
       name = COALESCE($2, name),
       role = COALESCE($3, role),
       allowed_tags = COALESCE($4::jsonb, allowed_tags),
       phone = CASE WHEN $5::boolean THEN NULLIF($6, '') ELSE phone END,
       allowed_tabs = CASE WHEN $7 THEN $8::jsonb ELSE allowed_tabs END,
       see_all_contacts = CASE WHEN $9 THEN $10::boolean ELSE see_all_contacts END
     WHERE id = $1 RETURNING *`,
    [
      id,
      name ?? null,
      role ?? null,
      allowedTags ? JSON.stringify(allowedTags) : null,
      phone !== undefined,
      phone !== undefined ? String(phone).trim() : null,
      allowedTabs !== undefined,
      allowedTabs ? JSON.stringify(allowedTabs) : null,
      seeAllContacts !== undefined,
      typeof seeAllContacts === "boolean" ? seeAllContacts : null,
    ]
  );
  return rows[0] ? userFromRow(rows[0]) : null;
}

export async function deleteUserById(id) {
  await query("DELETE FROM users WHERE id = $1", [id]);
}

// ---------- Portal invites (client self-signup links) ----------
// There's no email infrastructure to deliver a per-person invite, so
// instead an owner/super_admin generates a link scoped to one or more
// lead tags and hands it to the client however they like (text,
// WhatsApp, in person). Anyone holding the link picks their own name/
// email/password — no admin has to know their email ahead of time.
// Links are reusable on purpose (see claimPortalInvite below) so one
// link can onboard a whole client team; an admin revokes it when it's
// no longer needed.
function portalInviteFromRow(r) {
  return {
    id: r.id,
    token: r.token,
    tags: r.tags || [],
    createdAt: r.created_at,
    createdByName: r.created_by_name || null,
    revokedAt: r.revoked_at,
    claimCount: r.claim_count || 0,
    lastClaimedAt: r.last_claimed_at,
  };
}

function generatePortalInviteToken() {
  return crypto.randomBytes(24).toString("hex");
}

export async function createPortalInvite({ tags, createdBy }) {
  const rows = await query(
    "INSERT INTO portal_invites (token, tags, created_by) VALUES ($1,$2,$3) RETURNING *",
    [generatePortalInviteToken(), JSON.stringify(tags || []), createdBy || null]
  );
  const withName = createdBy ? await getUserById(createdBy) : null;
  return portalInviteFromRow({ ...rows[0], created_by_name: withName?.name || null });
}

export async function getPortalInvites() {
  const rows = await query(
    "SELECT pi.*, u.name AS created_by_name FROM portal_invites pi " +
      "LEFT JOIN users u ON u.id = pi.created_by ORDER BY pi.created_at DESC"
  );
  return rows.map(portalInviteFromRow);
}

// Active (non-revoked) invite by its token — used both to preview an
// invite before the signup form is filled in and to actually claim it.
export async function getPortalInviteByToken(token) {
  const rows = await query("SELECT * FROM portal_invites WHERE token = $1 AND revoked_at IS NULL", [token]);
  return rows[0] ? portalInviteFromRow(rows[0]) : null;
}

export async function revokePortalInvite(id) {
  await query("UPDATE portal_invites SET revoked_at = now() WHERE id = $1", [id]);
}

// Turns a claimed invite into a brand-new client-role user — see
// api/portal-invite-claim.js. ON CONFLICT DO NOTHING (rather than
// checking getUserByEmail first) closes the race where the same email
// claims twice at once; either way the caller gets back { error:
// "exists" } instead of a crash. { error: "invalid" } means the token
// itself is unknown or was revoked.
export async function claimPortalInvite({ token, name, email, passwordHash }) {
  const invite = await getPortalInviteByToken(token);
  if (!invite) return { error: "invalid" };

  const rows = await query(
    `INSERT INTO users (name, email, password_hash, role, allowed_tags)
     VALUES ($1,$2,$3,'client',$4)
     ON CONFLICT (email) DO NOTHING RETURNING *`,
    [name, String(email).toLowerCase().trim(), passwordHash, JSON.stringify(invite.tags || [])]
  );
  if (!rows[0]) return { error: "exists" };

  await query("UPDATE portal_invites SET claim_count = claim_count + 1, last_claimed_at = now() WHERE id = $1", [
    invite.id,
  ]);
  return { user: userFromRow(rows[0]) };
}

// ---------- API key (single global credential) ----------
// Exactly one key exists at a time — it's both the Bearer/X-Api-Key
// for programmatic CRM access (see server/auth.js) and the ?token= on
// the public /api/lead-webhook endpoint. There's no per-tag token
// anymore: a lead posted through the webhook carries its own tag in
// the payload instead of the tag being implied by which token was
// used. raw_key is kept in the clear (alongside key_hash, still used
// to verify it) so Settings can always display the current key rather
// than only once at creation.

function apiKeyFromRow(r) {
  return {
    id: r.id,
    key: r.raw_key,
    keyPrefix: r.key_prefix,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    createdByName: r.created_by_name,
  };
}

export async function getApiKey() {
  const rows = await query(
    "SELECT ak.*, u.name AS created_by_name FROM api_keys ak " +
      "LEFT JOIN users u ON u.id = ak.created_by ORDER BY ak.created_at DESC LIMIT 1"
  );
  return rows[0] ? apiKeyFromRow(rows[0]) : null;
}

// Replaces whatever key exists (if any) with a brand-new one —
// covers both "generate the first key" and "regenerate it", since
// only one row is ever allowed to exist.
export async function regenerateApiKey({ key, keyHash, keyPrefix, createdBy }) {
  await query("DELETE FROM api_keys");
  const rows = await query(
    "INSERT INTO api_keys (label, key_hash, key_prefix, raw_key, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    ["CRM API key", keyHash, keyPrefix, key, createdBy || null]
  );
  const created = rows[0];
  const withName = createdBy ? await getUserById(createdBy) : null;
  return apiKeyFromRow({ ...created, created_by_name: withName?.name || null });
}

export async function deleteApiKey() {
  await query("DELETE FROM api_keys");
}

export async function findApiKeyByHash(keyHash) {
  const rows = await query("SELECT * FROM api_keys WHERE key_hash = $1", [keyHash]);
  return rows[0] || null;
}

export async function touchApiKeyLastUsed(id) {
  await query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [id]);
}

// ---------- Soundboard clips ----------
// Shared across the whole team (not per-rep) — recorded once,
// available to anyone on a live call.

function soundboardClipFromRow(r) {
  return {
    id: r.id,
    label: r.label,
    audioData: r.audio_data,
    mimeType: r.mime_type,
    createdByName: r.created_by_name,
    createdAt: r.created_at,
  };
}

export async function getSoundboardClips() {
  const rows = await query(
    "SELECT sc.*, u.name AS created_by_name FROM soundboard_clips sc " +
      "LEFT JOIN users u ON u.id::text = sc.created_by ORDER BY sc.created_at ASC"
  );
  return rows.map(soundboardClipFromRow);
}

export async function createSoundboardClip({ label, audioData, mimeType, createdBy }) {
  const rows = await query(
    "INSERT INTO soundboard_clips (label, audio_data, mime_type, created_by) VALUES ($1,$2,$3,$4) RETURNING *",
    [label, audioData, mimeType, createdBy || null]
  );
  return soundboardClipFromRow(rows[0]);
}

export async function deleteSoundboardClip(id) {
  await query("DELETE FROM soundboard_clips WHERE id = $1", [id]);
}

// ---------- AI Voice tab settings ----------

function aiVoiceSettingsFromRow(r) {
  return {
    anthropicApiKey: r.anthropic_api_key || "",
    deepgramApiKey: r.deepgram_api_key || "",
    elevenlabsApiKey: r.elevenlabs_api_key || "",
    elevenlabsVoiceId: r.elevenlabs_voice_id || "",
    systemPrompt: r.system_prompt || "",
    updatedAt: r.updated_at,
  };
}

export async function getAiVoiceSettings() {
  const rows = await query("SELECT * FROM ai_voice_settings ORDER BY id DESC LIMIT 1");
  return rows[0] ? aiVoiceSettingsFromRow(rows[0]) : null;
}

// Merges `patch` onto whatever's already saved (only the keys actually
// present in it are touched — same "only one row ever" shape as
// regenerateApiKey above, but a merge-then-replace instead of a bare
// replace so, e.g., saving a new Deepgram key doesn't require
// resending the Anthropic key too). Send an empty string for a field
// to clear it back to falling through to its env var.
export async function updateAiVoiceSettings(patch) {
  const existing = (await getAiVoiceSettings()) || {
    anthropicApiKey: "",
    deepgramApiKey: "",
    elevenlabsApiKey: "",
    elevenlabsVoiceId: "",
    systemPrompt: "",
  };
  const merged = {
    anthropicApiKey: "anthropicApiKey" in patch ? patch.anthropicApiKey : existing.anthropicApiKey,
    deepgramApiKey: "deepgramApiKey" in patch ? patch.deepgramApiKey : existing.deepgramApiKey,
    elevenlabsApiKey: "elevenlabsApiKey" in patch ? patch.elevenlabsApiKey : existing.elevenlabsApiKey,
    elevenlabsVoiceId: "elevenlabsVoiceId" in patch ? patch.elevenlabsVoiceId : existing.elevenlabsVoiceId,
    systemPrompt: "systemPrompt" in patch ? patch.systemPrompt : existing.systemPrompt,
  };
  await query("DELETE FROM ai_voice_settings");
  const rows = await query(
    `INSERT INTO ai_voice_settings
       (anthropic_api_key, deepgram_api_key, elevenlabs_api_key, elevenlabs_voice_id, system_prompt, updated_at)
     VALUES ($1,$2,$3,$4,$5, now())
     RETURNING *`,
    [
      merged.anthropicApiKey || null,
      merged.deepgramApiKey || null,
      merged.elevenlabsApiKey || null,
      merged.elevenlabsVoiceId || null,
      merged.systemPrompt || null,
    ]
  );
  return aiVoiceSettingsFromRow(rows[0]);
}

// ---------- Calendars ----------

// Every Google/Outlook account signed in on a calendar, as a JSON array
// on the calendar's own row (`c` must be the calendars alias). Folded
// into the row rather than loaded separately so calendarFromRow stays
// synchronous — server/patientReminders.js builds calendars straight
// from a joined row.
export const CALENDAR_CONNECTIONS_SQL = `COALESCE((
  SELECT json_agg(row_to_json(cc.*) ORDER BY cc.created_at, cc.id)
  FROM calendar_connections cc WHERE cc.calendar_id = c.id
), '[]'::json)`;

export function calendarConnectionFromRow(r, { includeSecrets = false } = {}) {
  const base = {
    id: Number(r.id),
    provider: r.provider,
    email: r.email || null,
    clashCalendarIds: Array.isArray(r.clash_calendar_ids) ? r.clash_calendar_ids.map(String) : [],
    createdAt: r.created_at,
  };
  if (includeSecrets) {
    base.accessToken = r.access_token;
    base.refreshToken = r.refresh_token;
    base.tokenExpiry = r.token_expiry;
  }
  return base;
}

// Calendar settings → Users: the people a round-robin calendar shares
// its bookings between. Each: { id, userId, name, conflicts:
// [{ connectionId, calendarIds }], bookingConnectionId,
// bookingCalendarId (null = main calendar), availability (null = the
// calendar's own hours) }. Empty = an ordinary single-person calendar.
export function cleanCalendarHosts(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const h of raw.slice(0, 20)) {
    if (!h || typeof h !== "object") continue;
    const id = String(h.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const avail = h.availability && typeof h.availability === "object" && !Array.isArray(h.availability) ? h.availability : null;
    out.push({
      id,
      userId: Number.isInteger(Number(h.userId)) && Number(h.userId) > 0 ? Number(h.userId) : null,
      name: String(h.name || "").replace(/[<>\r\n]/g, "").trim().slice(0, 80) || "Team member",
      conflicts: (Array.isArray(h.conflicts) ? h.conflicts : [])
        .map((c) => ({
          connectionId: Number(c?.connectionId),
          calendarIds: (Array.isArray(c?.calendarIds) ? c.calendarIds : []).map(String).filter(Boolean).slice(0, 30),
        }))
        .filter((c) => Number.isInteger(c.connectionId) && c.connectionId > 0)
        .slice(0, 10),
      bookingConnectionId: Number.isInteger(Number(h.bookingConnectionId)) && Number(h.bookingConnectionId) > 0 ? Number(h.bookingConnectionId) : null,
      bookingCalendarId: h.bookingCalendarId ? String(h.bookingCalendarId).slice(0, 300) : null,
      availability: avail,
    });
  }
  return out;
}

export function calendarFromRow(r, { includeSecrets = false } = {}) {
  const connections = (Array.isArray(r.connections) ? r.connections : []).map((c) =>
    calendarConnectionFromRow(c, { includeSecrets })
  );
  // The one account + calendar bookings are added to. The google*/
  // outlook* fields below describe only this target (so exactly one of
  // googleConnected/outlookConnected is ever true) — that's what keeps
  // every existing "create/move/delete the event" call site writing to
  // the single chosen calendar.
  const target = connections.find((c) => c.id === Number(r.booking_connection_id)) || null;
  const bookingCalendarId = target ? r.booking_calendar_id || null : null;
  const base = {
    id: r.id,
    ownerUserId: r.owner_user_id,
    name: r.name,
    slug: r.slug,
    description: r.description || "",
    timezone: r.timezone,
    eventLengthMinutes: r.event_length_minutes,
    bufferMinutes: r.buffer_minutes,
    minNoticeHours: r.min_notice_hours,
    bookingWindowDays: r.booking_window_days,
    maxBookingsPerDay: r.max_bookings_per_day,
    availability: r.availability || {},
    videoConferenceLink: r.video_conference_link || "",
    metaPixelId: r.meta_pixel_id || "",
    requireAttendanceConfirm: Boolean(r.require_attendance_confirm),
    meetingLocation: r.meeting_location || null,
    hostName: r.host_name || "",
    hostPhoto: r.host_photo || null,
    sendCalendarInvite: Boolean(r.send_calendar_invite),
    attendanceConfirmText: r.attendance_confirm_text || "",
    hideLocationNote: Boolean(r.hide_location_note),
    requireLastName: r.require_last_name !== false,
    confirmationWorkflow: r.confirmation_workflow || null,
    connections,
    bookingConnectionId: target ? target.id : null,
    // null = the account's primary (Google) / default (Outlook) calendar.
    bookingCalendarId,
    googleConnected: target?.provider === "google",
    googleEmail: target?.provider === "google" ? target.email : null,
    googleConnectionId: target?.provider === "google" ? target.id : null,
    googleCalendarId: target?.provider === "google" ? bookingCalendarId || "primary" : "primary",
    outlookConnected: target?.provider === "outlook",
    outlookEmail: target?.provider === "outlook" ? target.email : null,
    outlookConnectionId: target?.provider === "outlook" ? target.id : null,
    outlookCalendarId: target?.provider === "outlook" && bookingCalendarId !== "primary" ? bookingCalendarId : null,
    clashCrmCalendarIds: Array.isArray(r.clash_crm_calendar_ids) ? r.clash_crm_calendar_ids.map(Number) : [],
    assignedUserIds: (r.assigned_user_ids || []).map(Number),
    hosts: cleanCalendarHosts(r.hosts),
    syncError: r.sync_error || null,
    syncErrorAt: r.sync_error_at || null,
    active: r.active,
    createdAt: r.created_at,
  };
  // Access/refresh tokens never leave the server — with includeSecrets
  // they're on each entry of `connections`, read only by
  // server/googleCalendar.js / server/outlookCalendar.js.
  return base;
}

function slugifyCalendarName(name) {
  const base = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${base || "calendar"}-${crypto.randomBytes(3).toString("hex")}`;
}

const DEFAULT_AVAILABILITY = {
  mon: [{ start: "09:00", end: "17:00" }],
  tue: [{ start: "09:00", end: "17:00" }],
  wed: [{ start: "09:00", end: "17:00" }],
  thu: [{ start: "09:00", end: "17:00" }],
  fri: [{ start: "09:00", end: "17:00" }],
  sat: [],
  sun: [],
};

export async function getCalendars() {
  const rows = await query(`SELECT c.*, ${CALENDAR_CONNECTIONS_SQL} AS connections FROM calendars c ORDER BY c.created_at ASC`);
  return rows.map((r) => calendarFromRow(r));
}

export async function getCalendarById(id, opts) {
  const rows = await query(`SELECT c.*, ${CALENDAR_CONNECTIONS_SQL} AS connections FROM calendars c WHERE c.id = $1`, [id]);
  return rows[0] ? calendarFromRow(rows[0], opts) : null;
}

// Used by the public booking endpoints — looked up by slug rather
// than id, and only ever needs the row itself (callers decide what
// to expose to the visitor).
export async function getCalendarBySlug(slug, opts) {
  const rows = await query(`SELECT c.*, ${CALENDAR_CONNECTIONS_SQL} AS connections FROM calendars c WHERE c.slug = $1`, [slug]);
  return rows[0] ? calendarFromRow(rows[0], opts) : null;
}

export async function createCalendar({ name, ownerUserId, assignedUserIds = [] }) {
  const slug = slugifyCalendarName(name);
  const rows = await query(
    `INSERT INTO calendars (owner_user_id, name, slug, availability, assigned_user_ids)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [ownerUserId || null, name, slug, JSON.stringify(DEFAULT_AVAILABILITY), JSON.stringify(assignedUserIds.map(Number))]
  );
  return calendarFromRow(rows[0]);
}

// Settings patch from the Calendar settings panel — every field is
// optional so the frontend can save one section (Timezone, Booking
// rules, Availability, …) at a time without resending the rest.
export async function updateCalendar(id, patch) {
  const rows = await query(
    `UPDATE calendars SET
       name = COALESCE($2, name),
       description = COALESCE($3, description),
       timezone = COALESCE($4, timezone),
       event_length_minutes = COALESCE($5, event_length_minutes),
       buffer_minutes = COALESCE($6, buffer_minutes),
       min_notice_hours = COALESCE($7, min_notice_hours),
       booking_window_days = COALESCE($8, booking_window_days),
       -- max_bookings_per_day is nullable *by design* (null = no
       -- limit), so it can't use the COALESCE(new, existing) trick
       -- every other field above uses — that would make "explicitly
       -- clear the limit" indistinguishable from "field wasn't part
       -- of this patch". $9 says which case this is.
       max_bookings_per_day = CASE WHEN $9 THEN $10 ELSE max_bookings_per_day END,
       availability = COALESCE($11::jsonb, availability),
       active = COALESCE($12, active),
       video_conference_link = COALESCE($14, video_conference_link),
       meta_pixel_id = COALESCE($15, meta_pixel_id),
       -- Nullable by design (null = off), so same "was it part of this
       -- patch" flag as max_bookings_per_day. enabled_at records when it
       -- was switched on — the reminder self-heal only ever schedules
       -- bookings made after that, never retroactively messaging
       -- people who booked before.
       confirmation_workflow_enabled_at = CASE
         WHEN NOT $16 THEN confirmation_workflow_enabled_at
         WHEN $17::text IS NULL THEN NULL
         WHEN confirmation_workflow IS NULL THEN now()
         ELSE confirmation_workflow_enabled_at
       END,
       confirmation_workflow = CASE WHEN $16 THEN $17::text ELSE confirmation_workflow END,
       assigned_user_ids = COALESCE($18::jsonb, assigned_user_ids),
       clash_crm_calendar_ids = COALESCE($13::jsonb, clash_crm_calendar_ids),
       -- Where bookings are added: one connected account + one calendar
       -- on it. Both nullable by design (no target / the account's
       -- primary calendar), so same "was it part of this patch" flag as
       -- $9. api/calendars.js checks the account belongs to this calendar.
       booking_connection_id = CASE WHEN $19 THEN $20::int ELSE booking_connection_id END,
       booking_calendar_id = CASE WHEN $19 THEN $21 ELSE booking_calendar_id END,
       require_attendance_confirm = COALESCE($22, require_attendance_confirm),
       meeting_location = CASE WHEN $23 THEN $24::text ELSE meeting_location END,
       host_name = CASE WHEN $25 THEN $26::text ELSE host_name END,
       host_photo = CASE WHEN $27 THEN $28::text ELSE host_photo END,
       send_calendar_invite = COALESCE($29, send_calendar_invite),
       attendance_confirm_text = CASE WHEN $30 THEN $31::text ELSE attendance_confirm_text END,
       hide_location_note = COALESCE($32, hide_location_note),
       require_last_name = COALESCE($33, require_last_name),
       hosts = COALESCE($34::jsonb, hosts)
     WHERE id = $1
     RETURNING id`,
    [
      id,
      patch.name ?? null,
      patch.description ?? null,
      patch.timezone ?? null,
      patch.eventLengthMinutes ?? null,
      patch.bufferMinutes ?? null,
      patch.minNoticeHours ?? null,
      patch.bookingWindowDays ?? null,
      Object.prototype.hasOwnProperty.call(patch, "maxBookingsPerDay"),
      patch.maxBookingsPerDay ?? null,
      patch.availability ? JSON.stringify(patch.availability) : null,
      patch.active ?? null,
      Array.isArray(patch.clashCrmCalendarIds)
        ? JSON.stringify(patch.clashCrmCalendarIds.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== Number(id)).slice(0, 50))
        : null,
      patch.videoConferenceLink ?? null,
      patch.metaPixelId ?? null,
      Object.prototype.hasOwnProperty.call(patch, "confirmationWorkflow"),
      patch.confirmationWorkflow || null,
      Array.isArray(patch.assignedUserIds) ? JSON.stringify(patch.assignedUserIds.map(Number)) : null,
      Object.prototype.hasOwnProperty.call(patch, "bookingConnectionId"),
      patch.bookingConnectionId ? Number(patch.bookingConnectionId) : null,
      (patch.bookingConnectionId && patch.bookingCalendarId) || null,
      typeof patch.requireAttendanceConfirm === "boolean" ? patch.requireAttendanceConfirm : null,
      Object.prototype.hasOwnProperty.call(patch, "meetingLocation"),
      patch.meetingLocation || null,
      Object.prototype.hasOwnProperty.call(patch, "hostName"),
      patch.hostName || null,
      Object.prototype.hasOwnProperty.call(patch, "hostPhoto"),
      patch.hostPhoto || null,
      typeof patch.sendCalendarInvite === "boolean" ? patch.sendCalendarInvite : null,
      Object.prototype.hasOwnProperty.call(patch, "attendanceConfirmText"),
      patch.attendanceConfirmText || null,
      typeof patch.hideLocationNote === "boolean" ? patch.hideLocationNote : null,
      typeof patch.requireLastName === "boolean" ? patch.requireLastName : null,
      Array.isArray(patch.hosts) ? JSON.stringify(cleanCalendarHosts(patch.hosts)) : null,
    ]
  );
  return rows[0] ? getCalendarById(rows[0].id) : null;
}

export async function deleteCalendar(id) {
  await query("DELETE FROM calendars WHERE id = $1", [id]);
}

// ---------- Calendar connections (signed-in Google/Outlook accounts) ----------
// A calendar can have any number of Google and Outlook accounts signed
// in (calendar_connections, one row each). Busy time on each account's
// ticked calendars blocks slots; bookings are added to exactly one
// account + calendar (calendars.booking_connection_id /
// booking_calendar_id).

// Called once an OAuth callback exchanges a code for tokens. Signing in
// to an account that's already connected refreshes its tokens instead
// of adding it twice. Google only returns a refresh_token on the first
// consent (or when prompt=consent forces re-consent) — reconnecting
// without one keeps the old one rather than wiping it out.
// defaultClashIds: calendars a brand-new connection checks for clashes
// (its primary one); left alone on a reconnect. The first account
// connected also becomes where bookings go, if nothing's chosen yet.
export async function upsertCalendarConnection(
  calendarId,
  { provider, email, accessToken, refreshToken, expiry, defaultClashIds = ["primary"] }
) {
  const rows = await query(
    `INSERT INTO calendar_connections
       (calendar_id, provider, email, access_token, refresh_token, token_expiry, clash_calendar_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (calendar_id, provider, (lower(COALESCE(email, '')))) DO UPDATE SET
       email = EXCLUDED.email,
       access_token = EXCLUDED.access_token,
       refresh_token = COALESCE(EXCLUDED.refresh_token, calendar_connections.refresh_token),
       token_expiry = EXCLUDED.token_expiry
     RETURNING *`,
    [calendarId, provider, email || null, accessToken, refreshToken || null, expiry, JSON.stringify(defaultClashIds.map(String))]
  );
  await query(
    `UPDATE calendars SET
       sync_error = NULL,
       sync_error_at = NULL,
       booking_calendar_id = CASE WHEN booking_connection_id IS NULL THEN NULL ELSE booking_calendar_id END,
       booking_connection_id = COALESCE(booking_connection_id, $2)
     WHERE id = $1`,
    [calendarId, rows[0].id]
  );
  return calendarConnectionFromRow(rows[0]);
}

export async function getCalendarConnection(calendarId, connectionId, { includeSecrets = false } = {}) {
  const rows = await query("SELECT * FROM calendar_connections WHERE id = $1 AND calendar_id = $2", [
    Number(connectionId) || 0,
    calendarId,
  ]);
  return rows[0] ? calendarConnectionFromRow(rows[0], { includeSecrets }) : null;
}

// After a token refresh. Microsoft rotates refresh tokens — every
// refresh can hand back a new one — so that's optional here too.
export async function updateCalendarConnectionTokens(connectionId, { accessToken, refreshToken, expiry }) {
  await query(
    `UPDATE calendar_connections SET
       access_token = $2,
       refresh_token = COALESCE($3, refresh_token),
       token_expiry = $4
     WHERE id = $1`,
    [connectionId, accessToken, refreshToken || null, expiry]
  );
}

export async function setCalendarConnectionClashIds(calendarId, connectionId, calendarIds) {
  await query("UPDATE calendar_connections SET clash_calendar_ids = $3::jsonb WHERE id = $1 AND calendar_id = $2", [
    Number(connectionId) || 0,
    calendarId,
    JSON.stringify([...new Set(calendarIds.map(String))].slice(0, 50)),
  ]);
  return getCalendarById(calendarId);
}

// Disconnect = just forget the tokens (doesn't revoke the grant on
// Google's/Microsoft's side). If bookings were going to this account,
// booking_connection_id's ON DELETE SET NULL leaves the calendar with
// no booking target until another one is chosen.
export async function deleteCalendarConnection(calendarId, connectionId) {
  await query("DELETE FROM calendar_connections WHERE id = $1 AND calendar_id = $2", [Number(connectionId) || 0, calendarId]);
  await query("UPDATE calendars SET booking_calendar_id = NULL WHERE id = $1 AND booking_connection_id IS NULL", [calendarId]);
  return getCalendarById(calendarId);
}

// Multiple signed-in accounts per calendar. Until this shipped a
// calendar had at most one Google and one Outlook account, stored on
// its own row (google_* / outlook_* columns), and bookings went to
// both. Those move into calendar_connections here, once: the Google
// account (or the Outlook one, if that's all there was) becomes where
// bookings go, and an Outlook account that was alongside Google keeps
// blocking time through its clash list, so availability doesn't
// change. The legacy columns are cleared afterwards — otherwise
// disconnecting a migrated account would bring it back on the next
// cold start.
async function ensureCalendarConnectionsSchema() {
  // Same reasoning as ensurePatientReminderSchema: one read-only check
  // on every cold start, DDL only when something's missing.
  const [{ ready }] = await query(`
    SELECT to_regclass('public.calendar_connections') IS NOT NULL
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'calendars' AND column_name = 'booking_calendar_id')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'calendar_bookings' AND column_name = 'outlook_event_connection_id')
      AND NOT EXISTS (SELECT 1 FROM calendars WHERE google_connected OR outlook_connected)
      AS ready
  `);
  if (ready) return;
  await query(`
    CREATE TABLE IF NOT EXISTS calendar_connections (
      id SERIAL PRIMARY KEY,
      calendar_id INTEGER NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('google', 'outlook')),
      email TEXT,
      access_token TEXT,
      refresh_token TEXT,
      token_expiry TIMESTAMPTZ,
      -- Calendars on this account whose busy time blocks slots. "primary"
      -- = the account's primary (Google) / default (Outlook) calendar.
      clash_calendar_ids JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ DEFAULT now()
    )
  `);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS calendar_connections_one_per_account
    ON calendar_connections (calendar_id, provider, (lower(COALESCE(email, ''))))
  `);
  await query(`
    ALTER TABLE calendars
      ADD COLUMN IF NOT EXISTS booking_connection_id INTEGER REFERENCES calendar_connections(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS booking_calendar_id TEXT
  `);
  // Which account/calendar each booking's event was actually put on, so
  // cancelling still removes it after the booking target changes.
  await query(`
    ALTER TABLE calendar_bookings
      ADD COLUMN IF NOT EXISTS google_event_connection_id INTEGER,
      ADD COLUMN IF NOT EXISTS google_event_calendar_id TEXT,
      ADD COLUMN IF NOT EXISTS outlook_event_connection_id INTEGER
  `);

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // Concurrent cold starts would otherwise race through the same moves.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('calendar_connections_migration'))");
    await client.query(`
      INSERT INTO calendar_connections (calendar_id, provider, email, access_token, refresh_token, token_expiry, clash_calendar_ids)
      SELECT id, 'google', google_email, google_access_token, google_refresh_token, google_token_expiry,
             COALESCE(clash_google_calendar_ids, '[]'::jsonb)
      FROM calendars WHERE google_connected
      ON CONFLICT DO NOTHING
    `);
    await client.query(`
      INSERT INTO calendar_connections (calendar_id, provider, email, access_token, refresh_token, token_expiry, clash_calendar_ids)
      SELECT id, 'outlook', outlook_email, outlook_access_token, outlook_refresh_token, outlook_token_expiry,
             CASE WHEN google_connected
               THEN COALESCE(clash_outlook_calendar_ids, '[]'::jsonb) || jsonb_build_array(COALESCE(outlook_calendar_id, 'primary'))
               ELSE COALESCE(clash_outlook_calendar_ids, '[]'::jsonb)
             END
      FROM calendars WHERE outlook_connected
      ON CONFLICT DO NOTHING
    `);
    await client.query(`
      UPDATE calendars c SET
        booking_connection_id = cc.id,
        booking_calendar_id = CASE WHEN cc.provider = 'google' THEN NULLIF(c.google_calendar_id, 'primary') ELSE c.outlook_calendar_id END
      FROM calendar_connections cc
      WHERE cc.calendar_id = c.id AND c.booking_connection_id IS NULL
        AND cc.provider = CASE WHEN c.google_connected THEN 'google' ELSE 'outlook' END
        AND lower(COALESCE(cc.email, '')) =
            lower(COALESCE(CASE WHEN c.google_connected THEN c.google_email ELSE c.outlook_email END, ''))
        AND (c.google_connected OR c.outlook_connected)
    `);
    await client.query(`
      UPDATE calendar_bookings b SET google_event_connection_id = cc.id, google_event_calendar_id = c.google_calendar_id
      FROM calendars c JOIN calendar_connections cc
        ON cc.calendar_id = c.id AND cc.provider = 'google' AND lower(COALESCE(cc.email, '')) = lower(COALESCE(c.google_email, ''))
      WHERE b.calendar_id = c.id AND c.google_connected AND b.google_event_id IS NOT NULL AND b.google_event_connection_id IS NULL
    `);
    await client.query(`
      UPDATE calendar_bookings b SET outlook_event_connection_id = cc.id
      FROM calendars c JOIN calendar_connections cc
        ON cc.calendar_id = c.id AND cc.provider = 'outlook' AND lower(COALESCE(cc.email, '')) = lower(COALESCE(c.outlook_email, ''))
      WHERE b.calendar_id = c.id AND c.outlook_connected AND b.outlook_event_id IS NOT NULL AND b.outlook_event_connection_id IS NULL
    `);
    await client.query(`
      UPDATE calendars SET
        google_connected = false, google_access_token = NULL, google_refresh_token = NULL, google_token_expiry = NULL,
        outlook_connected = false, outlook_access_token = NULL, outlook_refresh_token = NULL, outlook_token_expiry = NULL
      WHERE google_connected OR outlook_connected
    `);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- Patient confirmation & reminder workflow ----------
// Opt-in per calendar (calendars.confirmation_workflow, null = off —
// every existing calendar keeps exactly the behavior it had). The
// workflow itself lives in server/patientReminders.js; this is just
// its storage. Purely additive: new nullable columns and new tables,
// nothing existing renamed, retyped or backfilled.
//
// calendar_bookings.status keeps its two existing meanings
// ('confirmed' = booked/active, 'cancelled') — the double-booking
// index, slot availability and the contact sync all key off
// 'confirmed'. Whether the *patient* has confirmed they'll attend is
// tracked separately in attendance_status, so it can never be
// mistaken for (or break) the existing booked state.
async function ensurePatientReminderSchema() {
  // Runs on every cold start, and ALTER TABLE takes a brief exclusive
  // lock even when IF NOT EXISTS makes it a no-op — so once everything
  // below exists (checked with one read-only query), skip it entirely
  // rather than touching calendar_bookings' lock on every function start.
  const [{ ready }] = await query(`
    SELECT to_regclass('public.booking_sms_replies') IS NOT NULL
      AND to_regclass('public.booking_events') IS NOT NULL
      AND to_regclass('public.booking_reminders') IS NOT NULL
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'calendar_bookings' AND column_name = 'meet_link')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'calendars' AND column_name = 'confirmation_workflow_enabled_at')
      AS ready
  `);
  if (ready) return;
  await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS confirmation_workflow TEXT`);
  await query(`ALTER TABLE calendars ADD COLUMN IF NOT EXISTS confirmation_workflow_enabled_at TIMESTAMPTZ`);
  for (const ddl of [
    "attendance_status TEXT",
    "attendance_confirmed_at TIMESTAMPTZ",
    "cancel_reason TEXT",
    "cancelled_at TIMESTAMPTZ",
    // Bumped on every reschedule. Every reminder row is stamped with
    // the version it was scheduled for, so a reminder for an old time
    // can never send after the booking moves.
    "schedule_version INTEGER NOT NULL DEFAULT 1",
    "reschedule_count INTEGER NOT NULL DEFAULT 0",
    "rescheduled_at TIMESTAMPTZ",
    // Set once the 12-hour Y/N request for the current version has
    // gone out — a Y/N reply only acts on a booking that was asked.
    "confirmation_requested_at TIMESTAMPTZ",
    "meet_link TEXT",
  ]) {
    await query(`ALTER TABLE calendar_bookings ADD COLUMN IF NOT EXISTS ${ddl}`);
  }
  // One row per (booking, version, message kind, channel) — the unique
  // constraint is what makes scheduling idempotent: a retried request,
  // a duplicate webhook or a second cron tick can't create a second
  // copy of the same message.
  await query(`
    CREATE TABLE IF NOT EXISTS booking_reminders (
      id SERIAL PRIMARY KEY,
      booking_id INTEGER NOT NULL REFERENCES calendar_bookings(id) ON DELETE CASCADE,
      schedule_version INTEGER NOT NULL,
      kind TEXT NOT NULL,
      channel TEXT NOT NULL,
      send_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      provider_id TEXT,
      provider_status TEXT,
      last_error TEXT,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (booking_id, schedule_version, kind, channel)
    )
  `);
  await query(
    `CREATE INDEX IF NOT EXISTS booking_reminders_due_idx ON booking_reminders (send_at) WHERE status = 'pending'`
  );
  await query(
    `CREATE INDEX IF NOT EXISTS booking_reminders_provider_idx ON booking_reminders (provider_id) WHERE provider_id IS NOT NULL`
  );
  // Audit trail: reminders scheduled/sent/failed/skipped, replies,
  // confirmations, cancellations, reschedules.
  await query(`
    CREATE TABLE IF NOT EXISTS booking_events (
      id SERIAL PRIMARY KEY,
      booking_id INTEGER REFERENCES calendar_bookings(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      detail JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT now()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS booking_events_booking_idx ON booking_events (booking_id, id)`);
  // The inbound message id of every Y/N reply acted on — a webhook
  // delivered twice is recognised and ignored the second time.
  await query(`
    CREATE TABLE IF NOT EXISTS booking_sms_replies (
      message_sid TEXT PRIMARY KEY,
      booking_id INTEGER REFERENCES calendar_bookings(id) ON DELETE SET NULL,
      intent TEXT,
      outcome TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    )
  `);
}

// The most recent Google/Outlook sync failure on a calendar (null
// clears it) — shown as a banner in Calendar settings so a broken
// connection is visible instead of bookings silently not appearing.
export async function setCalendarSyncError(id, message) {
  await query("UPDATE calendars SET sync_error = $2, sync_error_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END WHERE id = $1", [
    id,
    message || null,
  ]);
}

// ---------- Calendar bookings ----------

export function calendarBookingFromRow(r) {
  return {
    id: r.id,
    calendarId: r.calendar_id,
    contactName: r.contact_name,
    contactEmail: r.contact_email,
    contactPhone: r.contact_phone,
    notes: r.notes,
    startTime: r.start_time,
    endTime: r.end_time,
    bookerTimezone: r.booker_timezone,
    status: r.status,
    googleEventId: r.google_event_id,
    outlookEventId: r.outlook_event_id || null,
    googleEventConnectionId: r.google_event_connection_id || null,
    googleEventCalendarId: r.google_event_calendar_id || null,
    outlookEventConnectionId: r.outlook_event_connection_id || null,
    syncError: r.sync_error || null,
    cancelToken: r.cancel_token,
    createdAt: r.created_at,
    // Patient confirmation workflow (server/patientReminders.js) —
    // null/0 on every booking from a calendar without it.
    attendanceStatus: r.attendance_status || null,
    attendanceConfirmedAt: r.attendance_confirmed_at || null,
    cancelReason: r.cancel_reason || null,
    cancelledAt: r.cancelled_at || null,
    scheduleVersion: r.schedule_version || 1,
    rescheduleCount: r.reschedule_count || 0,
    rescheduledAt: r.rescheduled_at || null,
    confirmationRequestedAt: r.confirmation_requested_at || null,
    meetLink: r.meet_link || null,
    hostId: r.host_id || null,
    hostName: r.host_name || null,
  };
}

export async function getCalendarBookings(calendarId) {
  const rows = await query(
    "SELECT * FROM calendar_bookings WHERE calendar_id = $1 ORDER BY start_time DESC",
    [calendarId]
  );
  return rows.map(calendarBookingFromRow);
}

// Every booking (confirmed or cancelled) starting in [fromISO, toISO)
// on the given calendars, with the calendar's name and timezone — for
// the Contacts page's Calendar view, which lays them out by day.
export async function getBookingsInRange(calendarIds, fromISO, toISO) {
  const ids = [...new Set(calendarIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return [];
  const rows = await query(
    `SELECT b.*, c.name AS calendar_name, c.timezone AS calendar_timezone
     FROM calendar_bookings b JOIN calendars c ON c.id = b.calendar_id
     WHERE b.calendar_id = ANY($1::int[]) AND b.start_time >= $2 AND b.start_time < $3
     ORDER BY b.start_time ASC`,
    [ids, fromISO, toISO]
  );
  return rows.map((r) => ({
    id: r.id,
    calendarId: r.calendar_id,
    calendarName: r.calendar_name,
    calendarTimezone: r.calendar_timezone || null,
    contactName: r.contact_name,
    contactEmail: r.contact_email,
    contactPhone: r.contact_phone,
    notes: r.notes,
    startTime: r.start_time,
    endTime: r.end_time,
    bookerTimezone: r.booker_timezone,
    status: r.status,
    cancelReason: r.cancel_reason || null,
  }));
}

// Confirmed bookings overlapping [fromISO, toISO) — treated as busy
// time when computing available slots, on top of whatever Google's
// freebusy API reports (keeps a calendar's own bookings authoritative
// even the moment before Google's copy of the event exists).
// Confirmed bookings across several calendars (a calendar plus the
// other CRM calendars it checks for clashes).
export async function getConfirmedBookingsForCalendars(calendarIds, fromISO, toISO) {
  const ids = [...new Set(calendarIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return [];
  const rows = await query(
    `SELECT * FROM calendar_bookings
     WHERE calendar_id = ANY($1::int[]) AND status = 'confirmed' AND start_time < $3 AND end_time > $2
     ORDER BY start_time ASC`,
    [ids, fromISO, toISO]
  );
  return rows.map(calendarBookingFromRow);
}

export async function getConfirmedBookingsInRange(calendarId, fromISO, toISO) {
  const rows = await query(
    `SELECT * FROM calendar_bookings
     WHERE calendar_id = $1 AND status = 'confirmed' AND start_time < $3 AND end_time > $2
     ORDER BY start_time ASC`,
    [calendarId, fromISO, toISO]
  );
  return rows.map(calendarBookingFromRow);
}

export async function countConfirmedBookingsOnDay(calendarId, dayStartISO, dayEndISO) {
  const [{ count }] = await query(
    `SELECT count(*)::int AS count FROM calendar_bookings
     WHERE calendar_id = $1 AND status = 'confirmed' AND start_time >= $2 AND start_time < $3`,
    [calendarId, dayStartISO, dayEndISO]
  );
  return count;
}

// When each user on a round-robin calendar was last given a booking
// (cancelled ones count — it was still their turn). { hostId: Date }.
export async function getHostLastAssigned(calendarId) {
  const rows = await query(
    `SELECT host_id, MAX(created_at) AS last FROM calendar_bookings
      WHERE calendar_id = $1 AND host_id IS NOT NULL GROUP BY host_id`,
    [calendarId]
  );
  return Object.fromEntries(rows.map((r) => [r.host_id, new Date(r.last)]));
}

export async function createCalendarBooking(b) {
  const cancelToken = crypto.randomBytes(16).toString("hex");
  const rows = await query(
    `INSERT INTO calendar_bookings
       (calendar_id, contact_name, contact_email, contact_phone, notes, start_time, end_time, booker_timezone, cancel_token, allow_overlap, host_id, host_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING *`,
    [
      b.calendarId,
      b.contactName,
      b.contactEmail || null,
      b.contactPhone || null,
      b.notes || null,
      b.startTime,
      b.endTime,
      b.bookerTimezone || null,
      cancelToken,
      Boolean(b.allowOverlap),
      b.hostId || null,
      b.hostName || null,
    ]
  );
  return calendarBookingFromRow(rows[0]);
}

// A lead who books themselves in through a /book/<slug> link (the
// link an automation texted/emailed them, or the one on the tag's
// "Booking links by tag" setting) used to stay "New Lead" / "No
// Answer" on their contact, so setters kept ringing people who were
// already in the client's calendar. This finds the booker's contact
// — by phone (Australian-normalised, same as findContactByPhone) or
// email — and marks it Booked, so the dialler (which skips
// CLOSED_LEAD_STATUSES) stops queuing it.
//
// One person can be a lead under several clients' tags. When some
// tag's booking link points at this calendar, only matches under
// those tags are marked; if none of the matches carry such a tag
// (the link isn't configured, or the lead sits under a differently
// named tag), every match is marked — a missed call is cheaper than
// ringing someone who's already booked.
//
// onlyOpen limits it to New Lead / No Answer, for the backfill: a
// lead a setter has since moved to Not Interested stays where they
// put it. A live booking always wins, since it's the newest signal.
const BOOKING_PHONE_DIGITS_SQL = `regexp_replace(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), '^(61|0)', '')`;

function bookingLinkPointsAtSlug(link, slug) {
  const escaped = String(slug).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`/book/${escaped}(?:[/?#]|$)`, "i").test(String(link || ""));
}

export async function markContactsBookedForBooking(booking, calendar, { onlyOpen = false } = {}) {
  const phoneDigits = normalizeAuPhoneDigits(booking.contactPhone);
  const email = String(booking.contactEmail || "").trim().toLowerCase();
  const usablePhone = phoneDigits.length >= 8 ? phoneDigits : null;
  const usableEmail = email.includes("@") ? email : null;
  if (!usablePhone && !usableEmail) return [];

  const matches = await query(
    `SELECT id, tag, status FROM contacts
     WHERE ($1::text IS NOT NULL AND ${BOOKING_PHONE_DIGITS_SQL} = $1)
        OR ($2::text IS NOT NULL AND lower(trim(COALESCE(email, ''))) = $2)`,
    [usablePhone, usableEmail]
  );
  if (!matches.length) return [];

  const links = await getTagBookingLinks();
  const linkedTags = new Set(
    Object.entries(links)
      .filter(([, link]) => bookingLinkPointsAtSlug(link, calendar.slug))
      .map(([tag]) => tag)
  );
  const inLinkedTags = matches.filter((m) => m.tag && linkedTags.has(m.tag));
  let targets = inLinkedTags.length ? inLinkedTags : matches;
  if (onlyOpen) targets = targets.filter((m) => m.status === "New Lead" || m.status === "No Answer");
  targets = targets.filter((m) => m.status !== "Booked");
  if (!targets.length) return [];

  const when = new Intl.DateTimeFormat("en-AU", {
    timeZone: calendar.timezone || "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(booking.startTime));
  const note = `Booked via ${calendar.name} for ${when}`;
  const rows = await query(
    `UPDATE contacts SET
       status = 'Booked',
       last_contact = 'Today',
       notes = CASE WHEN COALESCE(notes, '') = '' THEN $2 ELSE notes || E'\\n' || $2 END
     WHERE id = ANY($1::int[])
     RETURNING *`,
    [targets.map((t) => t.id), note]
  );
  return rows.map(contactFromRow);
}

// Sets the status of every lead matching a phone number and/or email
// (or an exact id) — for outside systems that know a lead by its
// contact details, not by its CRM id, e.g. a "booked" tag in GHL
// marking the lead Booked here (see api/lead-status.js). Phone is
// matched on its digits with the AU 61/0 prefix stripped, same as
// markContactsBookedForBooking, so "+61 412 345 678" and
// "0412345678" are the same lead. A lead already on that status is
// left alone (and its note isn't appended twice).
export async function setContactStatusByMatch({ id, phone, email, tag, status, note } = {}) {
  const newStatus = coerceLeadStatusOrThrow(status);
  const contactId = Number(id) || null;
  const phoneDigits = normalizeAuPhoneDigits(phone);
  const usablePhone = phoneDigits.length >= 8 ? phoneDigits : null;
  const cleanEmail = String(email || "").trim().toLowerCase();
  const usableEmail = cleanEmail.includes("@") ? cleanEmail : null;
  if (!contactId && !usablePhone && !usableEmail) {
    const err = new Error("Need an id, a phone number or an email to find the lead");
    err.statusCode = 400;
    throw err;
  }

  const matches = await query(
    `SELECT id, status FROM contacts
     WHERE (($1::int IS NOT NULL AND id = $1)
        OR ($2::text IS NOT NULL AND ${BOOKING_PHONE_DIGITS_SQL} = $2)
        OR ($3::text IS NOT NULL AND lower(trim(COALESCE(email, ''))) = $3))
       AND ($4::text IS NULL OR tag = $4)`,
    [contactId, usablePhone, usableEmail, tag ? String(tag).trim() : null]
  );
  // Outside systems can close a lead, never reopen one: a lead the team
  // booked or heard "not interested" from stays that way (see
  // updateContact).
  const reopening = REOPENED_LEAD_STATUSES.includes(newStatus);
  const targets = matches.filter(
    (m) => m.status !== newStatus && !(reopening && CLOSED_LEAD_STATUSES.includes(m.status))
  );
  if (!targets.length) return { matched: matches.length, updated: [] };

  const cleanNote = String(note || "").trim() || null;
  const rows = await query(
    `UPDATE contacts SET
       status = $2,
       last_contact = 'Today',
       notes = CASE
         WHEN $3::text IS NULL THEN notes
         WHEN COALESCE(notes, '') = '' THEN $3
         ELSE notes || E'\\n' || $3
       END
     WHERE id = ANY($1::int[])
     RETURNING *`,
    [targets.map((t) => t.id), newStatus, cleanNote]
  );
  return { matched: matches.length, updated: rows.map(contactFromRow) };
}

export async function setCalendarBookingContactsSynced(id) {
  await query("UPDATE calendar_bookings SET contacts_synced = true WHERE id = $1", [id]);
}

// Catches up every confirmed booking that hasn't been matched to its
// contact yet — the bookings made before markContactsBookedForBooking
// existed, plus any live one whose sync failed. Each booking is only
// ever processed once (contacts_synced), so a setter's later change
// to the contact is never undone by this.
async function syncBookedContactsFromCalendarBookings() {
  const rows = await query(
    `SELECT b.*, c.slug AS calendar_slug, c.name AS calendar_name, c.timezone AS calendar_timezone
     FROM calendar_bookings b JOIN calendars c ON c.id = b.calendar_id
     WHERE b.contacts_synced = false AND b.status = 'confirmed'
     ORDER BY b.created_at ASC`
  );
  if (!rows.length) return;
  let marked = 0;
  for (const r of rows) {
    const updated = await markContactsBookedForBooking(
      calendarBookingFromRow(r),
      { slug: r.calendar_slug, name: r.calendar_name, timezone: r.calendar_timezone },
      { onlyOpen: true }
    );
    marked += updated.length;
    await setCalendarBookingContactsSynced(r.id);
  }
  console.log(`[db] matched ${rows.length} calendar booking(s) to contacts, marked ${marked} lead(s) Booked`);
}

// connectionId / calendarId: which signed-in account (and, for Google,
// which calendar on it) the event went on — see
// ensureCalendarConnectionsSchema.
export async function setCalendarBookingGoogleEventId(id, googleEventId, { connectionId = null, calendarId = null } = {}) {
  await query(
    "UPDATE calendar_bookings SET google_event_id = $2, google_event_connection_id = $3, google_event_calendar_id = $4 WHERE id = $1",
    [id, googleEventId, connectionId, calendarId]
  );
}

export async function setCalendarBookingOutlookEventId(id, outlookEventId, { connectionId = null } = {}) {
  await query("UPDATE calendar_bookings SET outlook_event_id = $2, outlook_event_connection_id = $3 WHERE id = $1", [
    id,
    outlookEventId,
    connectionId,
  ]);
}

export async function setCalendarBookingSyncError(id, message) {
  await query("UPDATE calendar_bookings SET sync_error = $2 WHERE id = $1", [id, message || null]);
}

export async function getCalendarBookingByCancelToken(token) {
  const rows = await query("SELECT * FROM calendar_bookings WHERE cancel_token = $1", [token]);
  return rows[0] ? calendarBookingFromRow(rows[0]) : null;
}

export async function getCalendarBookingById(id) {
  const rows = await query("SELECT * FROM calendar_bookings WHERE id = $1", [id]);
  return rows[0] ? calendarBookingFromRow(rows[0]) : null;
}

export async function cancelCalendarBooking(id, { reason = null } = {}) {
  const rows = await query(
    `UPDATE calendar_bookings
     SET status = 'cancelled', cancel_reason = COALESCE($2, cancel_reason), cancelled_at = COALESCE(cancelled_at, now())
     WHERE id = $1 RETURNING *`,
    [id, reason]
  );
  if (rows[0]) await cancelAutomationRunsForBooking(rows[0].id);
  return rows[0] ? calendarBookingFromRow(rows[0]) : null;
}

// Stops the "Booking Created" automation runs this booking started
// (api/calendar-book.js puts bookingId in their context) so a
// cancelled appointment doesn't keep getting "wait before appointment"
// reminders. Only 'pending' rows — one mid-advance ('processing') is
// caught by advanceAutomationRun's own booking-status check instead.
// Runs from before bookingId was recorded have none and are untouched.
export async function cancelAutomationRunsForBooking(bookingId) {
  await query(
    `UPDATE automation_runs SET status = 'done', last_error = 'booking_cancelled', updated_at = now()
     WHERE status = 'pending' AND context->>'bookingId' = $1`,
    [String(bookingId)]
  );
}

// ---------- Automations ----------

function automationFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    triggerType: r.trigger_type,
    triggerConfig: r.trigger_config || {},
    actions: r.actions || [],
    active: r.active,
    fromName: r.from_name || "",
    createdAt: r.created_at,
  };
}

export async function getAutomations() {
  const rows = await query("SELECT * FROM automations ORDER BY created_at ASC");
  return rows.map(automationFromRow);
}

export async function getAutomationById(id) {
  const rows = await query("SELECT * FROM automations WHERE id = $1", [id]);
  return rows[0] ? automationFromRow(rows[0]) : null;
}

// Only ever called with a real trigger_type by server/automations.js,
// and only for automations actually switched on — an inactive one, or
// one whose builder was never finished (trigger_type still null),
// should never fire.
export async function getActiveAutomationsByTrigger(triggerType) {
  const rows = await query(
    "SELECT * FROM automations WHERE trigger_type = $1 AND active = true ORDER BY created_at ASC",
    [triggerType]
  );
  return rows.map(automationFromRow);
}

export async function createAutomation({ name }) {
  const rows = await query("INSERT INTO automations (name) VALUES ($1) RETURNING *", [name]);
  return automationFromRow(rows[0]);
}

// Same "every field optional" shape as updateCalendar — the builder
// can save the trigger and the actions list independently.
export async function updateAutomation(id, patch) {
  const rows = await query(
    `UPDATE automations SET
       name = COALESCE($2, name),
       trigger_type = COALESCE($3, trigger_type),
       trigger_config = COALESCE($4::jsonb, trigger_config),
       actions = COALESCE($5::jsonb, actions),
       active = COALESCE($6, active),
       from_name = CASE WHEN $7::boolean THEN $8 ELSE from_name END
     WHERE id = $1
     RETURNING *`,
    [
      id,
      patch.name ?? null,
      patch.triggerType ?? null,
      patch.triggerConfig ? JSON.stringify(patch.triggerConfig) : null,
      patch.actions ? JSON.stringify(patch.actions) : null,
      patch.active ?? null,
      // fromName "" clears it (back to the default sender name).
      patch.fromName !== undefined,
      String(patch.fromName ?? "").replace(/[<>"\r\n]/g, "").trim().slice(0, 100),
    ]
  );
  return rows[0] ? automationFromRow(rows[0]) : null;
}

export async function deleteAutomation(id) {
  await query("DELETE FROM automations WHERE id = $1", [id]);
}

// ---------- Automation runs (durable queue for "wait" steps) ----------

function automationRunFromRow(r) {
  return {
    id: r.id,
    automationId: r.automation_id,
    context: r.context || {},
    nextStepIndex: r.next_step_index,
    runAt: r.run_at,
    status: r.status,
    lastError: r.last_error,
    steps: Array.isArray(r.step_log) ? r.step_log : [],
    createdAt: r.created_at,
  };
}

// Adds one entry to a run's step_log: { step, type, to, text, status
// ('sent' | 'failed' | 'skipped'), error, at }.
export async function appendAutomationRunStep(id, entry) {
  await query("UPDATE automation_runs SET step_log = step_log || $2::jsonb WHERE id = $1", [
    id,
    JSON.stringify([entry]),
  ]);
}

export async function createAutomationRun({ automationId, context, runAt }) {
  const rows = await query(
    "INSERT INTO automation_runs (automation_id, context, run_at) VALUES ($1,$2,$3) RETURNING *",
    [automationId, JSON.stringify(context || {}), (runAt || new Date()).toISOString()]
  );
  return automationRunFromRow(rows[0]);
}

// Atomically claims up to `limit` due runs by flipping them to
// 'processing' in one statement — the FOR UPDATE SKIP LOCKED subquery
// is what makes this safe to call concurrently (a trigger firing's
// own immediate advance and the cron poller both call this same
// path), same idea as claimMultilineWinner's atomic UPDATE above,
// just claiming a batch instead of a single winner.
export async function claimDueAutomationRuns(limit = 20) {
  const rows = await query(
    `UPDATE automation_runs SET status = 'processing', updated_at = now()
     WHERE id IN (
       SELECT id FROM automation_runs
       WHERE status = 'pending' AND run_at <= now()
       ORDER BY run_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    [limit]
  );
  return rows.map(automationRunFromRow);
}

// Marks any run that's been sitting at 'processing' for too long as
// 'failed' instead — 'processing' is meant to be a momentary state
// (claimed right before advanceAutomationRun runs, normally resolved
// within seconds), and nothing ever re-claims a 'processing' row, so
// one that gets stuck there (advanceAutomationRun crashing in a way
// that somehow still escaped its own catch-all) would otherwise stay
// stuck forever with no way to tell it apart from one genuinely still
// working. Called alongside processDueAutomationRuns on the same
// schedule.
export async function reapStuckAutomationRuns(olderThanMinutes = 5) {
  await query(
    `UPDATE automation_runs SET status = 'failed', last_error = 'Timed out stuck in processing'
     WHERE status = 'processing' AND updated_at < now() - make_interval(mins => $1)`,
    [olderThanMinutes]
  );
}

// Claims exactly one run by id, the same 'pending' -> 'processing'
// flip as claimDueAutomationRuns but for a run whose id is already
// known (used right after creating one, to advance it immediately
// instead of waiting for the next poll). The WHERE status = 'pending'
// guard is what actually matters here: it's what makes this safe to
// race against claimDueAutomationRuns — whichever of the two gets
// here first wins, and the loser's UPDATE affects zero rows instead
// of both processing the same run's steps twice.
// For the builder's "Recent activity" panel — the only real way to
// answer "did this actually fire" without direct DB access: zero rows
// means the trigger never matched at all (wrong filter, not saved, or
// not active); a 'done' row that didn't seem to do anything points at
// delivery (Resend/Crazytel) rather than the trigger; a 'pending' row
// with a future run_at is just mid-wait, not stuck.
export async function getAutomationRunsByAutomationId(automationId, limit = 20) {
  const rows = await query(
    "SELECT * FROM automation_runs WHERE automation_id = $1 ORDER BY created_at DESC LIMIT $2",
    [automationId, limit]
  );
  return rows.map(automationRunFromRow);
}

export async function claimAutomationRunById(id) {
  const rows = await query(
    "UPDATE automation_runs SET status = 'processing', updated_at = now() WHERE id = $1 AND status = 'pending' RETURNING *",
    [id]
  );
  return rows[0] ? automationRunFromRow(rows[0]) : null;
}

// Advances a claimed run: either reschedules it (more steps left,
// status goes back to 'pending' so a later poll picks it up) or
// closes it out ('done'/'failed').
export async function updateAutomationRunProgress(id, { nextStepIndex, runAt, status, lastError }) {
  await query(
    `UPDATE automation_runs SET
       next_step_index = COALESCE($2, next_step_index),
       run_at = COALESCE($3, run_at),
       status = COALESCE($4, status),
       last_error = COALESCE($5, last_error),
       updated_at = now()
     WHERE id = $1`,
    [
      id,
      nextStepIndex ?? null,
      runAt ? new Date(runAt).toISOString() : null,
      status ?? null,
      lastError ?? null,
    ]
  );
}

// ---------- Tag folders ----------

function tagFolderFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    tagNames: r.tag_names || [],
    position: r.position,
  };
}

export async function getTagFolders() {
  const rows = await query("SELECT * FROM tag_folders ORDER BY position, id");
  return rows.map(tagFolderFromRow);
}

export async function createTagFolder({ name }) {
  const [{ next_position }] = await query("SELECT COALESCE(MAX(position), 0) + 1 AS next_position FROM tag_folders");
  const rows = await query("INSERT INTO tag_folders (name, position) VALUES ($1,$2) RETURNING *", [
    name,
    next_position,
  ]);
  return tagFolderFromRow(rows[0]);
}

export async function updateTagFolder(id, { name, tagNames }) {
  const rows = await query(
    `UPDATE tag_folders SET
       name = COALESCE($2, name),
       tag_names = COALESCE($3::jsonb, tag_names)
     WHERE id = $1
     RETURNING *`,
    [id, name ?? null, tagNames ? JSON.stringify(tagNames) : null]
  );
  return rows[0] ? tagFolderFromRow(rows[0]) : null;
}

export async function deleteTagFolder(id) {
  await query("DELETE FROM tag_folders WHERE id = $1", [id]);
}

// ---------- Tag booking links ----------

// Returns { [tagName]: url } — a tiny map, so the whole thing is
// fetched at once and re-returned after every save.
export async function getTagBookingLinks() {
  const rows = await query("SELECT tag_name, booking_link FROM tag_booking_links WHERE booking_link <> ''");
  return Object.fromEntries(rows.map((r) => [r.tag_name, r.booking_link]));
}

// An empty link clears the tag's row rather than storing a blank.
export async function setTagBookingLink(tagName, bookingLink) {
  const link = String(bookingLink || "").trim();
  if (!link) {
    await query("DELETE FROM tag_booking_links WHERE tag_name = $1", [tagName]);
  } else {
    await query(
      `INSERT INTO tag_booking_links (tag_name, booking_link, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (tag_name) DO UPDATE SET booking_link = EXCLUDED.booking_link, updated_at = now()`,
      [tagName, link]
    );
  }
  return getTagBookingLinks();
}

// ---------- CSM (client success) ----------

const CSM_SEED_CLIENTS = [
  "Cable Co",
  "Elecsol",
  "Anil",
  "Imran",
  "Wilco",
  "Unitree",
  "Veralba",
  "Integral Marketing",
  "Keevo",
  "Loncinis",
  "Edara Systems",
  "Solar Battery Rebate",
  "Fundd",
];

export const CSM_MOODS = ["happy", "satisfied", "neutral", "concerned", "frustrated"];

// Each client's Meta ad account, from the raw data tracker's AD ACCOUNT
// LINK column (trimmed to the account itself — no stale date ranges or
// session ids), and its AD ACCOUNT RULES keyword — leads only count
// from campaigns whose name contains it ("" = all campaigns).
// [names it might go by in CSM, link, keyword].
const adsManager = (act, business = "718995589957678") =>
  `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${act}&business_id=${business}`;
const CSM_AD_ACCOUNTS = [
  [["Cable Co", "Brendon"], adsManager("1407003067618851"), "S.IO"],
  [["Anil", "Solar Direct Shop"], adsManager("1426810695992525"), "S.IO"],
  [["Solar Battery Rebate", "Solar Battery Direct", "Ryan"], adsManager("698402602533485"), "S.IO"],
  [["Veralba", "Daniel"], adsManager("38699507566300044")],
  [["Wilco", "Pascal"], adsManager("1053258310017552"), "S.IO"],
  [["Loving Family Care", "John G"], adsManager("1554206692783434"), "Loving Family Care"],
  [["Eco Pro Cleaning", "Sheh"], adsManager("1414662590624224")],
  [["Lasertronics", "Carl"], adsManager("1427105457364993")],
  [["Patrol Bugs", "Navin"], adsManager("629922297513048", "544866521253077"), "S.IO"],
  [["Elecsol", "Elecsol Electrical"], adsManager("199877392876381")],
  [["Imran", "Khan Legal"], adsManager("889934823992615"), "S.IO"],
  [["Fundd", "Christian"], adsManager("1434876818528338")],
  [["Clicksmith Pro", "Mike Aze"], adsManager("1572526987755616")],
  [["Stop Rent", "Stoprent", "John Zadun"], adsManager("1229782484769445"), "S.IO"],
  [["Goal Finance", "Luke"], adsManager("1424804918570597"), "S.IO"],
  [["Morley", "Prince"], adsManager("459400153174233"), "S.IO"],
];

function csmClientFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
    mood: r.mood || null,
    lastActivityAt: r.last_activity_at || null,
    commentCount: Number(r.comment_count || 0),
    whatsappChatId: r.whatsapp_chat_id || null,
    whatsappChatName: r.whatsapp_chat_name || null,
    adAccountUrl: r.ad_account_url || null,
    adAccountRule: r.ad_account_rule || "",
  };
}

function csmEntryFromRow(r) {
  return {
    id: r.id,
    clientId: r.client_id,
    kind: r.kind,
    text: r.text || "",
    value: r.value,
    author: r.author || "",
    createdAt: r.created_at,
    waId: r.wa_id || null,
  };
}

export async function getCsmClients() {
  const rows = await query(`
    SELECT c.*, s.last_activity_at, COALESCE(s.comment_count, 0) AS comment_count
      FROM csm_clients c
      LEFT JOIN (
        SELECT client_id, max(created_at) AS last_activity_at,
               count(*) FILTER (WHERE kind = 'comment') AS comment_count
          FROM csm_entries GROUP BY client_id
      ) s ON s.client_id = c.id
     ORDER BY lower(c.name)
  `);
  return rows.map(csmClientFromRow);
}

async function getCsmClient(id) {
  const clients = await getCsmClients();
  return clients.find((c) => c.id === Number(id)) || null;
}

function csmFileMeta(r) {
  return { id: r.id, name: r.name, mimeType: r.mime_type, size: r.size };
}

// afterId: only entries added after that one (ids only go up), so the
// timeline's 5s refresh fetches what's new instead of everything.
export async function getCsmEntries(clientId, afterId = 0) {
  const [rows, files] = await Promise.all([
    query("SELECT * FROM csm_entries WHERE client_id = $1 AND id > $2 ORDER BY created_at, id", [clientId, afterId]),
    query(
      `SELECT f.id, f.entry_id, f.name, f.mime_type, f.size
         FROM csm_files f JOIN csm_entries e ON e.id = f.entry_id
        WHERE e.client_id = $1 AND e.id > $2
        ORDER BY f.id`,
      [clientId, afterId]
    ),
  ]);
  const entries = rows.map(csmEntryFromRow);
  const byEntry = new Map();
  for (const f of files) {
    if (!byEntry.has(f.entry_id)) byEntry.set(f.entry_id, []);
    byEntry.get(f.entry_id).push(csmFileMeta(f));
  }
  for (const e of entries) e.files = byEntry.get(e.id) || [];
  return entries;
}

// One attached file's bytes, for GET /api/csm?fileId=.
export async function getCsmFile(id) {
  const rows = await query("SELECT id, name, mime_type, size, data FROM csm_files WHERE id = $1", [id]);
  if (!rows[0]) return null;
  return { ...csmFileMeta(rows[0]), data: rows[0].data };
}

async function addCsmEntry(clientId, { kind, text = "", value = null, author = "" }) {
  const rows = await query(
    "INSERT INTO csm_entries (client_id, kind, text, value, author) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    [clientId, kind, text, value === null ? null : String(value), author]
  );
  return csmEntryFromRow(rows[0]);
}

// Returns { client } or { error } (name missing / already taken).
export async function createCsmClient(name, author) {
  const rows = await query("INSERT INTO csm_clients (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id", [
    name,
  ]);
  if (!rows[0]) return { error: `There's already a client called "${name}".` };
  await addCsmEntry(rows[0].id, { kind: "created", text: "Client added", author });
  return { client: await getCsmClient(rows[0].id) };
}

export async function deleteCsmClient(id) {
  await query("DELETE FROM csm_clients WHERE id = $1", [id]);
}

// The team members who can be @mentioned in CSM comments (everyone
// except client-portal users — client and client_team).
export async function getCsmPeople() {
  const rows = await query(
    "SELECT id, name, email FROM users WHERE COALESCE(role, 'admin') IN ('owner', 'super_admin', 'admin') ORDER BY lower(name), id"
  );
  return rows.map((r) => ({ id: r.id, name: r.name || r.email }));
}

// files: [{ name, mimeType, data: Buffer }]; mentionIds: users tagged
// with @ in the text (each gets a notification).
export async function addCsmComment(clientId, text, author, files = [], mentionIds = []) {
  const entry = await addCsmEntry(clientId, { kind: "comment", text, author });
  for (const userId of mentionIds) {
    await query(
      "INSERT INTO csm_mentions (entry_id, client_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [entry.id, clientId, userId]
    );
  }
  entry.files = [];
  for (const f of files) {
    const rows = await query(
      "INSERT INTO csm_files (entry_id, name, mime_type, size, data) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, mime_type, size",
      [entry.id, f.name, f.mimeType, f.data.length, f.data]
    );
    entry.files.push(csmFileMeta(rows[0]));
  }
  return { entry, client: await getCsmClient(clientId) };
}

// Confidence (0.1–1.0) or mood changes update the client and leave a
// line on its timeline. Returns null if the client doesn't exist.
export async function setCsmConfidence(clientId, confidence, author) {
  const rows = await query("UPDATE csm_clients SET confidence = $2 WHERE id = $1 RETURNING id", [clientId, confidence]);
  if (!rows[0]) return null;
  const entry = await addCsmEntry(clientId, { kind: "confidence", value: confidence.toFixed(1), author });
  return { entry, client: await getCsmClient(clientId) };
}

// Sets (or, with "", clears) the client's ad account link and, when
// given, its campaign keyword rule. Returns the client, or null if it
// doesn't exist.
export async function setCsmAdAccount(clientId, url, rule) {
  const rows = await query(
    `UPDATE csm_clients SET ad_account_url = $2, ad_account_rule = COALESCE($3, ad_account_rule) WHERE id = $1 RETURNING id`,
    [clientId, url, rule === undefined ? null : rule]
  );
  if (!rows[0]) return null;
  await query("DELETE FROM csm_ad_leads WHERE client_id = $1", [clientId]);
  return getCsmClient(clientId);
}

// Cached Meta leads for a client: { accountId, keyword, days, fetchedAt } or null.
export async function getCsmAdLeadsCache(clientId) {
  const rows = await query("SELECT * FROM csm_ad_leads WHERE client_id = $1", [clientId]);
  const r = rows[0];
  return r ? { accountId: r.account_id, keyword: r.keyword, days: r.days, fetchedAt: r.fetched_at } : null;
}

export async function saveCsmAdLeadsCache(clientId, { accountId, keyword, days }) {
  await query(
    `INSERT INTO csm_ad_leads (client_id, account_id, keyword, days, fetched_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (client_id) DO UPDATE SET account_id = $2, keyword = $3, days = $4, fetched_at = now()`,
    [clientId, accountId, keyword, JSON.stringify(days)]
  );
}

export async function setCsmMood(clientId, mood, author) {
  const rows = await query("UPDATE csm_clients SET mood = $2 WHERE id = $1 RETURNING id", [clientId, mood]);
  if (!rows[0]) return null;
  const entry = await addCsmEntry(clientId, { kind: "mood", value: mood, author });
  return { entry, client: await getCsmClient(clientId) };
}

// ---------- CSM ↔ WhatsApp ----------

export async function getCsmClientById(id) {
  return getCsmClient(id);
}

// Links a client to a WhatsApp chat/group (chatId null unlinks it).
export async function linkCsmWhatsApp(clientId, chatId, chatName, author) {
  const rows = await query(
    "UPDATE csm_clients SET whatsapp_chat_id = $2, whatsapp_chat_name = $3 WHERE id = $1 RETURNING id",
    [clientId, chatId || null, chatId ? chatName || null : null]
  );
  if (!rows[0]) return null;
  const entry = await addCsmEntry(clientId, {
    kind: "whatsapp-link",
    text: chatId ? `linked the WhatsApp chat "${chatName || chatId}"` : "unlinked WhatsApp",
    author,
  });
  return { entry, client: await getCsmClient(clientId) };
}

// The CSM clients linked to a WhatsApp chat (usually one).
export async function getCsmClientIdsForChat(chatId) {
  const rows = await query("SELECT id FROM csm_clients WHERE whatsapp_chat_id = $1", [chatId]);
  return rows.map((r) => r.id);
}

// Every linked chat id — so the WhatsApp service knows which chats to
// keep (it stores nothing for the rest).
export async function getLinkedWhatsAppChatIds() {
  const rows = await query("SELECT DISTINCT whatsapp_chat_id FROM csm_clients WHERE whatsapp_chat_id IS NOT NULL");
  return rows.map((r) => r.whatsapp_chat_id);
}

// Stores one WhatsApp message on a client's timeline. Returns the new
// entry, or null if it was already there (same client + message id) —
// in which case an old placeholder sender ("Client") is replaced with
// the real name, if we now have one.
// files: [{ name, mimeType, data: Buffer }]
export async function addCsmWhatsAppMessage({ clientId, waId, direction, author, text, createdAt, files = [] }) {
  const rows = await query(
    `INSERT INTO csm_entries (client_id, kind, text, value, author, created_at, wa_id)
     VALUES ($1, 'whatsapp', $2, $3, $4, $5, $6)
     ON CONFLICT (client_id, wa_id) WHERE wa_id IS NOT NULL DO UPDATE SET author = EXCLUDED.author
       WHERE csm_entries.author IN ('Client', '') AND EXCLUDED.author NOT IN ('Client', '', 'WhatsApp user')
     RETURNING *, (xmax = 0) AS inserted`,
    [clientId, text || "", direction, author || "", createdAt || new Date(), waId]
  );
  if (!rows[0] || !rows[0].inserted) return null;
  const entry = csmEntryFromRow(rows[0]);
  entry.files = [];
  for (const f of files) {
    const saved = await query(
      "INSERT INTO csm_files (entry_id, name, mime_type, size, data) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, mime_type, size",
      [entry.id, f.name, f.mimeType, f.data.length, f.data]
    );
    entry.files.push(csmFileMeta(saved[0]));
  }
  return entry;
}

// ---------- CSM unread WhatsApp messages (per user) ----------

// { total, byClient: { [clientId]: n } } — incoming WhatsApp messages
// this user hasn't seen: newer than when they last opened that client
// and newer than the team's last WhatsApp reply in that chat (replying
// means it was read).
export async function getCsmUnread(userId) {
  const [rows, mentions] = await Promise.all([
    query(
      `WITH last_reply AS (
         SELECT client_id, max(created_at) AS at FROM csm_entries
          WHERE kind = 'whatsapp' AND value = 'out' GROUP BY client_id
       )
       SELECT e.client_id, count(*)::int AS n
         FROM csm_entries e
         LEFT JOIN csm_seen r ON r.client_id = e.client_id AND r.user_id = $1
         LEFT JOIN last_reply lr ON lr.client_id = e.client_id
        WHERE e.kind = 'whatsapp' AND e.value = 'in'
          AND (r.last_read_at IS NULL OR e.created_at > r.last_read_at)
          AND (lr.at IS NULL OR e.created_at > lr.at)
        GROUP BY e.client_id`,
      [userId]
    ),
    getCsmMentions(userId),
  ]);
  const byClient = {};
  let total = 0;
  for (const r of rows) {
    byClient[r.client_id] = r.n;
    total += r.n;
  }
  return { total, byClient, mentions };
}

// Comments where this user was @mentioned and hasn't opened that client
// since: { total, byClient, items: [{ id, clientId, clientName, author, text, createdAt }] }.
async function getCsmMentions(userId) {
  const rows = await query(
    `SELECT m.id, m.client_id, c.name AS client_name, e.author, e.text, e.created_at
       FROM csm_mentions m
       JOIN csm_entries e ON e.id = m.entry_id
       JOIN csm_clients c ON c.id = m.client_id
      WHERE m.user_id = $1 AND m.read_at IS NULL
      ORDER BY e.created_at DESC, m.id DESC`,
    [userId]
  );
  const byClient = {};
  for (const r of rows) byClient[r.client_id] = (byClient[r.client_id] || 0) + 1;
  return {
    total: rows.length,
    byClient,
    items: rows.slice(0, 30).map((r) => ({
      id: r.id,
      clientId: r.client_id,
      clientName: r.client_name,
      author: r.author || "Someone",
      text: r.text || "",
      createdAt: r.created_at,
    })),
  };
}

export async function markCsmRead(userId, clientId) {
  await query(
    `INSERT INTO csm_seen (user_id, client_id, last_read_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id, client_id) DO UPDATE SET last_read_at = now()`,
    [userId, clientId]
  );
  await query("UPDATE csm_mentions SET read_at = now() WHERE user_id = $1 AND client_id = $2 AND read_at IS NULL", [
    userId,
    clientId,
  ]);
}

// ---------- Inbox / Memo (team chats) ----------

export const MEMO_TEAM = "team";
export const memoDmKey = (a, b) => `dm:${Math.min(a, b)}:${Math.max(a, b)}`;

// The other person in a DM, or null for the team chat / a chat this
// user isn't part of.
export function memoOtherUserId(convKey, userId) {
  const m = /^dm:(\d+):(\d+)$/.exec(convKey || "");
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === userId) return b;
  if (b === userId) return a;
  return null;
}

function memoMessageFromRow(r) {
  return {
    id: r.id,
    conv: r.conv_key,
    senderId: r.sender_id,
    author: r.sender_name,
    text: r.text || "",
    via: r.via || null,
    createdAt: r.created_at,
  };
}

// The user's chats: the team chat plus a DM with every other team
// member — each with its last message and how many are unread.
export async function getMemoOverview(userId) {
  const people = (await getCsmPeople()).filter((p) => p.id !== userId);
  const keys = [MEMO_TEAM, ...people.map((p) => memoDmKey(userId, p.id))];
  const rows = await query(
    `SELECT k.conv_key, lm.text, lm.sender_name, lm.sender_id, lm.created_at, lm.file_count,
            (SELECT count(*)::int FROM memo_messages m
              WHERE m.conv_key = k.conv_key AND m.sender_id <> $1
                AND m.created_at > COALESCE(
                  (SELECT last_read_at FROM memo_seen s WHERE s.user_id = $1 AND s.conv_key = k.conv_key),
                  'epoch'::timestamptz)) AS unread
       FROM unnest($2::text[]) AS k(conv_key)
       LEFT JOIN LATERAL (
         SELECT m.text, m.sender_name, m.sender_id, m.created_at,
                (SELECT count(*)::int FROM memo_files f WHERE f.message_id = m.id) AS file_count
           FROM memo_messages m WHERE m.conv_key = k.conv_key ORDER BY m.id DESC LIMIT 1
       ) lm ON true`,
    [userId, keys]
  );
  const byKey = new Map(rows.map((r) => [r.conv_key, r]));
  const summary = (key) => {
    const r = byKey.get(key);
    return {
      unread: r?.unread || 0,
      lastMessage: r?.created_at
        ? { text: r.text || "", author: r.sender_name, fromMe: r.sender_id === userId, files: r.file_count, createdAt: r.created_at }
        : null,
    };
  };
  const conversations = [
    { key: MEMO_TEAM, kind: "team", name: "Team", ...summary(MEMO_TEAM) },
    ...people.map((p) => {
      const key = memoDmKey(userId, p.id);
      return { key, kind: "dm", userId: p.id, name: p.name, ...summary(key) };
    }),
  ];
  return { conversations, unreadTotal: conversations.reduce((n, c) => n + c.unread, 0) };
}

export async function getMemoMessages(convKey, afterId = 0) {
  const [rows, files] = await Promise.all([
    query("SELECT * FROM memo_messages WHERE conv_key = $1 AND id > $2 ORDER BY id LIMIT 1000", [convKey, afterId]),
    query(
      `SELECT f.id, f.message_id, f.name, f.mime_type, f.size FROM memo_files f
         JOIN memo_messages m ON m.id = f.message_id
        WHERE m.conv_key = $1 AND m.id > $2 ORDER BY f.id`,
      [convKey, afterId]
    ),
  ]);
  const byMessage = new Map();
  for (const f of files) {
    if (!byMessage.has(f.message_id)) byMessage.set(f.message_id, []);
    byMessage.get(f.message_id).push(csmFileMeta(f));
  }
  return rows.map((r) => ({ ...memoMessageFromRow(r), files: byMessage.get(r.id) || [] }));
}

// files: [{ name, mimeType, data: Buffer }]; via: "api" when sent
// through the API key on the sender's behalf.
export async function addMemoMessage(convKey, sender, text, files = [], { via = null } = {}) {
  const [row] = await query(
    "INSERT INTO memo_messages (conv_key, sender_id, sender_name, text, via) VALUES ($1, $2, $3, $4, $5) RETURNING *",
    [convKey, sender.id, sender.name, text, via]
  );
  const message = { ...memoMessageFromRow(row), files: [] };
  for (const f of files) {
    const [fr] = await query(
      "INSERT INTO memo_files (message_id, name, mime_type, size, data) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, mime_type, size",
      [row.id, f.name, f.mimeType, f.data.length, f.data]
    );
    message.files.push(csmFileMeta(fr));
  }
  // Sending counts as having read the chat up to now — unless it was
  // sent through the API, which shouldn't clear the owner's unread.
  if (!via) await markMemoRead(sender.id, convKey);
  return message;
}

export async function markMemoRead(userId, convKey) {
  await query(
    `INSERT INTO memo_seen (user_id, conv_key, last_read_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id, conv_key) DO UPDATE SET last_read_at = now()`,
    [userId, convKey]
  );
}

// A file's bytes plus which chat it belongs to (for the access check).
export async function getMemoFile(id) {
  const rows = await query(
    `SELECT f.id, f.name, f.mime_type, f.size, f.data, m.conv_key
       FROM memo_files f JOIN memo_messages m ON m.id = f.message_id WHERE f.id = $1`,
    [id]
  );
  if (!rows[0]) return null;
  return { ...csmFileMeta(rows[0]), data: rows[0].data, conv: rows[0].conv_key };
}

// The CRM owner's account — who the API key speaks as in the Inbox.
export async function getMemoOwner() {
  const rows = await query(
    "SELECT id, name, email FROM users WHERE role = 'owner' ORDER BY (email = $1) DESC, id LIMIT 1",
    [OWNER_EMAILS[0]]
  );
  return rows[0] ? { id: rows[0].id, name: rows[0].name || rows[0].email } : null;
}

// ---------- Proposals ----------
// See api/proposals.js (the admin side) and api/proposal-public.js
// (the lead's signing link).
// Default length of each quarterly videography session on new proposals.
export const VIDEO_SESSION_LENGTH = "3–4 hours (more if needed, at the agency's discretion)";
export const PROPOSAL_STATUSES = ["pending", "signed", "finished"];

function proposalFromRow(r, { withSignature = false } = {}) {
  const p = {
    id: r.id,
    token: r.token,
    name: r.client_name,
    company: r.company,
    amount: r.amount,
    period: r.period,
    payInFull: r.pay_in_full || "",
    includesEmail: !!r.includes_email,
    template: r.template || "standard",
    guaranteeBookings: r.guarantee_bookings || null,
    videographyFee: r.videography_fee || "",
    tiers: Array.isArray(r.tiers) ? r.tiers : [],
    offerNote: r.offer_note || "",
    gstIncluded: !!r.gst_included,
    includesVideography: !!r.includes_videography,
    videoSessionLength: r.video_session_length || "",
    expectedBookings: r.expected_bookings || "",
    status: r.status,
    signedDate: r.signed_date || "",
    signedAt: r.signed_at,
    createdAt: r.created_at,
    createdByName: r.created_by_name || null,
  };
  if (withSignature) p.signatureImage = r.signature_image || null;
  return p;
}

export async function getProposals() {
  const rows = await query(
    `SELECT p.id, p.token, p.client_name, p.company, p.amount, p.period, p.pay_in_full, p.includes_email, p.template, p.guarantee_bookings, p.videography_fee, p.tiers, p.offer_note, p.gst_included, p.includes_videography, p.video_session_length, p.expected_bookings,
            p.status, p.signed_date, p.signed_at, p.created_at, u.name AS created_by_name
       FROM proposals p LEFT JOIN users u ON u.id = p.created_by
      ORDER BY p.created_at DESC`
  );
  return rows.map((r) => proposalFromRow(r));
}

export const PROPOSAL_TEMPLATE_KEYS = ["standard", "videography", "appointment", "tiers"];
const templateKey = (t) => (PROPOSAL_TEMPLATE_KEYS.includes(t) ? t : "standard");

const guaranteeValue = (g) => (Number.isInteger(Number(g)) && Number(g) > 0 && Number(g) <= 1000 ? Number(g) : null);

const feeValue = (v) => String(v ?? "").replace(/[^0-9.]/g, "").slice(0, 20) || null;

// Pricing Tiers: up to 6 { months (1–36), price } options.
export function cleanProposalTiers(raw) {
  if (!Array.isArray(raw)) return null;
  const out = raw
    .map((t) => ({ months: Math.round(Number(t?.months)), price: String(t?.price ?? "").replace(/[^0-9.]/g, "").slice(0, 20) }))
    .filter((t) => t.months >= 1 && t.months <= 36 && t.price)
    .slice(0, 6);
  return out.length ? out : null;
}
// "10-40", "10 to 40", "20" — digits, dashes, spaces and "to" only.
const expectedValue = (v) => {
  const s = String(v ?? "").trim().slice(0, 20);
  return /^[0-9][0-9\s\-–to+]*$/i.test(s) ? s : null;
};
const offerValue = (v) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, 1000) || null;

export async function createProposal({ name, company, amount, period, payInFull, includesEmail, template, guaranteeBookings, videographyFee, tiers, offerNote, gstIncluded, expectedBookings, includesVideography, createdBy }) {
  const rows = await query(
    `INSERT INTO proposals (token, client_name, company, amount, period, pay_in_full, includes_email, created_by, template, guarantee_bookings, videography_fee, tiers, offer_note, gst_included, expected_bookings, includes_videography)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16) RETURNING *`,
    [
      crypto.randomBytes(18).toString("base64url"),
      name,
      company,
      amount,
      period,
      payInFull || null,
      !!includesEmail,
      createdBy || null,
      templateKey(template),
      guaranteeValue(guaranteeBookings),
      feeValue(videographyFee),
      cleanProposalTiers(tiers) ? JSON.stringify(cleanProposalTiers(tiers)) : null,
      offerValue(offerNote),
      !!gstIncluded,
      expectedValue(expectedBookings),
      !!includesVideography,
    ]
  );
  return proposalFromRow(rows[0]);
}

// Pricing on a proposal that hasn't been signed yet. A signed proposal
// stays as the lead agreed to it.
export async function updateProposal(id, { amount, period, payInFull, includesEmail, template, guaranteeBookings, videographyFee, tiers, offerNote, gstIncluded, expectedBookings, includesVideography }) {
  const rows = await query(
    `UPDATE proposals
        SET amount = $2, period = $3, pay_in_full = $4, includes_email = $5,
            template = COALESCE($6, template),
            guarantee_bookings = CASE WHEN $7 THEN $8::int ELSE guarantee_bookings END,
            videography_fee = CASE WHEN $9 THEN $10 ELSE videography_fee END,
            tiers = CASE WHEN $11 THEN $12::jsonb ELSE tiers END,
            offer_note = CASE WHEN $13 THEN $14 ELSE offer_note END,
            gst_included = COALESCE($15, gst_included),
            expected_bookings = CASE WHEN $16 THEN $17 ELSE expected_bookings END,
            includes_videography = COALESCE($18, includes_videography),
            updated_at = now()
      WHERE id = $1 AND status = 'pending'
      RETURNING *`,
    [
      id, amount, period, payInFull || null, !!includesEmail, template ? templateKey(template) : null,
      guaranteeBookings !== undefined, guaranteeValue(guaranteeBookings),
      videographyFee !== undefined, feeValue(videographyFee),
      tiers !== undefined, cleanProposalTiers(tiers) ? JSON.stringify(cleanProposalTiers(tiers)) : null,
      offerNote !== undefined, offerValue(offerNote),
      typeof gstIncluded === "boolean" ? gstIncluded : null,
      expectedBookings !== undefined, expectedValue(expectedBookings),
      typeof includesVideography === "boolean" ? includesVideography : null,
    ]
  );
  return rows[0] ? proposalFromRow(rows[0]) : null;
}

export async function setProposalStatus(id, status) {
  const rows = await query(
    "UPDATE proposals SET status = $2, updated_at = now() WHERE id = $1 RETURNING *",
    [id, status]
  );
  return rows[0] ? proposalFromRow(rows[0]) : null;
}

export async function deleteProposal(id) {
  await query("DELETE FROM proposals WHERE id = $1", [id]);
}

export async function getProposalByToken(token) {
  const rows = await query("SELECT * FROM proposals WHERE token = $1", [token]);
  return rows[0] ? proposalFromRow(rows[0], { withSignature: true }) : null;
}

// Only a still-pending proposal can be signed, and only once — the
// WHERE clause makes two signings racing each other a no-op for the
// second. Returns null when it wasn't pending (already signed, or gone).
export async function signProposal(token, { image, date, ip }) {
  const rows = await query(
    `UPDATE proposals
        SET status = 'signed', signature_image = $2, signed_date = $3, signed_at = now(),
            signer_ip = $4, updated_at = now()
      WHERE token = $1 AND status = 'pending'
      RETURNING *`,
    [token, image, date, ip || null]
  );
  return rows[0] ? proposalFromRow(rows[0], { withSignature: true }) : null;
}

// ---------- Archived tags ----------

export async function getArchivedTags() {
  const rows = await query("SELECT tag FROM archived_tags ORDER BY tag");
  return rows.map((r) => r.tag);
}

export async function archiveTag(tag) {
  await query("INSERT INTO archived_tags (tag) VALUES ($1) ON CONFLICT DO NOTHING", [tag]);
}

export async function unarchiveTag(tag) {
  await query("DELETE FROM archived_tags WHERE tag = $1", [tag]);
}

// ---------- Contacts tabs (added before their first lead) ----------

// New clients' tabs, named exactly like their tab on the CLIENT LEAD
// LIST sheet, so the morning sync's leads land in them.
const NEW_CONTACT_TABS = [
  "138 - ISO Council - AU Broad",
  "139 - Link Coaching - Book Writing",
  "140 - Workspace Co Outsourcing - Tradie Admin VA",
  "141 - Weyworth Group - Excavation",
  "142 - Independent Mini Dig Services - Free Inspection",
];

// Names in NEW_CONTACT_TABS are filled in here, once per server
// instance (the schema chain is skipped once it has run, so a name
// added to the list later would otherwise never appear).
let contactTabsSeeded = null;
export async function getContactTabs() {
  if (!contactTabsSeeded) {
    contactTabsSeeded = query(
      "INSERT INTO contact_tabs (name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING",
      [NEW_CONTACT_TABS]
    ).catch((err) => {
      contactTabsSeeded = null;
      throw err;
    });
  }
  await contactTabsSeeded;
  const rows = await query("SELECT name FROM contact_tabs ORDER BY name");
  return rows.map((r) => r.name);
}

export async function addContactTab(name) {
  await query("INSERT INTO contact_tabs (name) VALUES ($1) ON CONFLICT DO NOTHING", [name]);
  return getContactTabs();
}
