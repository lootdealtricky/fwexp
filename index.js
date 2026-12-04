const http = require("http");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");

const API_ID = Number(process.env.API_ID || 0);
const API_HASH = process.env.API_HASH || "";
const CHANNEL = process.env.CHANNEL || "-1002354926121";
const PHP_ENDPOINT = process.env.PHP_ENDPOINT || "https://lootdealtricky.in/tg2wp/mig.php";
const PHP_SECRET = process.env.PHP_SECRET || "hvhjhgyuyt78687697t8784";
const STRING_SESSION = process.env.STRING_SESSION || "";

const EXPIRED_BATCH_LIMIT = Number(process.env.EXPIRED_BATCH_LIMIT || 15);
const LOOP_DELAY_MS = Number(process.env.LOOP_DELAY_MS || 2500);
const PORT = Number(process.env.PORT || 10000);

const IMGBB_API_KEYS = [
  "904870685da8a7a613347ca9dd71bb12",
  "1ac014abb1ae3974f6a5f2aefd471cfe",
  "72d1a839d9aa44c5b753f75fcdf07373",
  "1db21c53686390a92ddcef8c6e51fd7a",
  "96fe90ea37c61f68e1c50864e0e0e7d5",
  "ddaa9d6e90942755881721bd236e0487",
];

let keyCursor = 0;
let clientInstance = null;
let clientInitPromise = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  try {
    return { status: res.status, data: JSON.parse(text), raw: text };
  } catch {
    return { status: res.status, data: null, raw: text };
  }
}

async function downloadBuffer(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "follow" });
    if (!res.ok) return null;
    const arrBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getTelegramClient() {
  if (clientInstance) return clientInstance;
  if (!API_ID || !API_HASH || !STRING_SESSION) {
    throw new Error("Missing API_ID, API_HASH, or STRING_SESSION in environment variables");
  }
  if (!clientInitPromise) {
    clientInitPromise = (async () => {
      const client = new TelegramClient(new StringSession(STRING_SESSION), API_ID, API_HASH, {
        connectionRetries: 5,
      });
      await client.connect();
      clientInstance = client;
      console.log("[worker] GramJS client connected successfully.");
      return client;
    })().catch((err) => {
      clientInitPromise = null;
      throw err;
    });
  }
  return clientInitPromise;
}

function parsePostTimestamp(item) {
  if (typeof item.post_timestamp === "number" && item.post_timestamp > 0) {
    return item.post_timestamp;
  }
  if (item.post_date) {
    const parsed = Date.parse(String(item.post_date).replace(" ", "T"));
    if (!Number.isNaN(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }
  return null;
}

function scoreChannelMessage(msgText, msgDateSec, item) {
  const hay = (msgText || "").toLowerCase();
  if (!hay.trim()) return 0;

  let score = 0;
  const query = (item.search_query || "").trim();
  const numbers = Array.isArray(item.numbers) ? item.numbers : [];
  const firstLink = item.first_link || "";
  const relatedLinks = Array.isArray(item.related_links) ? item.related_links : [];

  // 1. Link match
  if (firstLink && hay.includes(String(firstLink).toLowerCase())) {
    score += 50;
  }
  for (const rLink of relatedLinks) {
    if (rLink && hay.includes(String(rLink).toLowerCase())) {
      score += 25;
      break;
    }
  }

  // 2. Numbers match
  for (const num of numbers) {
    const nStr = String(num).trim();
    if (nStr && hay.includes(nStr.toLowerCase())) {
      score += 15;
    }
  }

  // 3. Keywords / text match
  if (query) {
    const words = query
      .split(/\s+/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => w.length >= 2);
    for (const w of words) {
      if (hay.includes(w)) {
        score += 8;
      }
    }
  }

  // 4. Date proximity bonus
  const postSec = parsePostTimestamp(item);
  if (postSec && msgDateSec) {
    const diffHours = Math.abs(msgDateSec - postSec) / 3600;
    if (diffHours <= 6) score += 20;
    else if (diffHours <= 24) score += 12;
    else if (diffHours <= 72) score += 5;
  }

  return score;
}

async function searchAndDownloadFromChannel(item) {
  const client = await getTelegramClient();
  const postTs = parsePostTimestamp(item);

  const fetchOpts = { limit: 50 };
  if (postTs) {
    // Post ke time se thoda aage ka offsetDate taaki us waqt aur aas-paas ke channel messages milen
    fetchOpts.offsetDate = postTs + 3600;
  }

  const messages = await client.getMessages(CHANNEL, fetchOpts);
  let bestMsg = null;
  let bestScore = 0;

  for (const m of messages || []) {
    if (!m || !m.media) continue;
    const text = m.message || "";
    const msgSec = m.date || 0;
    const sc = scoreChannelMessage(text, msgSec, item);
    if (sc > bestScore) {
      bestScore = sc;
      bestMsg = m;
    }
  }

  if (!bestMsg || bestScore < 12) {
    return null;
  }

  const downloaded = await client.downloadMedia(bestMsg, {});
  if (Buffer.isBuffer(downloaded) && downloaded.length > 0) {
    return downloaded;
  }
  return null;
}

async function recoverMediaForExpiredItem(item) {
  // 1. Pehle direct old_url try karein (agar abhi bhi accessible ho)
  let directUrl = item.old_url || "";
  const wpMatch = directUrl.match(/https?:\/\/i[0-3]\.wp\.com\/(api\.telegram\.org\/file\/bot[^"'\s<>?&]+)/i);
  if (wpMatch) {
    directUrl = `https://${wpMatch[1]}`;
  }
  if (directUrl) {
    const buf = await downloadBuffer(directUrl);
    if (buf) return buf;
  }

  // 2. Post date + text/numbers + links ke hisaab se channel message se media download karein
  const channelBuf = await searchAndDownloadFromChannel(item);
  if (channelBuf) return channelBuf;

  return null;
}

async function uploadToImgBB(imageBuffer) {
  const total = IMGBB_API_KEYS.length;
  if (total === 0) return null;

  const base64Image = imageBuffer.toString("base64");

  for (let i = 0; i < total; i++) {
    const idx = (keyCursor + i) % total;
    const apiKey = IMGBB_API_KEYS[idx];

    const form = new URLSearchParams({
      key: apiKey,
      image: base64Image,
    });

    try {
      const res = await fetch("https://api.imgbb.com/1/upload", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form,
      });
      const json = await res.json();
      if (res.ok && json && json.success && json.data && json.data.url) {
        keyCursor = (idx + 1) % total;
        return json.data.url;
      }
    } catch {
      // Try next key
    }
  }

  return null;
}

// Sirf maujooda post/meta ka old_url -> new_url update karne ke liye callback (koi nayi post nahi banti)
async function sendUpdateCallback(payload) {
  const form = new URLSearchParams({
    action: "update_url",
    secret: PHP_SECRET,
    target: payload.target,
    target_id: String(payload.target_id),
    old_url: payload.old_url,
    new_url: payload.new_url || "",
    skip_reason: payload.skip_reason || "",
  });

  const { status, data } = await fetchJson(PHP_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });

  return status === 200 && data && data.ok;
}

async function processQueueOnce() {
  const url = `${PHP_ENDPOINT}?action=get_expired&secret=${encodeURIComponent(PHP_SECRET)}&limit=${EXPIRED_BATCH_LIMIT}`;
  const { status, data } = await fetchJson(url);

  if (status !== 200 || !data || !data.ok) {
    console.log(`[worker] get_expired failed (HTTP ${status})`);
    return;
  }

  const items = Array.isArray(data.items) ? data.items : [];
  if (items.length === 0) {
    console.log(`[worker] Queue empty. Waiting ${LOOP_DELAY_MS}ms...`);
    return;
  }

  console.log(`[worker] Processing ${items.length} queued items (total queued: ${data.total_queued})`);

  for (const item of items) {
    const mediaBuf = await recoverMediaForExpiredItem(item);

    if (!mediaBuf) {
      console.log(
        `[worker] Skipping [post ${item.post_id || item.target_id}] date="${item.post_date || ""}" query="${item.search_query || ""}" firstLink="${item.first_link || ""}" -> ${item.old_url}`
      );
      await sendUpdateCallback({
        target: item.target,
        target_id: item.target_id,
        old_url: item.old_url,
        new_url: "",
        skip_reason: "media_not_found_by_date_text_or_links",
      });
      continue;
    }

    const newUrl = await uploadToImgBB(mediaBuf);
    if (!newUrl) {
      console.log(`[worker] ImgBB upload failed for [post ${item.post_id || item.target_id}] ${item.old_url}`);
      continue;
    }

    // Maujooda post/meta ko naye ImgBB link se update karein (nayi post create nahi hogi)
    const ok = await sendUpdateCallback({
      target: item.target,
      target_id: item.target_id,
      old_url: item.old_url,
      new_url: newUrl,
    });

    console.log(`[worker] UpdatedExistingPost=${ok} [post ${item.post_id || item.target_id}] ${item.old_url} -> ${newUrl}`);
  }
}

async function startLoop() {
  while (true) {
    try {
      await processQueueOnce();
    } catch (err) {
      console.error("[worker] Loop error:", err && err.message ? err.message : err);
    }
    await sleep(LOOP_DELAY_MS);
  }
}

http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Migration worker running\n");
}).listen(PORT, () => {
  console.log(`[worker] HTTP server listening on port ${PORT}`);
  startLoop();
});
