// End-to-end tests for the recorder: runs the real process against stand-in
// Open Waters (WebSocket) and Supabase (HTTP) servers. No network, no secrets.
//
//   node --test services/recorder/
//
// Uses only Node built-ins, like the recorder itself. Takes ~20 s: the
// recorder flushes every 5 s.

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const RECORDER = join(import.meta.dirname, "recorder.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// --- Stand-in servers ------------------------------------------------------------

type Batch = { apikey: string | undefined; p_positions: Record<string, unknown>[]; p_vessels: Record<string, unknown>[] };

class Stub {
  server: Server;
  port = 0;
  sockets: Duplex[] = [];
  subscriptions: Record<string, unknown>[] = [];
  upgradeHeaders: IncomingMessage["headers"][] = [];
  batches: Batch[] = [];
  failNextWrites = 0;
  /** Upgrades to answer with a 503 instead of 101, like AISStream (the previous feed) did on 2026-10-07. */
  refuseUpgrades = 0;
  /** Upgrades to leave unanswered: the handshake never completes. */
  hangUpgrades = 0;
  upgradeAttempts = 0;
  acartiaPolls = 0;
  whaleUpserts: { url: string | undefined; prefer: string | undefined; rows: Record<string, unknown>[] }[] = [];

  constructor() {
    this.server = createServer((req, res) => this.http(req, res));
    this.server.on("upgrade", (req, socket) => this.upgrade(req, socket));
  }

  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as { port: number }).port;
  }

  stop() {
    for (const s of this.sockets) s.destroy();
    this.server.close();
  }

  private http(req: IncomingMessage, res: import("node:http").ServerResponse) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/acartia") this.acartiaPolls++;
      if (req.url === "/acartia") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ACARTIA_ROWS));
      if (req.url?.startsWith("/rest/v1/whale_sightings")) {
        this.whaleUpserts.push({ url: req.url, prefer: req.headers.prefer as string | undefined, rows: JSON.parse(body) });
        return void res.writeHead(201).end();
      }
      if (req.url !== "/rest/v1/rpc/ingest_ais") return void res.writeHead(404).end();
      if (this.failNextWrites > 0) {
        this.failNextWrites--;
        return void res.writeHead(500).end("simulated failure");
      }
      this.batches.push({ apikey: req.headers.apikey as string | undefined, ...JSON.parse(body) });
      res.writeHead(204).end();
    });
  }

  private upgrade(req: IncomingMessage, socket: Duplex) {
    this.upgradeAttempts++;
    this.upgradeHeaders.push(req.headers);
    socket.on("error", () => {});
    if (this.refuseUpgrades > 0) {
      this.refuseUpgrades--;
      return void socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
    if (this.hangUpgrades > 0) {
      this.hangUpgrades--;
      this.sockets.push(socket); // destroyed by stop()
      return;
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.once("data", (frame: Buffer) => this.subscriptions.push(JSON.parse(unmask(frame))));
    this.sockets.push(socket);
  }

  /** Sends a text frame on the newest connection. */
  send(obj: unknown) {
    const b = Buffer.from(JSON.stringify(obj));
    const head = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    this.sockets.at(-1)!.write(Buffer.concat([head, b]));
  }

  positions() {
    return this.batches.flatMap((b) => b.p_positions);
  }
}

// Client frames are masked (RFC 6455 §5.3).
function unmask(frame: Buffer): string {
  let len = frame[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    len = frame.readUInt16BE(2);
    off = 4;
  }
  const mask = frame.subarray(off, off + 4);
  const data = frame.subarray(off + 4, off + 4 + len);
  return Buffer.from(data.map((b, i) => b ^ mask[i % 4])).toString();
}

// --- AIS messages --------------------------------------------------------------

// Shaped like Open Waters /v1/stream events.
const event = (mmsi: number, msg_type: string, message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: "event", time: "2026-09-30T17:00:00Z", source: "station:ed25519:abc", mmsi, msg_type, lat: 48.1, lon: -122.5, message, synthesized: false, ...extra,
});

const position = (mmsi: number, sec: number, sog: number, extra: Record<string, unknown> = {}) =>
  event(mmsi, "PositionReport", { Sog: sog, Cog: 90 }, { time: `2026-09-30T17:00:${String(sec).padStart(2, "0")}.123456789Z`, ...extra });

const staticData = (mmsi: number, name: string, type: number, extra: Record<string, unknown> = {}) =>
  event(mmsi, "ShipStaticData", { Name: `${name}  `, Type: type, Dimension: { A: 20, B: 11 } }, extra);

// Shaped like https://acartia.io/api/v1/sightings/current.
const ACARTIA_ROWS: Record<string, unknown>[] = [
  { entry_id: "gray-1", created: "2026-09-30 18:50:00", type: "Gray Whale", no_sighted: 1, latitude: "48.02052", longitude: "-122.29249", trusted: 1, data_source_comments: "[Orca Network] Gray CRC53 milling ", photo_url: "" },
  { entry_id: "monterey", created: "2026-09-30 18:00:00", type: "Humpback", no_sighted: 3, latitude: 36.79, longitude: -121.9, trusted: 0 },
  { entry_id: "no-position", created: "2026-09-30 18:00:00", type: "Orca", latitude: "", longitude: "" },
];

// --- Recorder process --------------------------------------------------------------

function startRecorder(env: Record<string, string>) {
  const logs: Record<string, unknown>[] = [];
  const child = spawn(process.execPath, [RECORDER], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  child.stdout!.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        logs.push(JSON.parse(line));
      } catch {
        logs.push({ message: line });
      }
    }
  });
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, logs, exited };
}

const secretsDir = mkdtempSync(join(tmpdir(), "recorder-test-"));
function secretFile(name: string, value: string) {
  const p = join(secretsDir, name);
  writeFileSync(p, `${value}\n`);
  return p;
}

// --- Tests -------------------------------------------------------------------------

describe("recorder", () => {
  const stub = new Stub();
  let rec: { child: ChildProcess; logs: Record<string, unknown>[]; exited: Promise<number | null> };
  let healthPort: number;

  before(async () => {
    await stub.start();
    stub.failNextWrites = 1;
    healthPort = stub.port + 1;
    rec = startRecorder({
      // Secrets as files, the way the VM hands them over.
      OPENWATERS_API_TOKEN_FILE: secretFile("ais", "test-ais-key"),
      SUPABASE_URL_FILE: secretFile("url", `http://127.0.0.1:${stub.port}`),
      SUPABASE_SECRET_KEY_FILE: secretFile("key", "test-secret"),
      OPENWATERS_URL: `ws://127.0.0.1:${stub.port}/ws`,
      ACARTIA_URL: `http://127.0.0.1:${stub.port}/acartia`,
      ACARTIA_POLL_MS: "1000",
      AIS_BBOX: "47.2,-123.6,48.8,-122.1",
      AIS_CONTACT: "https://example.org",
      PORT: String(healthPort),
    });
    await until(() => stub.subscriptions.length === 1, 5000, "the subscription");
  });

  after(() => {
    rec.child.kill("SIGKILL");
    stub.stop();
  });

  it("sends the token and contact as headers and subscribes to the bounding box", () => {
    assert.equal(stub.upgradeHeaders[0].authorization, "Bearer test-ais-key"); // read from the file, trailing newline trimmed
    assert.equal(stub.upgradeHeaders[0]["user-agent"], "ais-recorder/1.0 (https://example.org)");
    assert.deepEqual(stub.subscriptions[0], { type: "subscribe", bbox: [[47.2, -123.6, 48.8, -122.1]], snapshot: true });
  });

  it("retries a failed write and stores the batch once the database recovers", { timeout: 20_000 }, async () => {
    stub.send(staticData(368457860, "EMERALD CLIPPER", 60));
    stub.send(position(368457860, 1, 12.5));
    stub.send(position(368457860, 2, 102.3)); // "speed not available"
    // First flush fails (failNextWrites = 1); the retry 5 s later succeeds.
    await until(() => stub.positions().length >= 2, 15_000, "the retried batch");
    assert.equal(stub.batches[0].apikey, "test-secret");
    const [p1, p2] = stub.positions();
    assert.deepEqual(p1, { mmsi: 368457860, t: Date.UTC(2026, 8, 30, 17, 0, 1, 123) / 1000, lon: -122.5, lat: 48.1, sog: 12.5, cog: 90, source: "openwaters:station" });
    assert.equal(p2.sog, null);
    const vessel = stub.batches.flatMap((b) => b.p_vessels).find((v) => v.mmsi === 368457860);
    assert.deepEqual(vessel, { mmsi: 368457860, name: "EMERALD CLIPPER", cls: "A", ship_type: 60, length_m: 31 });
    assert.ok(rec.logs.some((l) => l.severity === "ERROR" && l.message === "Supabase write failed"));
  });

  it("keeps only vessel messages and trusts only received ones for the class", { timeout: 15_000 }, async () => {
    stub.send({ type: "welcome", role: "personal" });
    stub.send(event(3669999, "BaseStationReport", {}));
    stub.send(position(338000010, 5, 3, { position_at: "2026-09-30T16:00:00Z" })); // carries an old position
    stub.send(staticData(338000011, "REBUILT", 37, { synthesized: true, source: "aishub" }));
    stub.send(position(338000011, 6, 3, { synthesized: true, source: "aishub" }));
    stub.send(event(338000012, "StandardClassBPositionReport", { Sog: 4, Cog: 360 }, { source: "udp:dc4f" }));
    await until(() => stub.positions().some((p) => p.mmsi === 338000012), 10_000, "the batch");
    const vessels = stub.batches.flatMap((b) => b.p_vessels);
    assert.ok(!vessels.some((v) => v.mmsi === 3669999));
    assert.ok(!stub.positions().some((p) => p.mmsi === 338000010));
    assert.deepEqual(vessels.find((v) => v.mmsi === 338000011), { mmsi: 338000011, name: "REBUILT", cls: null, ship_type: 37, length_m: 31 });
    assert.equal(stub.positions().find((p) => p.mmsi === 338000011)!.source, "openwaters:aishub");
    const classB = stub.positions().find((p) => p.mmsi === 338000012)!;
    assert.deepEqual([classB.source, classB.cog], ["openwaters:udp", null]);
    assert.equal(vessels.find((v) => v.mmsi === 338000012)!.cls, "B");
  });

  it("stores whale sightings from the feed, PNW only", { timeout: 10_000 }, async () => {
    await until(() => stub.whaleUpserts.length >= 1, 8_000, "the whale sightings upsert");
    const [up] = stub.whaleUpserts;
    assert.equal(up.url, "/rest/v1/whale_sightings?on_conflict=id");
    assert.equal(up.prefer, "resolution=merge-duplicates");
    assert.deepEqual(up.rows, [
      {
        id: "gray-1",
        source: "acartia",
        seen_at: "2026-09-30T18:50:00.000Z",
        species: "Gray whale",
        label: "Gray Whale",
        count: 1,
        lat: 48.02052,
        lon: -122.29249,
        verified: true,
        comments: "[Orca Network] Gray CRC53 milling",
        photo_url: null,
      },
    ]);
  });

  it("only sends whale reports that are new or have changed", { timeout: 10_000 }, async () => {
    await until(() => stub.acartiaPolls >= 3, 8_000, "more whale polls");
    assert.equal(stub.whaleUpserts.length, 1); // the feed hasn't changed since the first poll
    ACARTIA_ROWS[0].no_sighted = 2;
    ACARTIA_ROWS.push({ ...ACARTIA_ROWS[0], entry_id: "gray-2", no_sighted: 1 });
    await until(() => stub.whaleUpserts.length === 2, 5_000, "the changed reports");
    assert.deepEqual(
      stub.whaleUpserts[1].rows.map((r) => [r.id, r.count]),
      [
        ["gray-1", 2],
        ["gray-2", 1],
      ],
    );
  });

  it("serves a health check while the feed is live", async () => {
    const res = await fetch(`http://127.0.0.1:${healthPort}/`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).healthy, true);
  });

  it("reconnects when the stream drops", { timeout: 15_000 }, async () => {
    stub.sockets.at(-1)!.destroy();
    await until(() => stub.subscriptions.length === 2, 10_000, "a second subscription");
    assert.ok(rec.logs.some((l) => l.message === "Open Waters socket closed; reconnecting"));
  });

  it("flushes what it holds and exits cleanly on SIGTERM", { timeout: 10_000 }, async () => {
    const before = stub.positions().length;
    stub.send(position(338000001, 30, 4));
    await sleep(300); // received, not yet flushed
    rec.child.kill("SIGTERM");
    assert.equal(await rec.exited, 0);
    assert.equal(stub.positions().length, before + 1);
    assert.equal(stub.positions().at(-1)!.mmsi, 338000001);
  });
});

// The recorder must never stop trying, however a connection attempt fails.
// Its own recorder, with a short silence limit the main suite can't use.
describe("recorder recovery", () => {
  const stub = new Stub();
  let rec: ReturnType<typeof startRecorder>;
  const connected = () => rec.logs.filter((l) => l.message === "Connected to Open Waters").length;

  before(async () => {
    await stub.start();
    rec = startRecorder({
      OPENWATERS_API_TOKEN: "k",
      SUPABASE_URL: `http://127.0.0.1:${stub.port}`,
      SUPABASE_SECRET_KEY: "x",
      OPENWATERS_URL: `ws://127.0.0.1:${stub.port}/ws`,
      ACARTIA_URL: "off",
      AIS_STALE_MS: "2000",
      AIS_BACKOFF_MAX_MS: "1000",
    });
    await until(() => connected() === 1, 5_000, "the first connection");
  });

  after(() => {
    rec.child.kill("SIGKILL");
    stub.stop();
  });

  it("keeps retrying after reconnects are refused", { timeout: 20_000 }, async () => {
    stub.refuseUpgrades = 2;
    stub.sockets.at(-1)!.destroy();
    await until(() => connected() === 2, 15_000, "a connection after two refusals");
    assert.equal(stub.refuseUpgrades, 0);
  });

  it("reconnects after an error frame", { timeout: 15_000 }, async () => {
    const before = connected();
    stub.send({ type: "error", error: "bbox not allowed for this key" });
    await until(() => connected() === before + 1, 10_000, "a connection after an error frame");
    assert.ok(rec.logs.some((l) => l.message === "Open Waters error" && l.error === "bbox not allowed for this key"));
  });

  it("abandons a handshake that never completes", { timeout: 20_000 }, async () => {
    const before = connected();
    stub.hangUpgrades = 1;
    stub.sockets.at(-1)!.destroy();
    await until(() => connected() === before + 1, 15_000, "a connection after a hung handshake");
    assert.ok(rec.logs.some((l) => l.message === "Stale Open Waters socket replaced; reconnecting"));
  });

  it("replaces a socket that goes quiet", { timeout: 10_000 }, async () => {
    const before = connected();
    await until(() => connected() === before + 1, 8_000, "a fresh connection after silence");
  });
});

describe("recorder configuration", () => {
  it("waits for a secret file that isn't there yet", { timeout: 10_000 }, async () => {
    const late = join(secretsDir, "late-ais-key");
    const r = startRecorder({
      OPENWATERS_API_TOKEN_FILE: late,
      SUPABASE_URL: "http://127.0.0.1:9",
      SUPABASE_SECRET_KEY: "x",
      OPENWATERS_URL: "ws://127.0.0.1:9/ws",
      ACARTIA_URL: "off",
    });
    await until(() => r.logs.some((l) => String(l.message).startsWith("Waiting for OPENWATERS_API_TOKEN_FILE")), 5_000, "the wait");
    writeFileSync(late, "k\n");
    await until(() => r.logs.some((l) => l.message === "Recorder starting"), 5_000, "start-up");
    r.child.kill("SIGKILL");
  });

  it("gives up on a secret file that never appears", { timeout: 10_000 }, async () => {
    const r = startRecorder({ OPENWATERS_API_TOKEN_FILE: join(secretsDir, "never"), SECRET_WAIT_MS: "1500", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "x" });
    assert.equal(await r.exited, 1);
    assert.ok(r.logs.some((l) => l.severity === "ERROR" && String(l.message).includes("OPENWATERS_API_TOKEN_FILE")));
  });

  it("exits with an error when a required key is missing", async () => {
    const r = startRecorder({ SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "x" });
    assert.equal(await r.exited, 1);
    assert.ok(r.logs.some((l) => l.severity === "ERROR" && String(l.message).includes("OPENWATERS_API_TOKEN")));
  });

  it("rejects a malformed bounding box", async () => {
    const r = startRecorder({ OPENWATERS_API_TOKEN: "k", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "x", AIS_BBOX: "48.8,-122,47.2,-123" });
    assert.equal(await r.exited, 1);
    assert.ok(r.logs.some((l) => String(l.message).includes("AIS_BBOX")));
  });
});
