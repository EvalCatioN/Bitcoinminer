// Live Bitcoin network data for the earnings estimate.
// Source: mempool.space public API (no key). Refreshed every 60 seconds.
const BASE = "https://mempool.space/api";
const REFRESH_MS = 60_000;
const TIMEOUT_MS = 10_000;

const state = {
  difficulty: null,
  blockHeight: null,
  blockReward: null,
  btcPrice: null,
  updatedAt: null,
  error: null,
};

// Block subsidy in BTC: 50 BTC, halved every 210,000 blocks.
export function blockRewardAt(height) {
  const halvings = Math.floor(height / 210000);
  if (!Number.isFinite(halvings) || halvings < 0 || halvings >= 64) return 0;
  return 50 / 2 ** halvings;
}

async function getText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.text()).trim();
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function refreshNetwork() {
  try {
    const [heightText, prices] = await Promise.all([
      getText(`${BASE}/blocks/tip/height`),
      getJson(`${BASE}/v1/prices`),
    ]);
    const height = parseInt(heightText, 10);
    if (!Number.isFinite(height) || height <= 0 || height > 10_000_000) throw new Error("Bad block height");

    const hash = await getText(`${BASE}/block-height/${height}`);
    if (!/^[0-9a-f]{64}$/i.test(hash)) throw new Error("Bad block hash");

    const block = await getJson(`${BASE}/block/${hash}`);
    const difficulty = Number(block.difficulty);
    const price = Number(prices.USD);
    if (!(difficulty > 0) || !(price > 0)) throw new Error("Bad network data");

    Object.assign(state, {
      difficulty,
      blockHeight: Number(block.height) || height,
      blockReward: blockRewardAt(height),
      btcPrice: price,
      updatedAt: Date.now(),
      error: null,
    });
    console.log(
      `Network data: height ${state.blockHeight}, difficulty ${difficulty}, block reward ${state.blockReward} BTC, BTC $${price}`
    );
  } catch (err) {
    state.error = (err && err.message) || "Network data unavailable";
    console.warn("Network data refresh failed:", state.error);
  }
  return { ...state };
}

export function getNetwork() {
  return { ...state };
}

export function startNetworkRefresh() {
  refreshNetwork();
  const timer = setInterval(refreshNetwork, REFRESH_MS);
  timer.unref?.();
}
