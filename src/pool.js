// Stratum (TCP, newline-delimited JSON) pool client used by the server.
// One PoolClient = one connection to the pool. All browser devices share it.
import net from "node:net";

// Target for difficulty 1 (bdiff): 0x00000000ffff0000...0000
export const DIFF1 = 0xffffn << 208n;
const MAX_TARGET = (1n << 256n) - 1n;

// Convert a pool share difficulty (number) to a 64-char big-endian target hex string.
export function difficultyToTarget(d) {
  if (typeof d !== "number" || !Number.isFinite(d) || d <= 0) return null;
  const text = String(d).toLowerCase();
  const [mantissa, expPart] = text.split("e");
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const [intPart, fracPart = ""] = mantissa.split(".");
  let num = BigInt((intPart || "0") + fracPart);
  if (num <= 0n) return null;
  const scale = fracPart.length - exp;
  let denom = 1n;
  if (scale > 0) denom = 10n ** BigInt(scale);
  else if (scale < 0) num *= 10n ** BigInt(-scale);
  let target = (DIFF1 * denom) / num;
  if (target > MAX_TARGET) target = MAX_TARGET;
  return target.toString(16).padStart(64, "0");
}

export const DIFF1_TARGET = difficultyToTarget(1);

// Stratum errors can be a string or [code, message, data].
export function poolErrorText(err) {
  if (err == null) return null;
  if (typeof err === "string") return err;
  if (Array.isArray(err)) {
    const [code, message] = err;
    const friendly = {
      21: "Stale job",
      22: "Duplicate share",
      23: "Low difficulty share",
      24: "Worker not authorized",
      25: "Not subscribed",
      20: "Pool error",
    }[code];
    if (message && String(message).trim()) return String(message);
    return friendly || "Pool error";
  }
  return String(err);
}

export class PoolClient {
  constructor(config, opts = {}) {
    this.config = config; // { host, port, worker, password }
    this.autoReconnect = opts.autoReconnect !== false;
    this.reconnectDelay = opts.reconnectDelay ?? 5000;
    this.connectTimeout = opts.connectTimeout ?? 15000;
    this.connectTimer = null;

    this.socket = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();

    this.closedByUser = false;
    this.fatal = false;
    this.status = "connecting";
    this.error = null;
    this.connectedAt = null;

    this.extranonce1 = null;
    this.extranonce2Size = 0;
    this.difficulty = 1;
    this.target = DIFF1_TARGET;
    this.jobs = new Map(); // jobId -> normalized job (newest last)

    this.reconnectTimer = null;
    this.listeners = new Map();
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(fn);
    return this;
  }

  emit(event, data) {
    const fns = this.listeners.get(event);
    if (!fns) return;
    for (const fn of fns) {
      try {
        fn(data);
      } catch (err) {
        console.error("[pool] listener error:", err);
      }
    }
  }

  describe() {
    return {
      status: this.status,
      error: this.error,
      host: this.config.host,
      port: this.config.port,
      worker: this.config.worker,
      difficulty: this.difficulty,
      target: this.target,
      connectedAt: this.connectedAt,
    };
  }

  log(text, kind = "pool") {
    this.emit("log", { kind, text });
  }

  setStatus(status, error = null) {
    this.status = status;
    this.error = error;
    this.emit("state", this.describe());
  }

  fail(message, socket) {
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.fatal = true;
    this.error = message;
    this.jobs.clear();
    this.extranonce1 = null;
    this.log(message, "error");
    this.setStatus("error", message);
    this.failPending(message);
    if (this.socket === socket) this.socket = null;
    if (socket) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  connect() {
    if (this.closedByUser) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;

    this.buffer = "";
    this.jobs.clear();
    this.extranonce1 = null;
    this.extranonce2Size = 0;
    this.difficulty = 1;
    this.target = DIFF1_TARGET;
    this.connectedAt = null;
    this.error = null;
    this.fatal = false;
    this.setStatus("connecting");

    const { host, port } = this.config;
    let socket;
    try {
      socket = net.createConnection({ host, port });
    } catch (err) {
      this.handleDisconnect("Could not connect to the pool: " + err.message, true);
      return;
    }
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, 30000);

    // Some hosts or ports drop the connection attempt without an answer.
    // Give up after a while so the app shows an error and retries.
    this.connectTimer = setTimeout(() => {
      if (this.socket !== socket || this.connectedAt !== null) return;
      this.connectTimer = null;
      const secs = Math.round(this.connectTimeout / 1000);
      this.error = `Connection timed out after ${secs} s`;
      this.log(`${host}:${port} did not answer in ${secs} s. Check the host and the port.`, "error");
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }, this.connectTimeout);

    socket.on("connect", () => {
      if (this.socket !== socket) return;
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.connectedAt = Date.now();
      this.log(`Connected to ${host}:${port}`);

      this.request("mining.subscribe", ["collective-miner/1.0"], (msg) => {
        if (this.socket !== socket || this.closedByUser) return;
        if (!msg || msg.error || !Array.isArray(msg.result) || typeof msg.result[1] !== "string") {
          this.fail("Pool rejected subscribe: " + (poolErrorText(msg?.error) || "no result"), socket);
          return;
        }
        // Only Bitcoin Stratum pools can give us a job. Refuse other coin protocols early.
        const protocolText = JSON.stringify(msg.result).toLowerCase();
        if (protocolText.includes("ethereumstratum") || protocolText.includes("ethereumproxy")) {
          this.fail("This is an Ethereum pool, not a Bitcoin pool. Use a Bitcoin pool such as solo.ckpool.org on port 3333.", socket);
          return;
        }
        if (typeof msg.result[2] !== "number") {
          this.fail("This pool did not answer like a Bitcoin Stratum pool. Check that the host and port are for Bitcoin mining.", socket);
          return;
        }
        this.extranonce1 = String(msg.result[1]);
        this.extranonce2Size = Math.max(0, Number(msg.result[2]) || 0);
        this.log(`Subscribed (extranonce1 ${this.extranonce1}, extranonce2 size ${this.extranonce2Size})`);

        this.request("mining.authorize", [this.config.worker, this.config.password || "x"], (reply) => {
          if (this.socket !== socket || this.closedByUser) return;
          if (reply && reply.result === true) {
            this.log(`Authorized as ${this.config.worker}`);
            this.setStatus("authorized");
          } else {
            this.fail("Pool refused the worker name: " + (poolErrorText(reply?.error) || "not authorized"), socket);
          }
        });
      });
    });

    socket.on("data", (chunk) => {
      if (this.socket !== socket) return;
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) this.handleLine(line);
      }
      if (this.buffer.length > 2_000_000) this.buffer = "";
    });

    socket.on("error", (err) => {
      if (this.socket !== socket) return;
      this.error = err.code === "ECONNREFUSED" ? "Connection refused" : err.message || "Socket error";
      this.log(`Pool connection error: ${this.error}`, "error");
    });

    socket.on("close", () => {
      if (this.socket !== socket) return;
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.socket = null;
      this.connectedAt = null;
      this.failPending("Connection to pool closed");
      if (this.closedByUser || this.fatal) return;
      this.handleDisconnect(this.error || "Pool connection closed", false);
    });
  }

  handleDisconnect(message, noRetry) {
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.jobs.clear();
    this.extranonce1 = null;
    if (noRetry) {
      this.fatal = true;
      this.setStatus("error", message);
      return;
    }
    this.setStatus("disconnected", message);
    if (!this.autoReconnect) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser && !this.fatal) this.connect();
    }, this.reconnectDelay);
  }

  request(method, params, cb) {
    const id = this.nextId++;
    if (cb) this.pending.set(id, cb);
    this.write({ id, method, params });
    return id;
  }

  write(message) {
    const socket = this.socket;
    if (!socket || socket.destroyed) return false;
    try {
      socket.write(JSON.stringify(message) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  submitShare(jobId, extranonce2, ntime, nonce, cb) {
    return this.request("mining.submit", [this.config.worker, jobId, extranonce2, ntime, nonce], cb);
  }

  failPending(reason) {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const cb of entries) {
      try {
        cb({ result: null, error: reason });
      } catch {
        /* ignore */
      }
    }
  }

  handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg == null || typeof msg !== "object") return;

    if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
      const cb = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      cb(msg);
      return;
    }
    if (typeof msg.method === "string") {
      this.handleNotification(msg.method, Array.isArray(msg.params) ? msg.params : []);
    }
  }

  handleNotification(method, params) {
    switch (method) {
      case "mining.notify":
        this.handleNotify(params);
        break;
      case "mining.set_difficulty": {
        const d = Number(params[0]);
        const target = difficultyToTarget(d);
        if (target) {
          this.difficulty = d;
          this.target = target;
          this.log(`Pool set share difficulty to ${d}`);
          this.emit("target", { difficulty: d, target });
        }
        break;
      }
      case "mining.set_target": {
        const t = String(params[0] || "").toLowerCase();
        if (/^[0-9a-f]{64}$/.test(t)) {
          this.difficulty = null;
          this.target = t;
          this.log("Pool set a custom share target");
          this.emit("target", { difficulty: null, target: t });
        }
        break;
      }
      case "mining.set_extranonce": {
        if (typeof params[0] === "string") {
          this.extranonce1 = params[0];
          this.extranonce2Size = Math.max(0, Number(params[1]) || 0);
          this.log(`Pool updated extranonce (extranonce1 ${this.extranonce1}, extranonce2 size ${this.extranonce2Size})`);
        }
        break;
      }
      case "client.reconnect":
        this.log("Pool asked clients to reconnect");
        break;
      case "client.show_message":
        if (params[0]) this.log(String(params[0]));
        break;
      default:
        break;
    }
  }

  handleNotify(params) {
    if (!Array.isArray(params) || params.length < 9) return;
    const [jobId, prevhash, coinb1, coinb2, branches, version, nbits, ntime, clean] = params;
    if (typeof jobId !== "string" || !Array.isArray(branches)) return;

    const job = {
      jobId,
      prevhash: String(prevhash),
      coinb1: String(coinb1),
      coinb2: String(coinb2),
      merkleBranches: branches.map(String),
      version: String(version),
      nbits: String(nbits),
      ntime: String(ntime),
      clean: !!clean,
      receivedAt: Date.now(),
    };
    this.jobs.set(jobId, job);
    while (this.jobs.size > 16) {
      this.jobs.delete(this.jobs.keys().next().value);
    }
    this.emit("job", job);
  }

  close() {
    this.closedByUser = true;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.removeAllListeners();
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
    this.pending.clear();
    this.jobs.clear();
    this.status = "closed";
  }
}
