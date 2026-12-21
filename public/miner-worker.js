// Bitcoin mining worker: builds the 80-byte header from a Stratum job and scans nonces.
// Pure JavaScript SHA-256, so it runs in any browser without dependencies.

const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const IV = new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const HEX2 = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

// SHA-256 compression. W[0..15] must hold the block; W[16..63] is filled here.
function compress(state, W, out) {
  for (let i = 16; i < 64; i++) {
    const w15 = W[i - 15];
    const w2 = W[i - 2];
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
  }
  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + S1 + ch + K[i] + W[i]) | 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (S0 + maj) | 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  out[0] = (state[0] + a) | 0;
  out[1] = (state[1] + b) | 0;
  out[2] = (state[2] + c) | 0;
  out[3] = (state[3] + d) | 0;
  out[4] = (state[4] + e) | 0;
  out[5] = (state[5] + f) | 0;
  out[6] = (state[6] + g) | 0;
  out[7] = (state[7] + h) | 0;
}

function bswap32(x) {
  return (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | ((x >>> 24) & 0xff)) >>> 0;
}

function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
    throw new Error("Invalid hex data from pool");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function hexWordBE(hex) {
  if (typeof hex !== "string" || !/^[0-9a-fA-F]{8}$/.test(hex)) throw new Error("Invalid word from pool");
  return parseInt(hex, 16) >>> 0;
}

function writeU32BE(arr, off, word) {
  arr[off] = (word >>> 24) & 255;
  arr[off + 1] = (word >>> 16) & 255;
  arr[off + 2] = (word >>> 8) & 255;
  arr[off + 3] = word & 255;
}

export function sha256Bytes(bytes) {
  const len = bytes.length;
  const bitLen = len * 8;
  const padLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(padLen);
  padded.set(bytes);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000));
  dv.setUint32(padLen - 4, bitLen >>> 0);

  const state = new Int32Array(IV);
  const W = new Int32Array(64);
  const out = new Int32Array(8);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getInt32(off + i * 4);
    compress(state, W, out);
    state.set(out);
  }
  const result = new Uint8Array(32);
  for (let i = 0; i < 8; i++) writeU32BE(result, i * 4, state[i]);
  return result;
}

export function dsha256(bytes) {
  return sha256Bytes(sha256Bytes(bytes));
}

function hex8(word) {
  return (
    HEX2[(word >>> 24) & 255] +
    HEX2[(word >>> 16) & 255] +
    HEX2[(word >>> 8) & 255] +
    HEX2[word & 255]
  );
}

// Display hash: raw digest bytes reversed (standard block explorer order).
function hashHex(h2) {
  let s = "";
  for (let i = 7; i >= 0; i--) s += hex8(bswap32(h2[i]));
  return s;
}

// Build the per-job context: coinbase -> merkle root -> first 64 header bytes -> midstate.
export function prepareJob(job) {
  if (!job || typeof job !== "object") throw new Error("Missing job");
  if (!Array.isArray(job.targetWords) || job.targetWords.length !== 8) throw new Error("Missing target");

  const coinbaseHex = job.coinb1 + job.extranonce1 + job.extranonce2 + job.coinb2;
  let merkle = dsha256(hexToBytes(coinbaseHex));
  const branches = job.merkleBranches || [];
  for (const branchHex of branches) {
    const branch = hexToBytes(branchHex);
    if (branch.length !== 32) throw new Error("Invalid merkle branch from pool");
    const pair = new Uint8Array(64);
    pair.set(merkle, 0);
    pair.set(branch, 32);
    merkle = dsha256(pair);
  }

  const prev = hexToBytes(job.prevhash);
  if (prev.length !== 32) throw new Error("Invalid prevhash from pool");

  // Block 1 of the header: version(4) + prevhash(32) + merkle root first 28 bytes.
  const block = new Uint8Array(64);
  writeU32BE(block, 0, bswap32(hexWordBE(job.version)));
  for (let k = 0; k < 8; k++) {
    block[4 + k * 4] = prev[k * 4 + 3];
    block[5 + k * 4] = prev[k * 4 + 2];
    block[6 + k * 4] = prev[k * 4 + 1];
    block[7 + k * 4] = prev[k * 4];
  }
  block.set(merkle.subarray(0, 28), 36);

  const W = new Int32Array(64);
  for (let i = 0; i < 16; i++) {
    W[i] = (block[i * 4] << 24) | (block[i * 4 + 1] << 16) | (block[i * 4 + 2] << 8) | block[i * 4 + 3];
  }
  const midstate = new Int32Array(8);
  compress(IV, W, midstate);

  return {
    jobId: String(job.jobId),
    extranonce2: String(job.extranonce2 ?? ""),
    ntime: String(job.ntime),
    midstate,
    w0: ((merkle[28] << 24) | (merkle[29] << 16) | (merkle[30] << 8) | merkle[31]) | 0,
    w1: bswap32(hexWordBE(job.ntime)) | 0,
    w2: bswap32(hexWordBE(job.nbits)) | 0,
    target: new Uint32Array(job.targetWords),
    W: new Int32Array(64),
    h1: new Int32Array(8),
    h2: new Int32Array(8),
  };
}

// Scan nonces in [start, end). Calls onShare for every nonce whose double-SHA-256
// is at or below the target. Nonce bytes in the header and in the submission are
// the same big-endian hex word, which is what Stratum pools expect.
export function scan(ctx, start, end, onShare) {
  const W = ctx.W;
  const h1 = ctx.h1;
  const h2 = ctx.h2;
  const target = ctx.target;
  const midstate = ctx.midstate;

  for (let nonce = start; nonce < end; nonce++) {
    W[0] = ctx.w0;
    W[1] = ctx.w1;
    W[2] = ctx.w2;
    W[3] = nonce | 0;
    W[4] = -2147483648; // 0x80000000 padding
    for (let i = 5; i < 15; i++) W[i] = 0;
    W[15] = 640; // header length in bits
    compress(midstate, W, h1);

    for (let i = 0; i < 8; i++) W[i] = h1[i];
    W[8] = -2147483648;
    for (let i = 9; i < 15; i++) W[i] = 0;
    W[15] = 256; // first hash length in bits
    compress(IV, W, h2);

    let ok = true;
    for (let i = 0; i < 8; i++) {
      const d = bswap32(h2[7 - i]);
      const t = target[i];
      if (d < t) break;
      if (d > t) {
        ok = false;
        break;
      }
    }
    if (ok && onShare) {
      onShare({ nonce, nonceHex: hex8(nonce >>> 0), hash: hashHex(h2) });
    }
  }
}

// ------------------------------------------------------- worker message loop ----

const CHUNK = 16384;

function initWorker() {
  let current = null; // { ctx, gen, next, end }
  let generation = 0;
  let timer = null;
  let hashesSinceStat = 0;
  let lastStatAt = performance.now();

  const schedule = () => {
    if (timer !== null || !current) return;
    timer = setTimeout(runSlice, 0);
  };

  function reportStats(forceZero) {
    const now = performance.now();
    const seconds = (now - lastStatAt) / 1000;
    const hashrate = forceZero ? 0 : seconds > 0 ? hashesSinceStat / seconds : 0;
    self.postMessage({ type: "stats", hashrate, hashes: hashesSinceStat });
    hashesSinceStat = 0;
    lastStatAt = now;
  }

  function runSlice() {
    timer = null;
    const c = current;
    if (!c) return;
    const stop = Math.min(c.next + CHUNK, c.end);
    const gen = c.gen;
    scan(c.ctx, c.next, stop, (share) => {
      self.postMessage({
        type: "share",
        jobId: c.ctx.jobId,
        extranonce2: c.ctx.extranonce2,
        ntime: c.ctx.ntime,
        nonce: share.nonceHex,
        hash: share.hash,
      });
    });
    hashesSinceStat += stop - c.next;
    c.next = stop;
    if (performance.now() - lastStatAt >= 1000) reportStats(false);
    if (c.next >= c.end) {
      // Nonce range used up. Report 0 and wait for the next job.
      reportStats(true);
      return;
    }
    if (gen === generation && current === c) schedule();
  }

  self.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "stop") {
      generation++;
      current = null;
      hashesSinceStat = 0;
      self.postMessage({ type: "stats", hashrate: 0, hashes: 0 });
      return;
    }
    if (msg.type === "target") {
      if (current && Array.isArray(msg.targetWords) && msg.targetWords.length === 8) {
        current.ctx.target = new Uint32Array(msg.targetWords);
      }
      return;
    }
    if (msg.type === "job") {
      generation++;
      let ctx;
      try {
        ctx = prepareJob(msg);
      } catch (err) {
        current = null;
        self.postMessage({ type: "error", message: err?.message || "Could not prepare the job" });
        return;
      }
      const count = Math.max(1, Math.floor(Number(msg.threadCount) || 1));
      const index = Math.min(Math.max(0, Math.floor(Number(msg.threadIndex) || 0)), count - 1);
      const range = Math.floor(4294967296 / count);
      const start = index * range;
      const end = index === count - 1 ? 4294967296 : start + range;
      current = { ctx, gen: generation, next: start, end };
      hashesSinceStat = 0;
      lastStatAt = performance.now();
      schedule();
    }
  };
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  initWorker();
}
