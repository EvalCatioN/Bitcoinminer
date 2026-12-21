// Outbound webhooks through Svix.
// Svix signs every message to the Standard Webhooks spec and handles
// retries and delivery logs for each customer endpoint.
import { Svix } from "svix";

const API_KEY = String(process.env.SVIX_API_KEY ?? "").trim();
// Svix application UID for this miner. Svix creates it on the first send.
const APP_ID = String(process.env.SVIX_APP_ID ?? "").trim() || "collective-bitcoin-miner";

const svix = API_KEY ? new Svix(API_KEY) : null;
let appReady = null;

function ensureApp() {
  if (!appReady) {
    appReady = svix.application
      .getOrCreate({ name: "Collective Bitcoin Miner", uid: APP_ID })
      .catch((err) => {
        appReady = null;
        throw err;
      });
  }
  return appReady;
}

export function webhooksEnabled() {
  return svix !== null;
}

// Send one event to the Svix application. Never throws: a webhook failure
// must not stop the miner.
export async function sendWebhook(eventType, payload) {
  if (!svix) return false;
  try {
    await ensureApp();
    await svix.message.create(APP_ID, {
      eventType,
      payload: { type: eventType, ...payload },
    });
    return true;
  } catch (err) {
    console.error(`Webhook ${eventType} failed: ${err?.message || err}`);
    return false;
  }
}
