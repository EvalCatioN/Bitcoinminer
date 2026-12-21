// Browser client for the collective miner.
// Keeps a WebSocket to the app server, runs mining Web Workers on this device,
// and renders the shared collective dashboard.

const $ = (id) => document.getElementById(id);

const STORE = {
  host: "cm.host",
  port: "cm.port",
  worker: "cm.worker",
  password: "cm.password",
  threads: "cm.threads",
  mining: "cm.mining",
  threshold: "cm.threshold",
  request: "cm.payoutRequest",
};

function storeGet(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

function storeSet(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* storage can be blocked; the app still works for this session */
  }
}

function sessionGet(key, fallback) {
  try {
    const value = sessionStorage.getItem(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

function sessionSet(key, value) {
  try {
    sessionStorage.setItem(key, String(value));
  } catch {
    /* ignore */
  }
}

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function getDeviceName() {
  try {
    const saved = sessionStorage.getItem("cm.name");
    if (saved) return saved;
  } catch {
    /* ignore */
  }
  const raw = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "Device";
  let label = raw;
  if (/win/i.test(raw)) label = "Windows PC";
  else if (/iphone|ipad|ipod/i.test(raw)) label = "iOS device";
  else if (/mac/i.test(raw)) label = "Mac";
  else if (/android/i.test(raw)) label = "Android device";
  else if (/linux/i.test(raw)) label = "Linux device";
  const bytes = new Uint8Array(2);
  try {
    crypto.getRandomValues(bytes);
  } catch {
    bytes[0] = Math.floor(Math.random() * 256);
    bytes[1] = Math.floor(Math.random() * 256);
  }
  const suffix = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const name = `${label} · ${suffix}`;
  try {
    sessionStorage.setItem("cm.name", name);
  } catch {
    /* ignore */
  }
  return name;
}

// ------------------------------------------------------------- formatting ----

function fmtHashrate(h) {
  const n = Number(h) || 0;
  if (n >= 1e18) return (n / 1e18).toFixed(2) + " EH/s";
  if (n >= 1e15) return (n / 1e15).toFixed(2) + " PH/s";
  if (n >= 1e12) return (n / 1e12).toFixed(2) + " TH/s";
  if (n >= 1e9) return (n / 1e9).toFixed(2) + " GH/s";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + " MH/s";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + " kH/s";
  return Math.round(n) + " H/s";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function fmtClock(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function fmtDifficulty(d) {
  if (typeof d !== "number" || !Number.isFinite(d)) return "custom";
  return d.toLocaleString("en-US", { maximumFractionDigits: d >= 1 ? 2 : 6 });
}

function targetWords(hex) {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/i.test(hex)) return null;
  const words = [];
  for (let i = 0; i < 64; i += 8) words.push(parseInt(hex.slice(i, i + 8), 16) >>> 0);
  return words;
}

// ------------------------------------------------------------------ state ----

const maxThreads = Math.min(32, Math.max(1, navigator.hardwareConcurrency || 4));
const defaultThreads = Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));

let threads = clampInt(storeGet(STORE.threads, defaultThreads), 1, maxThreads, defaultThreads);
let wantMining = storeGet(STORE.mining, "0") === "1";
const deviceName = getDeviceName();

let ws = null;
let wsOpen = false;
let wsTimer = null;
let myId = null;
let autoPoolTried = false;

let pool = { status: "idle", error: null, host: null, port: null, worker: null, difficulty: null, target: null, payoutAddress: "" };
// Admin lock: when locked, only the admin can change the pool settings and the payout address.
let admin = { locked: false, fromEnv: false, token: sessionGet("cm.adminToken", "") };
let totals = { submitted: 0, accepted: 0, rejected: 0, hashrate: 0, devicesOnline: 0, devicesMining: 0 };
let devices = [];
let earnings = { shareWork: 0, pendingWork: 0, sessionStart: null };
let network = { difficulty: null, blockHeight: null, blockReward: null, btcPrice: null, updatedAt: null, error: null };
let currentJobSummary = null;
let currentJob = null;
let currentTargetWords = null;
let logs = [];

let workers = [];
let workersRunning = false;
let lastWorkerError = null;

// ------------------------------------------------------------- pool form ----

function savedConfig() {
  return {
    host: storeGet(STORE.host, "solo.ckpool.org").trim(),
    port: String(storeGet(STORE.port, "3333")).trim(),
    worker: storeGet(STORE.worker, "").trim(),
    password: String(storeGet(STORE.password, "x")).trim() || "x",
  };
}

function fillForm(cfg) {
  $("inHost").value = cfg.host;
  $("inPort").value = cfg.port;
  $("inWorker").value = cfg.worker;
  $("inPassword").value = cfg.password;
}

function syncFormFromPool(p) {
  if (!p || !p.host) return;
  const active = document.activeElement;
  if (active && active.closest && active.closest("#poolForm")) return;
  if ($("inHost").value !== p.host) $("inHost").value = p.host;
  if ($("inPort").value !== String(p.port)) $("inPort").value = String(p.port);
  if (p.worker && $("inWorker").value !== p.worker) $("inWorker").value = p.worker;
}

function setFormMsg(text, isError) {
  const el = $("formMsg");
  el.textContent = text || "";
  el.classList.toggle("err", !!isError);
}

// ---------------------------------------------------------------- workers ----

function haltWorkers() {
  for (const slot of workers) {
    try {
      slot.worker.postMessage({ type: "stop" });
      slot.worker.terminate();
    } catch {
      /* ignore */
    }
  }
  workers = [];
  workersRunning = false;
}

function spawnWorkers() {
  haltWorkers();
  lastWorkerError = null;
  for (let i = 0; i < threads; i++) {
    let worker;
    try {
      worker = new Worker("/miner-worker.js", { type: "module" });
    } catch (err) {
      lastWorkerError = (err && err.message) || "Could not start a mining worker";
      break;
    }
    const slot = { worker, hashrate: 0, index: i };
    worker.onmessage = (ev) => onWorkerMessage(slot, ev.data);
    worker.onerror = (ev) => {
      lastWorkerError = ev.message || "Mining worker failed to load";
      renderLocal();
    };
    workers.push(slot);
  }
  workersRunning = workers.length > 0;
}

function sendMinerStats() {
  if (!wsOpen) return;
  sendWs({
    type: "minerStats",
    hashrate: workersRunning ? localHashrate() : 0,
    threads: workersRunning ? workers.length : threads,
    mining: wantMining && workersRunning,
  });
}

function dispatchJob() {
  if (!wantMining || !wsOpen || !currentJob || !currentTargetWords) return;
  if (!workers.length) spawnWorkers();
  if (!workers.length) return;
  for (const slot of workers) {
    try {
      slot.worker.postMessage({
        ...currentJob,
        type: "job",
        threadIndex: slot.index,
        threadCount: workers.length,
        targetWords: currentTargetWords,
      });
    } catch {
      /* worker already gone */
    }
  }
  sendMinerStats();
}

function onWorkerMessage(slot, msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "stats") {
    slot.hashrate = Number(msg.hashrate) || 0;
  } else if (msg.type === "share") {
    sendWs({ type: "share", jobId: msg.jobId, extranonce2: msg.extranonce2, ntime: msg.ntime, nonce: msg.nonce });
  } else if (msg.type === "error") {
    lastWorkerError = msg.message || "Mining error";
    addLocalLog("error", "Mining error: " + lastWorkerError);
    renderLocal();
  }
}

function localHashrate() {
  let sum = 0;
  for (const slot of workers) sum += Number(slot.hashrate) || 0;
  return sum;
}

function setMining(on) {
  wantMining = !!on;
  storeSet(STORE.mining, wantMining ? "1" : "0");
  if (wantMining) {
    if (wsOpen && currentJob) dispatchJob();
  } else {
    haltWorkers();
  }
  renderLocal();
  sendMinerStats();
}

// ---------------------------------------------------------- pool messages ----

function onJob(msg) {
  const words = Array.isArray(msg.targetWords) && msg.targetWords.length === 8 ? msg.targetWords.map((w) => Number(w) >>> 0) : targetWords(msg.target);
  if (!words) return;
  currentJob = msg;
  currentTargetWords = words;
  currentJobSummary = { jobId: msg.jobId, receivedAt: Date.now() };
  if (wantMining) dispatchJob();
  renderPool();
}

function onTarget(msg) {
  let words = null;
  if (Array.isArray(msg.targetWords) && msg.targetWords.length === 8) {
    words = msg.targetWords.map((w) => Number(w) >>> 0);
  } else {
    words = targetWords(msg.target);
  }
  if (words) currentTargetWords = words;
  if (msg.target) pool.target = msg.target;
  if (msg.difficulty !== undefined) pool.difficulty = msg.difficulty;
  for (const slot of workers) {
    try {
      slot.worker.postMessage({ type: "target", targetWords: currentTargetWords });
    } catch {
      /* ignore */
    }
  }
  renderPool();
}

function onReset() {
  currentJob = null;
  currentJobSummary = null;
  haltWorkers();
  renderAll();
  sendMinerStats();
}

// ------------------------------------------------------------- websocket ----

function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  let socket;
  try {
    socket = new WebSocket(`${proto}//${location.host}/ws`);
  } catch {
    scheduleReconnect();
    return;
  }
  ws = socket;
  socket.onopen = () => {
    if (ws !== socket) return;
    wsOpen = true;
    autoPoolTried = false;
    $("banner").hidden = true;
    sendWs({ type: "hello", name: deviceName });
    sendMinerStats();
  };
  socket.onmessage = (ev) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    wsOpen = false;
    ws = null;
    myId = null;
    currentJob = null;
    currentTargetWords = null;
    currentJobSummary = null;
    haltWorkers();
    $("banner").hidden = false;
    renderAll();
    scheduleReconnect();
  };
  socket.onerror = () => {};
}

function scheduleReconnect() {
  clearTimeout(wsTimer);
  wsTimer = setTimeout(() => {
    wsTimer = null;
    connectWs();
  }, 1500);
}

function sendWs(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function maybeAutoConnectPool() {
  if (autoPoolTried || pool.status !== "idle") return;
  if (admin.locked && !admin.token) return; // visitors cannot set the pool
  const cfg = savedConfig();
  if (!cfg.host || !cfg.port || !cfg.worker) return;
  autoPoolTried = true;
  setFormMsg("Reconnecting to your saved pool…", false);
  sendWs({ type: "setPool", ...cfg });
}

function applySnapshot(msg) {
  if (msg.pool) pool = msg.pool;
  if (msg.admin) {
    admin.locked = !!msg.admin.locked;
    admin.fromEnv = !!msg.admin.fromEnv;
  }
  if (msg.totals) totals = msg.totals;
  if (Array.isArray(msg.devices)) devices = msg.devices;
  if (msg.earnings) earnings = msg.earnings;
  if (msg.network) network = msg.network;
  currentJobSummary = msg.job || null;
  syncFormFromPool(pool);
  renderAll();
  // Show a pool error that came with a snapshot (for example after a page reload).
  if (pool.status === "error" && pool.error && !$("formMsg").textContent) {
    setFormMsg(pool.error, true);
  }
}

function handleServerMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "welcome": {
      myId = msg.clientId;
      logs = Array.isArray(msg.logs) ? msg.logs.slice() : [];
      applySnapshot(msg);
      renderLog();
      maybeAutoConnectPool();
      break;
    }
    case "stats":
      applySnapshot(msg);
      break;
    case "pool": {
      pool = msg.pool || pool;
      if (msg.admin) {
        admin.locked = !!msg.admin.locked;
        admin.fromEnv = !!msg.admin.fromEnv;
      }
      syncFormFromPool(pool);
      if (pool.status === "authorized") setFormMsg("", false);
      else if (pool.status === "error") setFormMsg(pool.error || "Pool connection failed.", true);
      else if (pool.status === "disconnected") setFormMsg("Pool connection lost. Retrying…", true);
      renderPool();
      renderAdmin();
      break;
    }
    case "job":
      onJob(msg);
      break;
    case "target":
      onTarget(msg);
      break;
    case "reset":
      onReset();
      break;
    case "log":
      if (msg.entry) {
        logs.push(msg.entry);
        if (logs.length > 100) logs.shift();
        renderLog();
      }
      break;
    case "adminAuth": {
      if (msg.ok && msg.token) {
        admin.token = msg.token;
        sessionSet("cm.adminToken", msg.token);
        setAdminMsg(
          msg.created
            ? "Admin password set. Pool settings and the payout address are now locked."
            : "Admin mode on. You can change the pool settings and the payout address.",
          false
        );
        // An idle pool can reconnect with the admin's saved pool settings.
        autoPoolTried = false;
        maybeAutoConnectPool();
      } else if (msg.loggedOut) {
        admin.token = "";
        sessionSet("cm.adminToken", "");
        setAdminMsg("Settings are locked. Enter the admin password to change them.", false);
      } else {
        setAdminMsg(msg.error || "Admin sign-in failed.", true);
      }
      renderAdmin();
      break;
    }
    case "error": {
      const text = msg.message || "Something went wrong.";
      if (msg.where === "payout") setPayoutMsg(text, true);
      else if (msg.where === "admin") setAdminMsg(text, true);
      else setFormMsg(text, true);
      // The admin login can expire (for example after a server restart).
      if (msg.locked && admin.token) {
        admin.token = "";
        sessionSet("cm.adminToken", "");
        renderAdmin();
      }
      addLocalLog("error", text);
      break;
    }
    default:
      break;
  }
}

// ------------------------------------------------------------- rendering ----

function poolStatusMeta(status) {
  switch (status) {
    case "authorized":
      return { cls: "pill-ok", text: "Pool connected" };
    case "connecting":
      return { cls: "pill-warn", text: "Connecting to pool…" };
    case "disconnected":
      return { cls: "pill-err", text: "Pool offline · retrying" };
    case "error":
      return { cls: "pill-err", text: "Pool error" };
    default:
      return { cls: "pill-idle", text: "Pool not set" };
  }
}

function renderPool() {
  const meta = poolStatusMeta(pool.status);
  $("poolPill").className = `pill ${meta.cls}`;
  $("poolPillText").textContent = meta.text;

  const diffEl = $("statDifficulty");
  const jobEl = $("statJob");
  if (pool.status === "authorized") {
    diffEl.textContent = fmtDifficulty(pool.difficulty);
    jobEl.textContent = currentJobSummary
      ? `Job ${String(currentJobSummary.jobId).slice(0, 12)} · received ${fmtClock(currentJobSummary.receivedAt)}`
      : pool.warn || "Waiting for the first job…";
  } else if (pool.status === "error") {
    diffEl.textContent = "—";
    jobEl.textContent = pool.error || "Pool connection failed";
  } else if (pool.status === "disconnected") {
    diffEl.textContent = "—";
    jobEl.textContent = `${pool.error || "Pool connection closed"} · retrying`;
  } else if (pool.status === "connecting") {
    diffEl.textContent = "—";
    jobEl.textContent = "Connecting to the pool…";
  } else {
    diffEl.textContent = "—";
    jobEl.textContent = "Waiting for a pool connection";
  }
}

function renderStats() {
  const online = Number(totals.devicesOnline) || 0;
  const mining = Number(totals.devicesMining) || 0;
  $("statHashrate").textContent = fmtHashrate(totals.hashrate);
  $("statHashrateSub").textContent =
    mining > 0
      ? `${mining} device${mining === 1 ? "" : "s"} mining now`
      : online > 0
        ? "Devices are online but idle. Press Start mining."
        : "No devices connected yet";
  $("statDevices").textContent = String(online);
  $("statDevicesSub").textContent = `${mining} mining now`;
  $("statShares").textContent = String(Number(totals.accepted) || 0);
  $("statSharesSub").textContent = `${Number(totals.rejected) || 0} rejected · ${Number(totals.submitted) || 0} sent`;
}

function renderLocal() {
  $("myName").textContent = deviceName;
  const me = devices.find((d) => d.id === myId);
  $("myHashrate").textContent = fmtHashrate(me ? me.hashrate : 0);
  $("myAccepted").textContent = String(me ? me.sharesAccepted : 0);
  $("myRejected").textContent = String(me ? me.sharesRejected : 0);

  let badge = { cls: "badge-idle", text: "Idle" };
  let hint = "";
  if (!wsOpen) {
    badge = { cls: "badge-off", text: "Offline" };
    hint = "Not connected to the app server. Reconnecting…";
  } else if (wantMining && workersRunning) {
    if (lastWorkerError) {
      badge = { cls: "badge-off", text: "Error" };
      hint = `Mining error: ${lastWorkerError}`;
    } else {
      badge = { cls: "badge-mining", text: "Mining" };
      hint = `Hashing on ${workers.length} thread${workers.length === 1 ? "" : "s"}. Keep this tab open while this device mines.`;
    }
  } else if (wantMining) {
    badge = { cls: "badge-waiting", text: "Waiting" };
    hint =
      pool.status === "authorized"
        ? "Waiting for the next pool job…"
        : "Waiting for the pool connection. Hashing starts as soon as a job arrives.";
  } else {
    hint =
      pool.status === "authorized"
        ? "Mining is off for this device. Press Start mining to add its CPU power to the collective."
        : "Connect a pool, then press Start mining. Each tab or device that opens this page joins the collective.";
  }

  const badgeEl = $("myStatus");
  badgeEl.className = `badge ${badge.cls}`;
  badgeEl.textContent = badge.text;
  $("myHint").textContent = hint;

  const btn = $("btnMine");
  btn.textContent = wantMining ? "Stop mining" : "Start mining";
  btn.className = `btn btn-lg ${wantMining ? "btn-danger" : "btn-primary"}`;
  $("selThreads").value = String(threads);
}

function renderDevices() {
  const tbody = $("deviceRows");
  $("deviceCount").textContent = `${devices.length} connected`;
  tbody.textContent = "";

  if (!devices.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.className = "empty";
    td.textContent = "No devices connected yet.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  const now = Date.now();
  for (const d of devices) {
    const tr = document.createElement("tr");
    if (d.id === myId) tr.className = "is-me";

    const nameTd = document.createElement("td");
    const nameSpan = document.createElement("span");
    nameSpan.className = "dev-name";
    nameSpan.textContent = d.name;
    nameTd.appendChild(nameSpan);
    if (d.id === myId) {
      const you = document.createElement("span");
      you.className = "you";
      you.textContent = "This device";
      nameTd.appendChild(you);
    }
    tr.appendChild(nameTd);

    const statusTd = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `badge ${d.mining ? "badge-mining" : "badge-idle"}`;
    badge.textContent = d.mining ? "Mining" : "Idle";
    statusTd.appendChild(badge);
    tr.appendChild(statusTd);

    const rateTd = document.createElement("td");
    rateTd.className = "num";
    rateTd.textContent = fmtHashrate(d.hashrate);
    tr.appendChild(rateTd);

    const threadsTd = document.createElement("td");
    threadsTd.className = "num";
    threadsTd.textContent = String(d.threads || 0);
    tr.appendChild(threadsTd);

    const sharesTd = document.createElement("td");
    sharesTd.className = "num";
    const ok = document.createElement("span");
    ok.className = "accepted";
    ok.textContent = String(d.sharesAccepted || 0);
    sharesTd.appendChild(ok);
    sharesTd.appendChild(document.createTextNode(" / "));
    const bad = document.createElement("span");
    bad.className = "rejected" + (d.sharesRejected > 0 ? " has-rejects" : "");
    bad.textContent = String(d.sharesRejected || 0);
    sharesTd.appendChild(bad);
    tr.appendChild(sharesTd);

    const connTd = document.createElement("td");
    connTd.textContent = fmtDuration(now - d.connectedAt) + " ago";
    tr.appendChild(connTd);

    tbody.appendChild(tr);
  }
}

const LOG_TAGS = {
  info: "INFO",
  pool: "POOL",
  device: "DEVICE",
  accepted: "SHARE ✓",
  rejected: "SHARE ✗",
  error: "ERROR",
};

function logRow(entry) {
  const kind = LOG_TAGS[entry.kind] ? entry.kind : "info";
  const row = document.createElement("div");
  row.className = `log-row log-${kind}`;

  const time = document.createElement("span");
  time.className = "log-time";
  time.textContent = fmtClock(entry.t || Date.now());

  const tag = document.createElement("span");
  tag.className = "log-tag";
  tag.textContent = LOG_TAGS[kind];

  const text = document.createElement("span");
  text.className = "log-text";
  text.textContent = entry.text || "";

  row.append(time, tag, text);
  return row;
}

function renderLog() {
  const box = $("log");
  box.textContent = "";
  const frag = document.createDocumentFragment();
  for (let i = logs.length - 1; i >= 0; i--) frag.appendChild(logRow(logs[i]));
  box.appendChild(frag);
}

function addLocalLog(kind, text) {
  logs.push({ t: Date.now(), kind, text });
  if (logs.length > 100) logs.shift();
  renderLog();
}

// ----------------------------------------------------- earnings & payout ----

// Show the estimate in satoshis (1 BTC = 100,000,000 satoshis).
function fmtSats(btc) {
  const sats = (Number(btc) || 0) * 1e8;
  if (!(sats > 0)) return "0 sats";
  if (sats >= 1) return sats.toLocaleString("en-US", { maximumFractionDigits: 8 }) + " sats";
  if (sats >= 0.000001) return sats.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") + " sats";
  // Very small amounts need more decimals. Use plain digits, not the e-notation.
  const digits = Math.min(20, Math.max(8, Math.ceil(-Math.log10(sats)) + 2));
  return sats.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "") + " sats";
}

function fmtUsd(v) {
  if (!(v >= 0.01)) return "≈ $0.00";
  return "≈ $" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtNetworkDifficulty(d) {
  if (d >= 1e15) return (d / 1e15).toFixed(2) + " P";
  if (d >= 1e12) return (d / 1e12).toFixed(2) + " T";
  if (d >= 1e9) return (d / 1e9).toFixed(2) + " G";
  return d.toLocaleString("en-US", { maximumFractionDigits: 0 });
}

// Expected BTC for some work: work / network difficulty * block reward.
function workToBtc(work) {
  const difficulty = Number(network.difficulty) || 0;
  const reward = Number(network.blockReward) || 0;
  return difficulty > 0 && reward > 0 ? ((Number(work) || 0) / difficulty) * reward : 0;
}

// Work the pool has accepted so far in this pool session.
function confirmedBtc() {
  return workToBtc(earnings.shareWork);
}

// Work done since the last tick by the current hashrate (live estimate).
function pendingBtc() {
  return workToBtc(earnings.pendingWork);
}

// Live estimate: accepted work + work in progress.
function estimateBtc() {
  return workToBtc((Number(earnings.shareWork) || 0) + (Number(earnings.pendingWork) || 0));
}

function thresholdSats() {
  const n = Number(storeGet(STORE.threshold, "1000"));
  return Number.isFinite(n) && n > 0 ? n : 1000;
}

function fmtSatsAmount(sats) {
  const n = Number(sats) || 0;
  if (n >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: 8 }) + " sats";
  return fmtSats(n / 1e8);
}

function setReqMsg(text, isError) {
  const el = $("reqMsg");
  el.textContent = text || "";
  el.classList.toggle("err", !!isError);
}

function savedPayoutRequest() {
  try {
    const req = JSON.parse(storeGet(STORE.request, ""));
    if (req && typeof req === "object" && typeof req.address === "string" && req.address) return req;
  } catch {
    /* ignore bad saved data */
  }
  return null;
}

function renderPayoutRequest() {
  const box = $("payoutRequest");
  const req = savedPayoutRequest();
  if (!req) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const amount = req.sats >= 1 ? fmtSatsAmount(req.sats) : fmtSats((Number(req.sats) || 0) / 1e8);
  $("requestText").textContent =
    `Payout request saved at ${fmtClock(req.at)}: ${amount} to ${req.address}` +
    (req.pool ? ` (pool ${req.pool})` : "") +
    ". The app cannot send coins. Open your pool's website and request the payout to this address, or set the same threshold in your pool settings.";
}

// Manual payout: the button turns on when the session estimate reaches the user's threshold.
function renderManualPayout() {
  const btc = estimateBtc();
  const threshold = thresholdSats();
  const met = btc * 1e8 >= threshold;
  $("btnWithdraw").disabled = !met;
  $("thresholdStatus").textContent = met
    ? `Threshold met: ${fmtSats(btc)} of ${fmtSatsAmount(threshold)}. Press Request payout.`
    : `Mined ${fmtSats(btc)} of ${fmtSatsAmount(threshold)}. The button turns on when the threshold is met.`;
  renderPayoutRequest();
}

function renderEarnings() {
  const difficulty = Number(network.difficulty) || 0;
  const reward = Number(network.blockReward) || 0;
  const price = Number(network.btcPrice) || 0;
  const btc = estimateBtc();

  $("estBtc").textContent = fmtSats(btc);
  $("estUsd").textContent = fmtUsd(btc * price);

  const accepted = Number(totals.accepted) || 0;
  $("estShares").textContent = `${accepted} accepted share${accepted === 1 ? "" : "s"} in this pool session`;
  const mining = pool.status === "authorized" && (Number(totals.hashrate) || 0) > 0;
  $("estPending").textContent = mining
    ? `Live: ${fmtSats(confirmedBtc())} from accepted shares + ${fmtSats(pendingBtc())} in progress at ${fmtHashrate(totals.hashrate)}`
    : "Live estimate starts when the pool is connected and a device mines.";

  if (difficulty > 0 && reward > 0 && price > 0) {
    $("estNetwork").textContent =
      `Network: difficulty ${fmtNetworkDifficulty(difficulty)} · block reward ${reward} BTC · BTC $` +
      Math.round(price).toLocaleString("en-US");
  } else if (network.error) {
    $("estNetwork").textContent = "Network data is unavailable right now. Retrying…";
  } else {
    $("estNetwork").textContent = "Loading network data…";
  }
  renderManualPayout();
}

function classifyAddress(raw) {
  let s = String(raw || "").trim();
  if (!s) return { ok: false, msg: "Paste a Bitcoin or Lightning address first." };
  if (s.length > 2000) return { ok: false, msg: "That address is too long." };
  s = s.replace(/^(lightning|bitcoin):/i, "").trim();
  if (!s) return { ok: false, msg: "Paste a Bitcoin or Lightning address first." };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) return { ok: true, kind: "lightning", label: "Lightning address", address: s };
  const lower = s.toLowerCase();
  if (/^ln(bc|tb|tbs|bcrt)\d*[munp]?1[02-9ac-hj-np-z]{6,}$/.test(lower)) return { ok: true, kind: "lightning", label: "Lightning invoice", address: s };
  if (/^lnurl1[02-9ac-hj-np-z]{20,}$/.test(lower)) return { ok: true, kind: "lightning", label: "LNURL", address: s };
  if (/^(bc1|tb1|bcrt1)[02-9ac-hj-np-z]{11,87}$/.test(lower)) return { ok: true, kind: "onchain", label: "Bitcoin address", address: s };
  if (/^[13mn2][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)) return { ok: true, kind: "onchain", label: "Bitcoin address", address: s };
  return { ok: false, msg: "That does not look like a Bitcoin or Lightning address." };
}

function setPayoutMsg(text, isError) {
  const el = $("payoutMsg");
  el.textContent = text || "";
  el.classList.toggle("err", !!isError);
}

function syncPayoutInput() {
  const saved = String(pool.payoutAddress || "").trim();
  const input = $("inPayout");
  if (document.activeElement !== input && input.value.trim() !== saved) input.value = saved;
}

// The payout address is kept on the server so the admin decides it for every visitor.
function renderPayoutSaved() {
  syncPayoutInput();
  const saved = String(pool.payoutAddress || "").trim();
  const lockedForMe = admin.locked && !isAdminOn();
  const el = $("payoutSaved");
  if (!saved) {
    el.textContent = lockedForMe ? "No payout address set by the admin yet." : "No payout address set yet.";
    el.className = "payout-saved";
    return;
  }
  const info = classifyAddress(saved);
  if (info.ok) {
    el.textContent = lockedForMe ? `Admin payout address: ${saved}` : `${info.label} saved: ${saved}`;
    el.className = "payout-saved ok";
  } else {
    el.textContent = `Payout address: ${saved}`;
    el.className = "payout-saved";
  }
}

// ------------------------------------------------------------ admin lock ----

function isAdminOn() {
  return !admin.locked || !!admin.token;
}

function canEditSettings() {
  return isAdminOn();
}

function setAdminMsg(text, isError) {
  const el = $("adminMsg");
  el.textContent = text || "";
  el.classList.toggle("err", !!isError);
}

function renderAdmin() {
  const editable = isAdminOn();
  $("adminLoginRow").hidden = !(admin.locked && !admin.token);
  $("adminSetupRow").hidden = admin.locked;
  $("adminActiveRow").hidden = !(admin.locked && !!admin.token);
  for (const id of ["inHost", "inPort", "inWorker", "inPassword", "btnConnect", "inPayout", "btnSavePayout", "btnUsePayout"]) {
    $(id).disabled = !editable;
  }
  $("poolLockNote").hidden = editable;
  renderPayoutSaved();
}

function renderAll() {
  renderPool();
  renderStats();
  renderEarnings();
  renderLocal();
  renderDevices();
  renderAdmin();
}

// ---------------------------------------------------------------- events ----

function buildThreadOptions() {
  const sel = $("selThreads");
  sel.textContent = "";
  for (let i = 1; i <= maxThreads; i++) {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = i === 1 ? "1 thread" : `${i} threads`;
    sel.appendChild(opt);
  }
  sel.value = String(threads);
}

$("poolForm").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!canEditSettings()) {
    setFormMsg("Settings are locked. Enter the admin password to change the pool.", true);
    return;
  }
  const cfg = {
    host: $("inHost").value.trim(),
    port: $("inPort").value.trim(),
    worker: $("inWorker").value.trim(),
    password: $("inPassword").value.trim() || "x",
  };
  if (!cfg.host) {
    setFormMsg("Enter a pool host name, for example solo.ckpool.org.", true);
    return;
  }
  if (!cfg.port) {
    setFormMsg("Enter a pool port, for example 3333.", true);
    return;
  }
  if (!cfg.worker) {
    setFormMsg("Enter your worker name. Most pools need your Bitcoin address here.", true);
    return;
  }
  storeSet(STORE.host, cfg.host);
  storeSet(STORE.port, cfg.port);
  storeSet(STORE.worker, cfg.worker);
  storeSet(STORE.password, cfg.password);
  if (!sendWs({ type: "setPool", adminToken: admin.token, ...cfg })) {
    setFormMsg("Not connected to the app server yet. Try again in a moment.", true);
    return;
  }
  setFormMsg("Connecting to the pool…", false);
  // Pressing Connect pool means the user wants to mine from this device.
  if (!wantMining) setMining(true);
});

$("btnMine").addEventListener("click", () => setMining(!wantMining));

$("selThreads").addEventListener("change", () => {
  threads = clampInt($("selThreads").value, 1, maxThreads, defaultThreads);
  storeSet(STORE.threads, threads);
  if (wantMining && wsOpen && currentJob && workersRunning) {
    spawnWorkers();
    dispatchJob();
  }
  renderLocal();
  sendMinerStats();
});

$("inThreshold").addEventListener("change", () => {
  const raw = $("inThreshold").value.trim().replace(/[,\s_]/g, "");
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n <= 0 || n > 2100000000000000) {
    setReqMsg("Enter a number of satoshis larger than 0.", true);
    $("inThreshold").value = String(thresholdSats());
    return;
  }
  storeSet(STORE.threshold, n);
  $("inThreshold").value = String(n);
  setReqMsg(`Manual payout threshold set to ${fmtSatsAmount(n)}.`, false);
  renderManualPayout();
});

$("inThreshold").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    $("inThreshold").blur();
  }
});

$("btnWithdraw").addEventListener("click", () => {
  const btc = estimateBtc();
  const sats = btc * 1e8;
  const threshold = thresholdSats();
  if (!(sats >= threshold)) {
    setReqMsg(`Not yet. You need ${fmtSatsAmount(threshold)}; the estimate is ${fmtSats(btc)}.`, true);
    return;
  }
  const saved = String(pool.payoutAddress || "").trim();
  if (!saved) {
    setReqMsg(
      admin.locked ? "The admin has not set a payout address yet." : "Save a Bitcoin address first, then press Request payout.",
      true
    );
    return;
  }
  const info = classifyAddress(saved);
  if (!info.ok || info.kind !== "onchain") {
    setReqMsg("Manual payout needs an on-chain Bitcoin address (starts with bc1, 1 or 3). Most pools do not pay to Lightning.", true);
    return;
  }
  const poolText = pool.host ? `${pool.host}:${pool.port}` : "";
  storeSet(STORE.request, JSON.stringify({ at: Date.now(), sats, address: saved, pool: poolText }));
  setReqMsg("Payout request saved below. The app cannot send coins; the pool must make the payment.", false);
  renderPayoutRequest();
  addLocalLog("info", `Payout request: ${fmtSats(btc)} to ${saved}. The app cannot send coins. Open your pool's website to request the payout.`);
});

$("btnCopyRequest").addEventListener("click", async () => {
  const req = savedPayoutRequest();
  if (!req) return;
  const amount = req.sats >= 1 ? fmtSatsAmount(req.sats) : fmtSats((Number(req.sats) || 0) / 1e8);
  const text = `Address: ${req.address}\nAmount: ${amount}`;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    copied = false;
  }
  setReqMsg(copied ? "Payout details copied." : "Could not copy. Select the address above and copy it by hand.", !copied);
});

$("btnShareLink").addEventListener("click", async () => {
  const url = location.origin;
  const btn = $("btnShareLink");
  let copied = false;
  try {
    await navigator.clipboard.writeText(url);
    copied = true;
  } catch {
    copied = false;
  }
  addLocalLog(
    "info",
    copied
      ? `Link copied: ${url}. Open it on other devices to add their power to the collective.`
      : `Open ${url} on other devices to add their power. On the same Wi-Fi, use this computer's network address instead of localhost.`
  );
  const old = btn.textContent;
  btn.textContent = copied ? "Copied!" : url;
  setTimeout(() => {
    btn.textContent = old;
  }, 1800);
});

$("payoutForm").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!canEditSettings()) {
    setPayoutMsg("Only the admin can change the payout address.", true);
    return;
  }
  const raw = $("inPayout").value.trim();
  const info = classifyAddress(raw);
  if (!info.ok) {
    setPayoutMsg(info.msg, true);
    return;
  }
  if (!sendWs({ type: "setPayout", adminToken: admin.token, address: info.address })) {
    setPayoutMsg("Not connected to the app server yet. Try again in a moment.", true);
    return;
  }
  $("inPayout").value = info.address;
  setPayoutMsg(`${info.label} saved.`, false);
});

$("btnUsePayout").addEventListener("click", () => {
  if (!canEditSettings()) {
    setPayoutMsg("Only the admin can change the worker name.", true);
    return;
  }
  const raw = $("inPayout").value.trim();
  const info = classifyAddress(raw);
  if (!info.ok) {
    setPayoutMsg(info.msg, true);
    return;
  }
  if (!sendWs({ type: "setPayout", adminToken: admin.token, address: info.address })) {
    setPayoutMsg("Not connected to the app server yet. Try again in a moment.", true);
    return;
  }
  $("inPayout").value = info.address;
  if (info.kind !== "onchain") {
    setPayoutMsg(`${info.label} saved. Most pools pay on-chain only. Use this address in your pool's own payout settings.`, true);
    return;
  }
  $("inWorker").value = info.address;
  storeSet(STORE.worker, info.address);
  setPayoutMsg("Saved as the payout address and copied to the worker field. Press Connect pool to apply.", false);
  setFormMsg("Worker name set to your payout address. Press Connect pool to apply.", false);
});

// ------------------------------------------------------------ admin events ----

$("btnAdminLogin").addEventListener("click", () => {
  const password = $("inAdminPass").value;
  if (!password) {
    setAdminMsg("Enter the admin password.", true);
    return;
  }
  if (!sendWs({ type: "adminLogin", password })) {
    setAdminMsg("Not connected to the app server yet. Try again in a moment.", true);
    return;
  }
  setAdminMsg("Checking the password…", false);
});

$("inAdminPass").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    $("btnAdminLogin").click();
  }
});

$("btnAdminSet").addEventListener("click", () => {
  const password = $("inNewAdminPass").value;
  if (password.length < 6) {
    setAdminMsg("Use a password with at least 6 characters.", true);
    return;
  }
  if (!sendWs({ type: "adminSetPassword", password })) {
    setAdminMsg("Not connected to the app server yet. Try again in a moment.", true);
    return;
  }
  setAdminMsg("Saving the password…", false);
});

$("inNewAdminPass").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    $("btnAdminSet").click();
  }
});

$("btnAdminLogout").addEventListener("click", () => {
  if (!sendWs({ type: "adminLogout", adminToken: admin.token })) {
    admin.token = "";
    sessionSet("cm.adminToken", "");
    renderAdmin();
    return;
  }
});

// ------------------------------------------------------------------ start ----

buildThreadOptions();
fillForm(savedConfig());
$("inThreshold").value = String(thresholdSats());
renderAll();
connectWs();

setInterval(() => {
  if (wsOpen) sendMinerStats();
}, 1500);
