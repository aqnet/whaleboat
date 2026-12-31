// Long-running AIS recorder: Open Waters WebSocket -> Supabase. It also polls
// Acartia's whale sightings feed into `whale_sightings`, so reports are kept
// even when nobody has the map open (the feed only covers ~7 days).
//
// The always-on counterpart of scripts/ais-sample.ts. Runs in Docker on the
// free-tier VM (deploy/vm/, specs/deployment-plan.md); also works as a Cloud
// Run service. It holds one outbound WebSocket,
// batches position reports and vessel details, and writes them with the
// ingest_ais() function (db/migrations/*_ais_positions.sql).
//
//   node services/recorder/recorder.ts
//
// Environment:
//   OPENWATERS_API_TOKEN, SUPABASE_URL, SUPABASE_SECRET_KEY   required; or
//              *_FILE variants pointing at files that hold the values
//   AIS_BBOX   "south,west,north,east"; default is the puget-sound box plus
//              the whale-watch box from scripts/ais-sample.ts
//   PORT       if set (Cloud Run *service*), serves a health check on it
//   AIS_CONTACT  URL or email address sent to Open Waters in the User-Agent.
//              They refuse clients without one from 2027-02-01.
//   OPENWATERS_URL   override the stream endpoint (tests)
//   ACARTIA_URL     override the whale sightings feed (tests); "off" disables it
//   ACARTIA_POLL_MS override the 15-minute poll interval (tests)
//   AIS_STALE_MS    override the 3-minute silence limit (tests)
//   AIS_BACKOFF_MAX_MS  override the 60-second reconnect delay cap (tests)
//   SECRET_WAIT_MS  how long to wait for a *_FILE to become readable (default 60 s)
//
// No dependencies: Node >= 22.18 runs this file directly and has WebSocket
// and fetch built in. Logs are JSON lines, which Cloud Logging parses.

import { readFileSync } from "node:fs";
import { createServer } from "node:http";

type BBox = [[number, number], [number, number]]; // [[lat, lon] SW, [lat, lon] NE]

// Port Angeles east to Everett, Tacoma north to the San Juans.
const DEFAULT_BBOX: BBox = [[47.22, -123.6], [48.8, -122.15]];

const MESSAGE_TYPES = [
  "PositionReport",
  "StandardClassBPositionReport",
  "ExtendedClassBPositionReport",
  "ShipStaticData",
  "StaticDataReport",
];

const FLUSH_MS = 5_000;
const HEARTBEAT_MS = 5 * 60_000;
// The feed can go quiet without closing the socket. Traffic in this box never
// stops for this long, so silence means the connection is dead.
const STALE_MS = Number(process.env.AIS_STALE_MS) || 3 * 60_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = Number(process.env.AIS_BACKOFF_MAX_MS) || 60_000;
// Bounds memory if Supabase is unreachable: oldest positions are dropped first.
const MAX_PENDING = 50_000;
// The feed keeps ~7 days, so a missed poll or two loses nothing.
const WHALES_MS = Number(process.env.ACARTIA_POLL_MS) || 15 * 60_000;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, extra: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, ...extra, time: new Date().toISOString() }));
}

// NAME_FILE (a path) takes precedence over NAME, so a host can hand secrets
// over as files in memory rather than as container environment variables,
// which Docker writes to disk.
//
// On the VM, Docker restarts the old container at boot while the startup
// script is still writing those files (they live in /run, which is empty
// after a reboot). So a missing or unreadable file is waited for, briefly,
// rather than crashing on it.
async function required(name: string): Promise<string> {
  const file = process.env[`${name}_FILE`];
  let v = process.env[name];
  if (file) {
    const deadline = Date.now() + (Number(process.env.SECRET_WAIT_MS) || 60_000);
    let warned = false;
    for (;;) {
      try {
        v = readFileSync(file, "utf8").trim();
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if ((code !== "ENOENT" && code !== "EACCES") || Date.now() > deadline) {
          log("ERROR", `Cannot read ${name}_FILE`, { file, error: String(err) });
          process.exit(1);
        }
        if (!warned) log("WARNING", `Waiting for ${name}_FILE to become readable`, { file, code });
        warned = true;
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  }
  if (!v) {
    log("ERROR", `Missing environment variable ${name}`);
    process.exit(1);
  }
  return v;
}

function parseBBox(s: string | undefined): BBox {
  if (!s) return DEFAULT_BBOX;
  const [south, west, north, east] = s.split(",").map(Number);
  if ([south, west, north, east].some(Number.isNaN) || south >= north || west >= east) {
    log("ERROR", `AIS_BBOX must be "south,west,north,east", got "${s}"`);
    process.exit(1);
  }
  return [[south, west], [north, east]];
}

const AIS_TOKEN = await required("OPENWATERS_API_TOKEN");
const SUPABASE_URL = await required("SUPABASE_URL");
const SUPABASE_KEY = await required("SUPABASE_SECRET_KEY");
const BBOX = parseBBox(process.env.AIS_BBOX);
const AIS_CONTACT = process.env.AIS_CONTACT?.trim();
const USER_AGENT = `ais-recorder/1.0${AIS_CONTACT ? ` (${AIS_CONTACT})` : ""}`;
const ACARTIA_URL = process.env.ACARTIA_URL ?? "https://acartia.io/api/v1/sightings/current";

// --- State --------------------------------------------------------------------

type PositionRow = { mmsi: number; t: number; lon: number; lat: number; sog: number | null; cog: number | null; source: string };
type VesselRow = { mmsi: number; name: string | null; cls: "A" | "B" | null; ship_type: number | null; length_m: number | null };

let pending: PositionRow[] = [];
// Only vessels with something new to say since the last flush. ingest_ais()
// merges fields, so a row of nulls never erases what the database knows.
let dirty = new Map<number, VesselRow>();

const stats = { messages: 0, stored: 0, dropped: 0, writeErrors: 0, reconnects: 0, whaleSightings: 0, whaleErrors: 0 };
let lastMessageAt = 0;
let lastStoreOkAt = 0;

function dimLength(d: { A?: number; B?: number } | undefined): number | null {
  const len = (d?.A ?? 0) + (d?.B ?? 0);
  return len > 0 ? len : null;
}

function vessel(mmsi: number): VesselRow {
  let v = dirty.get(mmsi);
  if (!v) dirty.set(mmsi, (v = { mmsi, name: null, cls: null, ship_type: null, length_m: null }));
  return v;
}

// One Open Waters event (https://openwaters.io/api/ais/#event). Which sources
// may be stored is decided in the database, by ais_source_excluded().
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw feed JSON; fields are checked where used
function handle(ev: any) {
  const type: string = ev.msg_type;
  const mmsi: number = ev.mmsi;
  // /v1 has no message-type filter: base stations, buoys etc. arrive too.
  if (!mmsi || !MESSAGE_TYPES.includes(type)) return;
  const v = vessel(mmsi);
  const body = ev.message ?? {};
  // Messages rebuilt from a JSON source can use the Class A types for a Class B
  // boat, so only messages heard over the air say which class it is.
  const heard = !ev.synthesized;

  if (type === "PositionReport" || type === "StandardClassBPositionReport" || type === "ExtendedClassBPositionReport") {
    if (heard) v.cls = type === "PositionReport" ? "A" : "B";
    const t = Date.parse(ev.time) / 1000;
    // With position_at, lat/lon come from an earlier message, not this one.
    if (typeof ev.lat === "number" && typeof ev.lon === "number" && !ev.position_at && Number.isFinite(t)) {
      pending.push({
        mmsi,
        t,
        lon: ev.lon,
        lat: ev.lat,
        sog: typeof body.Sog === "number" && body.Sog < 102.3 ? body.Sog : null,
        cog: typeof body.Cog === "number" && body.Cog < 360 ? body.Cog : null,
        // The kind of source ("station", "udp", "aishub"...), without its id.
        source: `openwaters:${String(ev.source ?? "unknown").split(":")[0]}`,
      });
    }
    if (type === "ExtendedClassBPositionReport") {
      v.name = (body.Name ?? "").trim() || v.name;
      v.ship_type = body.Type || v.ship_type;
      v.length_m = dimLength(body.Dimension) ?? v.length_m;
    }
  } else if (type === "ShipStaticData") {
    if (heard) v.cls ??= "A";
    v.name = (body.Name ?? "").trim() || v.name;
    v.ship_type = body.Type || v.ship_type;
    v.length_m = dimLength(body.Dimension) ?? v.length_m;
  } else if (type === "StaticDataReport") {
    if (heard) v.cls ??= "B";
    if (body.ReportA?.Valid) v.name = (body.ReportA.Name ?? "").trim() || v.name;
    if (body.ReportB?.Valid) {
      v.ship_type = body.ReportB.ShipType || v.ship_type;
      v.length_m = dimLength(body.ReportB.Dimension) ?? v.length_m;
    }
  }
}

// --- Supabase -----------------------------------------------------------------

let flushing = false;

async function flush() {
  if (flushing || (!pending.length && !dirty.size)) return;
  flushing = true;
  const positions = pending;
  const vessels = dirty;
  pending = [];
  dirty = new Map();
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/ingest_ais`, {
      method: "POST",
      headers: { apikey: SUPABASE_KEY, "content-type": "application/json" },
      body: JSON.stringify({ p_positions: positions, p_vessels: [...vessels.values()] }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
    stats.stored += positions.length;
    lastStoreOkAt = Date.now();
  } catch (err) {
    // Put the batch back for the next attempt, newest data winning if memory is tight.
    stats.writeErrors++;
    pending = positions.concat(pending);
    if (pending.length > MAX_PENDING) {
      stats.dropped += pending.length - MAX_PENDING;
      pending = pending.slice(-MAX_PENDING);
    }
    for (const [mmsi, v] of vessels) if (!dirty.has(mmsi)) dirty.set(mmsi, v);
    log("ERROR", "Supabase write failed", { error: String(err), pending: pending.length });
  } finally {
    flushing = false;
  }
}

// --- Whale sightings (Acartia) ---------------------------------------------------
// Keep in step with parseAcartia() and toRow() in web/lib/acartia.ts, which
// reads this table and also writes to it when the map is opened.

const WHALE_BOUNDS = { south: 45.5, north: 51, west: -128, east: -121.5 };

function speciesOf(type: string): string {
  const t = type.toLowerCase();
  if (/orca|killer/.test(t)) return "Orca";
  if (/humpback/.test(t)) return "Humpback";
  if (/gr[ae]y/.test(t)) return "Gray whale";
  return "Other";
}

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw Acartia JSON; fields are checked where used
function whaleRow(r: any) {
  const lat = num(r?.latitude);
  const lon = num(r?.longitude);
  // `created` is "YYYY-MM-DD HH:MM:SS" in UTC.
  const m = typeof r?.created === "string" ? r.created.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/) : null;
  const ms = m ? Date.parse(`${m[1]}T${m[2]}Z`) : NaN;
  const id = r?.entry_id ?? r?.ssemmi_id;
  if (lat == null || lon == null || Number.isNaN(ms) || !id) return null;
  if (lat < WHALE_BOUNDS.south || lat > WHALE_BOUNDS.north || lon < WHALE_BOUNDS.west || lon > WHALE_BOUNDS.east) return null;
  const label = typeof r.type === "string" && r.type.trim() ? r.type.trim() : "Unspecified";
  const count = num(r.no_sighted);
  return {
    id: String(id),
    source: "acartia",
    seen_at: new Date(ms).toISOString(),
    species: speciesOf(label),
    label,
    count: count && count > 0 ? count : null,
    lat,
    lon,
    verified: r.trusted === 1 || r.trusted === true,
    comments: typeof r.data_source_comments === "string" ? r.data_source_comments.trim() : "",
    photo_url: typeof r.photo_url === "string" && /^https:\/\//.test(r.photo_url) ? r.photo_url : null,
  };
}

// What was last stored for each report in the feed, so a poll only sends
// reports that are new or have changed (each poll sees the whole week).
let whalesSent = new Map<string, string>();

async function pollWhales() {
  try {
    const feed = await fetch(ACARTIA_URL, { headers: { "user-agent": "whaleboat-recorder/0.1" }, signal: AbortSignal.timeout(30_000) });
    if (!feed.ok) throw new Error(`Acartia ${feed.status} ${feed.statusText}`);
    const body = await feed.json();
    if (!Array.isArray(body)) throw new Error("Acartia: unexpected response shape");
    const all = body.map(whaleRow).filter((r) => r != null);
    const rows = all.filter((r) => whalesSent.get(r.id) !== JSON.stringify(r));
    if (rows.length) {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/whale_sightings?on_conflict=id`, {
        method: "POST",
        headers: { apikey: SUPABASE_KEY, "content-type": "application/json", prefer: "resolution=merge-duplicates" },
        body: JSON.stringify(rows),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`Supabase ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
    // Forget reports that have aged out of the feed.
    whalesSent = new Map(all.map((r) => [r.id, JSON.stringify(r)]));
    stats.whaleSightings += rows.length;
    if (rows.length) log("INFO", "Whale sightings stored", { count: rows.length, in_feed: all.length });
  } catch (err) {
    stats.whaleErrors++;
    log("WARNING", "Whale sightings poll failed", { error: String(err) });
  }
}

// --- Open Waters ------------------------------------------------------------------

let ws: WebSocket | null = null;
let backoff = BACKOFF_MIN_MS;
let stopping = false;
// When the current socket was opened or last heard from. Drives the stale
// check, so an attempt that never opens is abandoned too.
let lastAliveAt = 0;
let startedAt = 0;
const decoder = new TextDecoder();

function connect() {
  if (stopping) return;
  const socket = new WebSocket(process.env.OPENWATERS_URL ?? "wss://ais.openwaters.io/v1/stream", {
    // Node's WebSocket takes headers; the DOM type doesn't know that.
    headers: { authorization: `Bearer ${AIS_TOKEN}`, "user-agent": USER_AGENT },
  } as unknown as string[]);
  socket.binaryType = "arraybuffer";
  ws = socket;
  lastAliveAt = startedAt = Date.now();

  socket.addEventListener("open", () => {
    // The snapshot replays every vessel's last known state, which fills the gap
    // a restart leaves. Repeats of stored positions are ignored by ingest_ais(),
    // or by the web app when the replay has rounded their time to the second.
    socket.send(JSON.stringify({ type: "subscribe", bbox: [BBOX.flat()], snapshot: true }));
    lastMessageAt = lastAliveAt = Date.now();
    log("INFO", "Connected to Open Waters", { bbox: BBOX });
  });

  socket.addEventListener("message", (ev) => {
    const text = typeof ev.data === "string" ? ev.data : decoder.decode(ev.data as ArrayBuffer);
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type === "error") {
      log("ERROR", "Open Waters error", { error: msg.error });
      replace(socket, "Open Waters error; reconnecting");
      return;
    }
    if (msg.type !== "event") return; // "welcome"
    stats.messages++;
    lastMessageAt = lastAliveAt = Date.now();
    handle(msg);
  });

  // A failed handshake fires "error" and, in Node 22, sometimes never "close".
  // Waiting for "close" left the recorder stuck for six days (2026-10-07), so
  // an error replaces the socket by itself.
  socket.addEventListener("error", (ev) => {
    log("WARNING", "WebSocket error", { error: (ev as ErrorEvent).message ?? ev.type });
    replace(socket, "Open Waters socket failed; reconnecting");
  });

  socket.addEventListener("close", (ev) => {
    replace(socket, "Open Waters socket closed; reconnecting", { code: ev.code, reason: ev.reason });
  });
}

// Drops `socket` and schedules a new connection. Every path that gives up on a
// socket comes through here; it acts once per socket, whichever comes first.
function replace(socket: WebSocket, message: string, extra: Record<string, unknown> = {}) {
  if (ws !== socket) return;
  ws = null;
  try {
    socket.close();
  } catch {}
  if (stopping) return;
  // A connection that lasted a while was healthy: start the backoff over.
  if (Date.now() - startedAt > 60_000) backoff = BACKOFF_MIN_MS;
  const wait = Math.round(backoff * (0.5 + Math.random()));
  backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  stats.reconnects++;
  log("WARNING", message, { ...extra, wait_ms: wait });
  setTimeout(connect, wait);
}

// --- Timers -------------------------------------------------------------------

setInterval(flush, FLUSH_MS);

setInterval(() => {
  if (ws && Date.now() - lastAliveAt > STALE_MS) {
    log("WARNING", "No AIS messages recently; forcing a reconnect", { quiet_s: Math.round((Date.now() - lastAliveAt) / 1000) });
    replace(ws, "Stale Open Waters socket replaced; reconnecting");
  }
}, Math.min(30_000, STALE_MS / 2));

if (ACARTIA_URL !== "off") {
  setInterval(pollWhales, WHALES_MS);
  setTimeout(pollWhales, 2_000);
}

// The alert policy in the deployment plan fires when these stop arriving.
setInterval(() => {
  log("INFO", "heartbeat", {
    ...stats,
    pending: pending.length,
    last_message_age_s: lastMessageAt ? Math.round((Date.now() - lastMessageAt) / 1000) : null,
    last_store_age_s: lastStoreOkAt ? Math.round((Date.now() - lastStoreOkAt) / 1000) : null,
  });
}, HEARTBEAT_MS);

// Cloud Run sends SIGTERM, then SIGKILL 10 s later.
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log("INFO", `${signal} received; flushing and exiting`, { pending: pending.length });
  try {
    ws?.close();
  } catch {}
  const deadline = Date.now() + 8_000;
  while (flushing && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  await flush();
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// A Cloud Run service (unlike a worker pool) must listen on PORT. The check
// fails while the feed is stale, so a stuck instance gets replaced.
if (process.env.PORT) {
  createServer((_req, res) => {
    const healthy = lastMessageAt > 0 && Date.now() - lastMessageAt < STALE_MS * 2;
    res.writeHead(healthy ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ healthy, ...stats, pending: pending.length }));
  }).listen(Number(process.env.PORT));
}

log("INFO", "Recorder starting", { bbox: BBOX });
if (!AIS_CONTACT) log("WARNING", "AIS_CONTACT is not set; Open Waters refuses clients without a contact from 2027-02-01");
connect();
