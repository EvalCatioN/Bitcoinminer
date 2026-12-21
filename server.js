// Collective Bitcoin pool miner: one shared Stratum pool connection,
// many browser devices hashing as Web Workers.
import { join } from "node:path";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DIFF1, PoolClient, poolErrorText } from "./src/pool.js";
import { getNetwork, startNetworkRefresh } from "./src/network.js";
import { sendWebhook, webhooksEnabled } from "./src/webhooks.js";

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const PUBLIC_DIR = join(import.meta.dir, "public");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

const STATIC_ROUTES = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/miner-worker.js": "miner-worker.js",
  "/styles.css": "styles.css",
  "/favicon.svg": "favicon.svg",
};

// ---------------------------------------------------------------- state ----

const clients = new Map(); // clientId -> client record
let nextClientId = 1;

let pool = null; // active PoolClient
const poolState = {
  status: "idle",
  error: null,
  host: null,
  port: null,
  worker: null,
  difficulty: null,
  target: null,
  connectedAt: null,
  warn: null,
  payoutAddress: "",
};
let firstJobTimer = null;
let currentJob = null; // { jobId, receivedAt }
const totals = { submitted: 0, accepted: 0, rejected: 0 };
// Estimated mining credit for the current pool session.
// shareWork: sum of accepted share difficulties (confirmed by the pool).
// pendingWork: work done since the last tick by the current hashrate (live estimate).
let earnings = { shareWork: 0, pendingWork: 0, lastAccrual: Date.now(), sessionStart: Date.now() };

const logs = [];
let nextLogId = 1;
const MAX_LOGS = 100;

// ----------------------------------------------------------- admin lock ----
// The admin password locks the pool settings and the payout address.
// ADMIN_PASSWORD on the host wins. On a local computer the password is stored
// as a salted hash in .data/admin.json. Without a password the settings are open.
const DATA_DIR = join(import.meta.dir, ".data");
const ADMIN_FILE = join(DATA_DIR, "admin.json");
let adminRecord = null; // { salt, hash }
let adminFromEnv = false;
const adminSessions = new Map(); // token -> expiresAt
const ADMIN_TTL = 12 * 60 * 60 * 1000;
const loginFails = new Map(); // clientId -> { count, until }

function hashAdminPassword(password, saltHex) {
  return scryptSync(String(password), Buffer.from(saltHex, "hex"), 32).toString("hex");
}

function setAdminPassword(password, persist) {
  const salt = randomBytes(16).toString("hex");
  adminRecord = { salt, hash: hashAdminPassword(password, salt) };
  if (persist) {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(ADMIN_FILE, JSON.stringify(adminRecord), { mode: 0o600 });
  }
}

function checkAdminPassword(password) {
  if (!adminRecord) return false;
  const a = Buffer.from(hashAdminPassword(password, adminRecord.salt), "hex");
  const b = Buffer.from(adminRecord.hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function adminLocked() {
  return adminRecord !== null;
}

function adminView() {
  return { locked: adminLocked(), fromEnv: adminFromEnv };
}

function newAdminToken() {
  const token = randomBytes(24).toString("hex");
  adminSessions.set(token, Date.now() + ADMIN_TTL);
  return token;
}

function isAdmin(msg) {
  const token = msg && typeof msg.adminToken === "string" ? msg.adminToken : "";
  if (!token) return false;
  const expires = adminSessions.get(token);
  if (!expires) return false;
  if (expires <= Date.now()) {
    adminSessions.delete(token);
    return false;
  }
  adminSessions.set(token, Date.now() + ADMIN_TTL);
  return true;
}

function requireAdmin(c, msg, where) {
  if (!adminLocked() || isAdmin(msg)) return true;
  send(c.ws, {
    type: "error",
    where,
    locked: true,
    message: "Pool settings and the payout address are locked. Only the admin can change them.",
  });
  return false;
}

if (process.env.ADMIN_PASSWORD) {
  setAdminPassword(process.env.ADMIN_PASSWORD, false);
  adminFromEnv = true;
} else if (existsSync(ADMIN_FILE)) {
  try {
    const rec = JSON.parse(readFileSync(ADMIN_FILE, "utf8"));
    if (rec && typeof rec.salt === "string" && typeof rec.hash === "string") {
      adminRecord = { salt: rec.salt, hash: rec.hash };
    }
  } catch {
    /* ignore a bad file; treat the server as not locked */
  }
}

// -------------------------------------------------------------- helpers ----

function send(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
  } catch {
    /* socket already closed */
  }
}

function broadcast(obj) {
  const text = JSON.stringify(obj);
  for (const c of clients.values()) {
    try {
      c.ws.send(text);
    } catch {
      /* ignore */
    }
  }
}

function addLog(kind, text) {
  const entry = { id: nextLogId++, t: Date.now(), kind, text };
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.shift();
  broadcast({ type: "log", entry });
}

function targetToWords(hex) {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/i.test(hex)) return null;
  const words = [];
  for (let i = 0; i < 64; i += 8) words.push(parseInt(hex.slice(i, i + 8), 16) >>> 0);
  return words;
}

function cleanName(raw) {
  const name = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return name.slice(0, 40);
}

function parsePoolConfig(msg) {
  let host = String(msg.host ?? "").trim().toLowerCase().replace(/^stratum\+(tcp|ssl|tls):\/\//, "");
  let portRaw = String(msg.port ?? "").trim();
  if (host.includes("/")) host = host.split("/")[0];
  if (host.includes(":") && !host.startsWith("[")) {
    const idx = host.lastIndexOf(":");
    const maybePort = host.slice(idx + 1);
    if (/^\d+$/.test(maybePort)) {
      if (!portRaw) portRaw = maybePort;
      host = host.slice(0, idx);
    }
  }
  const port = Number(portRaw);
  const worker = String(msg.worker ?? "").trim();
  const password = String(msg.password ?? "x").trim() || "x";

  if (!host || host.length > 253 || !/^[a-z0-9.\-:[\]]+$/.test(host)) {
    return { error: "Enter a valid pool host name, for example solo.ckpool.org." };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: "Enter a valid pool port, for example 3333." };
  }
  if (!worker) {
    return { error: "Enter a worker name. Most pools need your Bitcoin address here." };
  }
  if (worker.length > 256) return { error: "The worker name is too long." };
  if (password.length > 128) return { error: "The pool password is too long." };
  return { host, port, worker, password };
}

// ---------------------------------------------------------- pool session ----

function broadcastPool() {
  broadcast({
    type: "pool",
    pool: { ...poolState },
    admin: adminView(),
    targetWords: targetToWords(poolState.target),
  });
}

function startPool(config) {
  if (pool) {
    pool.close();
    pool = null;
  }
  clearTimeout(firstJobTimer);
  firstJobTimer = null;
  currentJob = null;
  totals.submitted = 0;
  totals.accepted = 0;
  totals.rejected = 0;
  earnings = { shareWork: 0, pendingWork: 0, lastAccrual: Date.now(), sessionStart: Date.now() };
  Object.assign(poolState, {
    status: "connecting",
    error: null,
    host: config.host,
    port: config.port,
    worker: config.worker,
    difficulty: 1,
    target: null,
    connectedAt: null,
    warn: null,
  });
  broadcast({ type: "reset" });
  broadcastPool();
  addLog("pool", `Connecting to ${config.host}:${config.port} as ${config.worker}…`);

  const client = new PoolClient(config);
  pool = client;

  let lastStatus = null;
  client.on("state", (s) => {
    if (pool !== client) return;
    const prevStatus = lastStatus;
    lastStatus = s.status;
    const hadJob = currentJob !== null;
    Object.assign(poolState, s);
    if (s.status !== "authorized" && hadJob) {
      currentJob = null;
      broadcast({ type: "reset" });
    }
    broadcastPool();
    broadcastStats();

    // Key events go out as signed webhooks through Svix.
    if (s.status === "authorized" && prevStatus !== "authorized") {
      sendWebhook("pool.connected", {
        host: poolState.host,
        port: poolState.port,
        worker: poolState.worker,
        connectedAt: poolState.connectedAt,
      });
    } else if (prevStatus === "authorized" && s.status !== "authorized") {
      sendWebhook("pool.disconnected", {
        host: poolState.host,
        port: poolState.port,
        worker: poolState.worker,
        status: s.status,
        error: s.error || null,
      });
    }

    // A pool can authorize us and still send no work (wrong coin or wrong port).
    clearTimeout(firstJobTimer);
    firstJobTimer = null;
    if (s.status === "authorized") {
      firstJobTimer = setTimeout(() => {
        if (pool !== client || client.status !== "authorized" || currentJob) return;
        poolState.warn = "No Bitcoin job after 15 s. Check that this host and port are for Bitcoin mining.";
        addLog("error", "Pool is connected but sent no Bitcoin job. Check that this host and port are for Bitcoin Stratum mining, not another coin.");
        broadcastPool();
      }, 15000);
    }
  });

  client.on("log", (l) => {
    if (pool !== client) return;
    addLog(l.kind || "pool", l.text);
  });

  client.on("target", (t) => {
    if (pool !== client) return;
    poolState.difficulty = t.difficulty;
    poolState.target = t.target;
    broadcast({
      type: "target",
      difficulty: t.difficulty,
      target: t.target,
      targetWords: targetToWords(t.target),
    });
    broadcastStats();
  });

  client.on("job", (job) => {
    if (pool !== client) return;
    clearTimeout(firstJobTimer);
    firstJobTimer = null;
    if (poolState.warn) {
      poolState.warn = null;
      broadcastPool();
    }
    currentJob = { jobId: job.jobId, receivedAt: job.receivedAt };
    for (const c of clients.values()) sendJob(c, job);
    broadcastStats();
  });

  client.connect();
}

function sendJob(c, job) {
  if (!pool || !pool.extranonce1) return;
  const size = Math.max(0, Number(pool.extranonce2Size) || 0);
  const extra2 = size > 0 ? randomBytes(size).toString("hex") : "";
  const target = poolState.target || pool.target;
  const targetWords = targetToWords(target);
  if (!targetWords) return;
  c.extra2 = extra2;
  send(c.ws, {
    type: "job",
    jobId: job.jobId,
    prevhash: job.prevhash,
    coinb1: job.coinb1,
    coinb2: job.coinb2,
    merkleBranches: job.merkleBranches,
    version: job.version,
    nbits: job.nbits,
    ntime: job.ntime,
    clean: job.clean,
    extranonce1: pool.extranonce1,
    extranonce2: extra2,
    extranonce2_size: size,
    target,
    targetWords,
    difficulty: poolState.difficulty,
  });
}

// ---------------------------------------------------------------- stats ----

function deviceView(c) {
  const now = Date.now();
  const stale = now - (c.lastStatsAt || 0) > 6000;
  const mining = !!c.mining && !stale;
  return {
    id: c.id,
    name: c.name,
    hashrate: mining ? Number(c.hashrate) || 0 : 0,
    threads: c.threads || 0,
    mining,
    sharesAccepted: c.sharesAccepted,
    sharesRejected: c.sharesRejected,
    connectedAt: c.connectedAt,
  };
}

// Hashrate of all devices that are mining right now (H/s).
function miningHashrate() {
  let sum = 0;
  for (const c of clients.values()) if (c.mining) sum += Number(c.hashrate) || 0;
  return sum;
}

// Move the work done by the current hashrate into pendingWork.
// Expected share difficulty = hashes / 2^32 (one difficulty-1 share = 2^32 hashes).
function accrueWork() {
  const now = Date.now();
  const dt = Math.min(10, Math.max(0, (now - earnings.lastAccrual) / 1000));
  earnings.lastAccrual = now;
  if (!pool || pool.status !== "authorized") return;
  const rate = miningHashrate();
  if (rate > 0) earnings.pendingWork += (rate * dt) / 4294967296;
}

function snapshot() {
  accrueWork();
  const devices = [...clients.values()].map(deviceView).sort((a, b) => a.connectedAt - b.connectedAt);
  const hashrate = devices.reduce((sum, d) => sum + d.hashrate, 0);
  return {
    pool: { ...poolState },
    admin: adminView(),
    job: currentJob ? { jobId: currentJob.jobId, receivedAt: currentJob.receivedAt } : null,
    totals: {
      submitted: totals.submitted,
      accepted: totals.accepted,
      rejected: totals.rejected,
      hashrate,
      devicesOnline: devices.length,
      devicesMining: devices.filter((d) => d.mining).length,
    },
    earnings: { shareWork: earnings.shareWork, pendingWork: earnings.pendingWork, sessionStart: earnings.sessionStart },
    network: getNetwork(),
    devices,
  };
}

function broadcastStats() {
  if (clients.size === 0) return;
  broadcast({ type: "stats", ...snapshot() });
}

// ---------------------------------------------------------------- shares ----

// Difficulty of the share the pool will judge right now (used by the earnings estimate).
function shareDifficulty() {
  if (!pool) return 0;
  if (typeof pool.difficulty === "number" && pool.difficulty > 0) return pool.difficulty;
  if (pool.target) {
    try {
      return Number(DIFF1) / Number(BigInt("0x" + pool.target));
    } catch {
      return 0;
    }
  }
  return 0;
}

function handleShare(c, msg) {
  const jobId = String(msg.jobId ?? "");
  const nonce = String(msg.nonce ?? "").toLowerCase();
  const ntime = String(msg.ntime ?? "").toLowerCase();
  const extra2 = String(msg.extranonce2 ?? "").toLowerCase();

  const rejectNow = (text) => {
    totals.submitted++;
    totals.rejected++;
    c.sharesRejected++;
    addLog("rejected", `Share rejected from ${c.name}: ${text}`);
    send(c.ws, { type: "shareResult", accepted: false, error: text, jobId, nonce });
    broadcastStats();
  };

  if (!/^[0-9a-f]{8}$/.test(nonce) || !/^[0-9a-f]{8}$/.test(ntime)) {
    rejectNow("Bad share format");
    return;
  }
  if (!pool || pool.status !== "authorized" || !pool.socket) {
    rejectNow("Pool not connected");
    return;
  }
  const job = pool.jobs.get(jobId);
  if (!job) {
    rejectNow("Stale job");
    return;
  }
  const expectedExtraLen = Math.max(0, Number(pool.extranonce2Size) || 0) * 2;
  if (!/^[0-9a-f]*$/.test(extra2) || extra2.length !== expectedExtraLen) {
    rejectNow("Bad extranonce2");
    return;
  }

  totals.submitted++;
  const acceptedDifficulty = shareDifficulty();
  pool.submitShare(jobId, extra2, ntime, nonce, (resp) => {
    const ok = !!resp && resp.result === true;
    const errText = ok ? null : poolErrorText(resp?.error) || "Rejected by pool";
    const stillHere = clients.get(c.id) === c;
    if (ok) {
      accrueWork();
      totals.accepted++;
      // Move this work from the live "in progress" part to the accepted part,
      // so the shown total does not jump.
      earnings.shareWork += acceptedDifficulty;
      earnings.pendingWork = Math.max(0, earnings.pendingWork - acceptedDifficulty);
      if (stillHere) c.sharesAccepted++;
      addLog("accepted", `Share accepted from ${c.name} (job ${jobId}, nonce ${nonce})`);
    } else {
      totals.rejected++;
      if (stillHere) c.sharesRejected++;
      addLog("rejected", `Share rejected from ${c.name}: ${errText}`);
    }
    if (stillHere) {
      send(c.ws, { type: "shareResult", accepted: ok, error: errText, jobId, nonce });
    }
    broadcastStats();
  });
}

// ------------------------------------------------------------ websocket ----

function onOpen(ws) {
  const id = ws.data.id;
  const c = {
    id,
    ws,
    name: "Device " + id.slice(1),
    hashrate: 0,
    threads: 0,
    mining: false,
    sharesAccepted: 0,
    sharesRejected: 0,
    lastStatsAt: 0,
    connectedAt: Date.now(),
    extra2: "",
  };
  clients.set(id, c);

  send(ws, {
    type: "welcome",
    clientId: id,
    ...snapshot(),
    logs: logs.slice(-40),
  });

  // A device that joins while a job is live gets work immediately.
  if (currentJob && pool) {
    const job = pool.jobs.get(currentJob.jobId);
    if (job) sendJob(c, job);
  }
  broadcastStats();
}

function onMessage(ws, raw) {
  const c = clients.get(ws.data.id);
  if (!c) return;
  let msg;
  try {
    msg = JSON.parse(typeof raw === "string" ? raw : String(raw));
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "hello": {
      const name = cleanName(msg.name);
      if (name) c.name = name;
      addLog("device", `${c.name} joined the collective`);
      broadcastStats();
      break;
    }
    case "setPool": {
      if (!requireAdmin(c, msg, "pool")) break;
      const cfg = parsePoolConfig(msg);
      if (cfg.error) {
        send(ws, { type: "error", message: cfg.error });
        break;
      }
      if (
        pool &&
        pool.status === "authorized" &&
        poolState.host === cfg.host &&
        poolState.port === cfg.port &&
        poolState.worker === cfg.worker
      ) {
        addLog("pool", "Pool settings are unchanged.");
        break;
      }
      startPool(cfg);
      break;
    }
    case "setPayout": {
      if (!requireAdmin(c, msg, "payout")) break;
      const address = String(msg.address ?? "").trim();
      if (!address || address.length > 200 || /[\s\u0000-\u001f]/.test(address)) {
        send(ws, { type: "error", where: "payout", message: "Enter a valid Bitcoin address." });
        break;
      }
      if (poolState.payoutAddress !== address) {
        poolState.payoutAddress = address;
        addLog("pool", `Payout address set to ${address}`);
        broadcastPool();
        broadcastStats();
        sendWebhook("payout.updated", { address });
      }
      break;
    }
    case "adminLogin": {
      const now = Date.now();
      const fail = loginFails.get(c.id);
      if (fail && fail.until > now) {
        send(ws, { type: "adminAuth", ok: false, error: "Too many wrong tries. Wait 30 seconds and try again." });
        break;
      }
      if (!adminLocked()) {
        send(ws, { type: "adminAuth", ok: false, error: "No admin password is set on the server." });
        break;
      }
      if (!checkAdminPassword(String(msg.password ?? ""))) {
        const count = ((fail && fail.count) || 0) + 1;
        if (count >= 5) loginFails.set(c.id, { count: 0, until: now + 30000 });
        else loginFails.set(c.id, { count, until: 0 });
        send(ws, { type: "adminAuth", ok: false, error: "Wrong admin password." });
        break;
      }
      loginFails.delete(c.id);
      const token = newAdminToken();
      addLog("pool", "Admin unlocked the settings.");
      send(ws, { type: "adminAuth", ok: true, token });
      break;
    }
    case "adminSetPassword": {
      if (adminLocked()) {
        send(ws, {
          type: "adminAuth",
          ok: false,
          error: adminFromEnv
            ? "The admin password is set by the ADMIN_PASSWORD variable on the server."
            : "An admin password is already set.",
        });
        break;
      }
      const password = String(msg.password ?? "");
      if (password.length < 6) {
        send(ws, { type: "adminAuth", ok: false, error: "Use a password with at least 6 characters." });
        break;
      }
      if (password.length > 200) {
        send(ws, { type: "adminAuth", ok: false, error: "The password is too long." });
        break;
      }
      try {
        setAdminPassword(password, true);
      } catch {
        send(ws, { type: "adminAuth", ok: false, error: "Could not save the password on the server." });
        break;
      }
      const token = newAdminToken();
      addLog("pool", "Admin password set. Pool settings and the payout address are now locked.");
      broadcastPool();
      broadcastStats();
      sendWebhook("admin.password_set", {});
      send(ws, { type: "adminAuth", ok: true, token, created: true });
      break;
    }
    case "adminLogout": {
      if (typeof msg.adminToken === "string") adminSessions.delete(msg.adminToken);
      send(ws, { type: "adminAuth", ok: false, loggedOut: true });
      break;
    }
    case "minerStats": {
      const rate = Number(msg.hashrate);
      c.hashrate = Number.isFinite(rate) && rate > 0 ? rate : 0;
      c.threads = Math.min(64, Math.max(0, Math.floor(Number(msg.threads) || 0)));
      c.mining = !!msg.mining;
      c.lastStatsAt = Date.now();
      break;
    }
    case "share": {
      handleShare(c, msg);
      break;
    }
    default:
      break;
  }
}

function onClose(ws) {
  const c = clients.get(ws.data.id);
  if (!c) return;
  clients.delete(c.id);
  loginFails.delete(c.id);
  addLog("device", `${c.name} left the collective`);
  broadcastStats();
}

// Optional server-side settings for a public host: when these variables are set,
// the server connects to the pool by itself, so visitors can mine without the admin online.
function startFromEnv() {
  const payout = String(process.env.PAYOUT_ADDRESS ?? "").trim();
  if (payout && payout.length <= 200 && !/[\s\u0000-\u001f]/.test(payout)) poolState.payoutAddress = payout;
  const raw = {
    host: process.env.POOL_HOST,
    port: process.env.POOL_PORT,
    worker: process.env.POOL_WORKER,
    password: process.env.POOL_PASSWORD || "x",
  };
  if (!raw.host && !raw.port && !raw.worker) return;
  const cfg = parsePoolConfig(raw);
  if (cfg.error) {
    console.error("Pool settings from environment variables are not valid: " + cfg.error);
    return;
  }
  startPool(cfg);
}

// --------------------------------------------------------------- server ----

async function handleFetch(req, srv) {
  const url = new URL(req.url);

  if (url.pathname === "/ws") {
    const id = "d" + nextClientId++;
    if (srv.upgrade(req, { data: { id } })) return undefined;
    return new Response("WebSocket upgrade failed", { status: 400 });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }

  const file = STATIC_ROUTES[url.pathname];
  if (!file) return new Response("Not found", { status: 404 });

  const bunFile = Bun.file(join(PUBLIC_DIR, file));
  if (!(await bunFile.exists())) return new Response("Not found", { status: 404 });
  const ext = file.slice(file.lastIndexOf("."));
  return new Response(bunFile, {
    headers: {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    },
  });
}

let server;
try {
  server = Bun.serve({
    port: PORT,
    hostname: HOST,
    fetch: handleFetch,
    websocket: {
      open: onOpen,
      message: onMessage,
      close: onClose,
      perMessageDeflate: false,
      maxPayloadLength: 64 * 1024,
    },
  });
} catch (err) {
  console.error(`Could not start the app on ${HOST}:${PORT}: ${err?.message || err}`);
  process.exit(1);
}

console.log(`Collective miner is running at http://${HOST}:${server.port}`);
console.log(webhooksEnabled() ? "Svix webhooks are on." : "Svix webhooks are off. Set SVIX_API_KEY to turn them on.");
if (HOST === "127.0.0.1" || HOST === "localhost") {
  console.log("Only this computer can open it. Use HOST=0.0.0.0 to let other devices on your network join.");
}

setInterval(() => {
  if (clients.size > 0) broadcastStats();
}, 1500);

// Pool and payout settings from environment variables (public deployment).
startFromEnv();

// Live network difficulty, block reward and BTC price for the earnings estimate.
startNetworkRefresh();
