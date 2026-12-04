const http = require("http");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");

const API_ID = Number(process.env.API_ID || 0);
const API_HASH = process.env.API_HASH || "";
const CHANNEL = process.env.CHANNEL || "-1002354926121";
const PHP_ENDPOINT = process.env.PHP_ENDPOINT || "https://lootdealtricky.in/tg2wp/mig.php";
const PHP_SECRET = process.env.PHP_SECRET || "hvhjhgyuyt78687697t8784";
const STRING_SESSION = process.env.STRING_SESSION || "";

const EXPIRED_BATCH_LIMIT = Number(process.env.EXPIRED_BATCH_LIMIT || 10);
const LOOP_DELAY_MS = Number(process.env.LOOP_DELAY_MS || 2500);
const MEDIA_DOWNLOAD_TIMEOUT_MS = Number(process.env.MEDIA_DOWNLOAD_TIMEOUT_MS || 22000);
const IMGBB_UPLOAD_TIMEOUT_MS = Number(process.env.IMGBB_UPLOAD_TIMEOUT_MS || 8000);
const MAX_MEDIA_BYTES = Number(process.env.MAX_MEDIA_BYTES || 4 * 1024 * 1024); // 4 MB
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

function withTimeout(promise, ms, label = "Operation") {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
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

async function downloadBuffer(url, timeoutMs = 12000) {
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

async function connectFreshGramJsClient() {
  const client = new TelegramClient(new StringSession(STRING_SESSION), API_ID, API_HASH, {
    connectionRetries: 5,
    retryDelay: 1500,
    timeout: 20,
    autoReconnect: true,
  });
  await client.connect();
  return client;
}

async function getTelegramClient(forceReconnect = false) {
  if (!API_ID || !API_HASH || !STRING_SESSION) {
    throw new Error("Missing API_ID, API_HASH, or STRING_SESSION in environment variables");
  }

  if (forceReconnect) {
    if (clientInstance) {
      try {
        await clientInstance.disconnect();
      } catch {
        // Ignore disconnect error
      }
      clientInstance = null;
    }
    clientInitPromise = null;
  }

  if (clientInstance && clientInstance.connected) {
    return clientInstance;
  }

  if (!clientInitPromise) {
    clientInitPromise = (async () => {
      const client = await connectFreshGramJsClient();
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

  if (firstLink && hay.includes(String(firstLink).toLowerCase())) {
    score += 55;
  }
  for (const rLink of relatedLinks) {
    if (rLink && hay.includes(String(rLink).toLowerCase())) {
      score += 30;
      break;
    }
  }

  for (const num of numbers) {
    const nStr = String(num).trim();
    if (nStr && hay.includes(nStr.toLowerCase())) {
      score += 15;
    }
  }

  if (query) {
    const noiseWords = new Set(["अगर", "टरन", "जगह", "आपक", "इसस", "अपड", "नक", "पर", "और", "है", "का", "की", "के"]);
    const words = query
      .split(/\s+/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => w.length >= 2 && !noiseWords.has(w));
    for (const w of words) {
      if (hay.includes(w)) {
        score += 8;
      }
    }
  }

  const postSec = parsePostTimestamp(item);
  if (postSec && msgDateSec) {
    const diffHours = Math.abs(msgDateSec - postSec) / 3600;
    if (diffHours <= 2) score += 25;
    else if (diffHours <= 12) score += 15;
    else if (diffHours <= 48) score += 8;
  }

  return score;
}

async function downloadBestMsgMedia(client, bestMsg, item) {
  try {
    const downloaded = await withTimeout(
      client.downloadMedia(bestMsg, {}),
      MEDIA_DOWNLOAD_TIMEOUT_MS,
      `downloadMedia(post=${item.post_id || item.target_id})`
    );
    if (Buffer.isBuffer(downloaded) && downloaded.length > 0) {
      if (downloaded.length > MAX_MEDIA_BYTES) {
        console.log(
          `[worker] Skipping large media (${downloaded.length} bytes > ${MAX_MEDIA_BYTES}) for [post ${item.post_id || item.target_id}]`
        );
        return null;
      }
      return downloaded;
    }
    return null;
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.log(`[worker] GramJS download error for [post ${item.post_id || item.target_id}]: ${msg}`);
    if (msg.toLowerCase().includes("timed out") || msg.toLowerCase().includes("disconnect") || msg.toLowerCase().includes("connection")) {
      await getTelegramClient(true).catch(() => {});
    }
    return null;
  }
}

async function searchAndDownloadFromChannel(item) {
  let client = await getTelegramClient(false);
  const postTs = parsePostTimestamp(item);

  const fetchOpts = { limit: 45 };
  if (postTs) {
    fetchOpts.offsetDate = postTs + 1800;
  }

  let messages = [];
  try {
    messages = await withTimeout(
      client.getMessages(CHANNEL, fetchOpts),
      15000,
      `getMessages(post=${item.post_id || item.target_id})`
    );
  } catch (err) {
    console.log(`[worker] getMessages retry with fresh client for [post ${item.post_id || item.target_id}]: ${err && err.message ? err.message : err}`);
    client = await getTelegramClient(true);
    messages = await withTimeout(
      client.getMessages(CHANNEL, fetchOpts),
      15000,
      `getMessages-retry(post=${item.post_id || item.target_id})`
    );
  }

  const candidates = [];
  for (const m of messages || []) {
    if (!m || !m.media) continue;
    const text = m.message || "";
    const msgSec = m.date || 0;
    const sc = scoreChannelMessage(text, msgSec, item);
    if (sc >= 12) {
      candidates.push({ msg: m, score: sc, msgId: m.id });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  for (const cand of candidates.slice(0, 2)) {
    const buf = await downloadBestMsgMedia(client, cand.msg, item);
    if (buf) {
      return {
        buffer: buf,
        source: `telegram_channel(msgId=${cand.msgId},score=${cand.score})`,
      };
    }
  }

  return null;
}

async function recoverMediaForExpiredItem(item) {
  let directUrl = item.old_url || "";
  const wpMatch = directUrl.match(/https?:\/\/i[0-3]\.wp\.com\/(api\.telegram\.org\/file\/bot[^"'\s<>?&]+)/i);
  if (wpMatch) {
    directUrl = `https://${wpMatch[1]}`;
  }
  if (directUrl) {
    const buf = await downloadBuffer(directUrl, 12000);
    if (buf && buf.length <= MAX_MEDIA_BYTES) {
      return { buffer: buf, source: `direct_url(${directUrl})` };
    }
  }

  const channelRes = await searchAndDownloadFromChannel(item);
  if (channelRes && channelRes.buffer) {
    return channelRes;
  }

  return null;
}

function detectImageExtAndMime(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: "png", mime: "image/png" };
  }
  if (buf.length >= 12 && buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") {
    return { ext: "webp", mime: "image/webp" };
  }
  if (buf.length >= 6 && (buf.slice(0, 6).toString("ascii") === "GIF87a" || buf.slice(0, 6).toString("ascii") === "GIF89a")) {
    return { ext: "gif", mime: "image/gif" };
  }
  return { ext: "jpg", mime: "image/jpeg" };
}

async function uploadToImgBB(imageBuffer, postLabel = "") {
  const total = IMGBB_API_KEYS.length;
  if (total === 0) return null;

  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    console.log(`[worker] ImgBB skipped empty buffer ${postLabel}`);
    return null;
  }
  if (imageBuffer.length > MAX_MEDIA_BYTES) {
    console.log(`[worker] ImgBB skipped oversized buffer (${imageBuffer.length} bytes) ${postLabel}`);
    return null;
  }

  const { ext, mime } = detectImageExtAndMime(imageBuffer);
  let consecutiveTimeouts = 0;

  for (let i = 0; i < total; i++) {
    const idx = (keyCursor + i) % total;
    const apiKey = IMGBB_API_KEYS[idx];
    const maskedKey = `${apiKey.slice(0, 6)}...`;

    const formData = new FormData();
    formData.append("key", apiKey);
    const blob = new Blob([imageBuffer], { type: mime });
    formData.append("image", blob, `media_${Date.now()}.${ext}`);

    try {
      const res = await withTimeout(
        fetch("https://api.imgbb.com/1/upload", {
          method: "POST",
          body: formData,
        }),
        IMGBB_UPLOAD_TIMEOUT_MS,
        `imgbb-upload(key#${idx})`
      );
      const rawText = await res.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }

      if (res.ok && json && json.success && json.data && json.data.url) {
        keyCursor = (idx + 1) % total;
        return json.data.url;
      }

      consecutiveTimeouts = 0;
      const apiErr = (json && json.error && json.error.message) || rawText.slice(0, 140);
      console.log(`[worker] ImgBB key#${idx} (${maskedKey}) failed HTTP ${res.status} ${postLabel}: ${apiErr}`);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.log(`[worker] ImgBB key#${idx} (${maskedKey}) error ${postLabel}: ${msg}`);
      if (msg.toLowerCase().includes("timed out")) {
        consecutiveTimeouts++;
        if (consecutiveTimeouts >= 2) {
          console.log(`[worker] Stopping remaining ImgBB keys after 2 timeouts ${postLabel}`);
          break;
        }
      }
    }
  }

  return null;
}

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
    const postTag = `[post ${item.post_id || item.target_id}]`;
    const recovered = await recoverMediaForExpiredItem(item);

    if (!recovered || !recovered.buffer) {
      console.log(
        `[worker] Skipping ${postTag} date="${item.post_date || ""}" query="${item.search_query || ""}" firstLink="${item.first_link || ""}" | old_url=${item.old_url}`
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

    console.log(
      `[worker] MEDIA_FOUND ${postTag} source=${recovered.source} bytes=${recovered.buffer.length} | old_url=${item.old_url}`
    );

    const newImgbbUrl = await uploadToImgBB(recovered.buffer, postTag);
    if (!newImgbbUrl) {
      console.log(
        `[worker] NEW_URL_PENDING_IMGBB ${postTag} found_from=${recovered.source} | old_url=${item.old_url} -> new_url=NONE (ImgBB timeout/failed)`
      );
      continue;
    }

    const ok = await sendUpdateCallback({
      target: item.target,
      target_id: item.target_id,
      old_url: item.old_url,
      new_url: newImgbbUrl,
    });

    console.log(
      `[worker] NEW_URL_FOUND ${postTag} UpdatedExistingPost=${ok} | old_url=${item.old_url} -> new_url=${newImgbbUrl}`
    );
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
