
"use strict";

/**
 * Telegram Photo Recovery Worker
 * Version: 2.0
 *
 * Telegram MTProto + WordPress PHP Queue + ImgBB
 *
 * Existing WordPress posts/meta are updated only.
 * No new WordPress posts are created.
 */

// ==================================================
// 1. IMPORTS
// ==================================================

const http = require("http");

const {
  TelegramClient
} = require("telegram");

const {
  StringSession
} = require("telegram/sessions");

// ==================================================
// 2. ENVIRONMENT VARIABLES
// Keep existing variable names
// ==================================================

const API_ID = Number(process.env.API_ID || 0);

const API_HASH = process.env.API_HASH || "";

const CHANNEL = process.env.CHANNEL || "-1002354926121";

const PHP_ENDPOINT =
  process.env.PHP_ENDPOINT ||
  "https://lootdealtricky.in/tg2wp/mig.php";

const PHP_SECRET = process.env.PHP_SECRET || "";

const STRING_SESSION = process.env.STRING_SESSION || "";

const EXPIRED_BATCH_LIMIT = Number(
  process.env.EXPIRED_BATCH_LIMIT || 10
);

const LOOP_DELAY_MS = Number(
  process.env.LOOP_DELAY_MS || 2500
);

const MEDIA_DOWNLOAD_TIMEOUT_MS = Number(
  process.env.MEDIA_DOWNLOAD_TIMEOUT_MS || 22000
);

const IMGBB_UPLOAD_TIMEOUT_MS = Number(
  process.env.IMGBB_UPLOAD_TIMEOUT_MS || 20000
);

const MAX_MEDIA_BYTES = Number(
  process.env.MAX_MEDIA_BYTES || 4 * 1024 * 1024
);

const PORT = Number(process.env.PORT || 10000);

// ImgBB keys are supplied through environment variables.
// Format: IMGBB_API_KEYS=KEY1,KEY2,KEY3

const IMGBB_API_KEYS = (
  process.env.IMGBB_API_KEYS || ""
)
  .split(",")
  .map((key) => key.trim())
  .filter(Boolean);

// ==================================================
// 3. WORKER SETTINGS
// ==================================================

const MIN_MATCH_SCORE = Number(
  process.env.MIN_MATCH_SCORE || 35
);

const MIN_MATCH_GAP = Number(
  process.env.MIN_MATCH_GAP || 12
);

const MESSAGE_SEARCH_LIMIT = Number(
  process.env.MESSAGE_SEARCH_LIMIT || 100
);

const RETRY_COOLDOWN_MS = Number(
  process.env.RETRY_COOLDOWN_MS || 600000
);

const MAX_RETRY_ATTEMPTS = Number(
  process.env.MAX_RETRY_ATTEMPTS || 5
);

const REQUEST_TIMEOUT_MS = 20000;

// ==================================================
// 4. GLOBAL STATE
// ==================================================

let keyCursor = 0;

let clientInstance = null;

let clientInitPromise = null;

let workerBusy = false;

// Prevent repeatedly retrying the same item.
// This cache is in-memory and resets when the process restarts.

const retryCache = new Map();

// ==================================================
// 5. BASIC HELPERS
// ==================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function itemKey(item) {
  return [
    item.target || "",
    item.target_id || "",
    item.old_url || ""
  ].join("|");
}

function log(message) {
  console.log(
    `[${new Date().toISOString()}] ${message}`
  );
}

function withTimeout(promise, ms, label = "Operation") {
  let timer;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(`${label} timed out after ${ms}ms`)
      );
    }, ms);
  });

  return Promise.race([
    promise,
    timeoutPromise
  ]).finally(() => {
    clearTimeout(timer);
  });
}

// ==================================================
// 6. HTTP HELPERS
// ==================================================

async function fetchJson(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const text = await res.text();

    let data = null;

    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }

    return {
      status: res.status,
      ok: res.ok,
      data,
      raw: text
    };

  } finally {
    clearTimeout(timer);
  }
}

async function downloadBuffer(url, timeoutMs = 12000) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow"
    });

    if (!res.ok) {
      return null;
    }

    const contentLength = Number(
      res.headers.get("content-length") || 0
    );

    if (
      contentLength > 0 &&
      contentLength > MAX_MEDIA_BYTES
    ) {
      return null;
    }

    const arrBuf = await res.arrayBuffer();

    const buf = Buffer.from(arrBuf);

    if (
      buf.length === 0 ||
      buf.length > MAX_MEDIA_BYTES
    ) {
      return null;
    }

    return buf;

  } catch {
    return null;

  } finally {
    clearTimeout(timer);
  }
}

// ==================================================
// 7. GRAMJS CONNECTION
// ==================================================

async function connectFreshGramJsClient() {

  const client = new TelegramClient(
    new StringSession(STRING_SESSION),
    API_ID,
    API_HASH,
    {
      connectionRetries: 5,
      retryDelay: 1500,
      timeout: 20,
      autoReconnect: true
    }
  );

  await client.connect();

  const authorized = await client.isUserAuthorized();

  if (!authorized) {
    await client.disconnect();

    throw new Error(
      "Telegram session is not authorized. Generate a valid StringSession."
    );
  }

  return client;
}

async function getTelegramClient(forceReconnect = false) {

  if (!API_ID || !API_HASH || !STRING_SESSION) {
    throw new Error(
      "Missing API_ID, API_HASH, or STRING_SESSION in environment variables."
    );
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

      log("GramJS connected and authorized.");

      return client;

    })().catch((err) => {

      clientInitPromise = null;

      throw err;
    });
  }

  return clientInitPromise;
}

// ==================================================
// 8. DATE HELPERS
// ==================================================

function parsePostTimestamp(item) {

  if (
    typeof item.post_timestamp === "number" &&
    item.post_timestamp > 0
  ) {
    return item.post_timestamp;
  }

  if (item.post_date) {

    const parsed = Date.parse(
      String(item.post_date).replace(" ", "T")
    );

    if (!Number.isNaN(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }

  return null;
}

// ==================================================
// 9. TEXT NORMALIZATION
// ==================================================

function normalizeText(value) {

  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getMessageText(msg) {

  let text = String(msg.message || "");

  // Include URLs from message entities where available.

  const entities = msg.entities || [];

  for (const entity of entities) {

    if (entity.url) {
      text += " " + entity.url;
    }

    if (entity.textUrl) {
      text += " " + entity.textUrl;
    }
  }

  return text;
}

function extractUrls(text) {

  const matches = String(text || "").match(
    /https?:\/\/[^\s<>"'()[\]]+/gi
  ) || [];

  return matches.map((url) =>
    url.replace(/[.,;!?]+$/, "")
  );
}

function normalizeUrl(url) {

  try {

    const parsed = new URL(String(url));

    const hostname = parsed.hostname
      .toLowerCase()
      .replace(/^www\./, "");

    return (
      hostname +
      parsed.pathname.replace(/\/+$/, "") +
      parsed.search
    );

  } catch {
    return String(url || "")
      .trim()
      .toLowerCase();
  }
}

// ==================================================
// 10. MESSAGE MATCHING
// ==================================================

function scoreChannelMessage(
  msgText,
  msgDateSec,
  item
) {

  const rawText = String(msgText || "");

  const hay = normalizeText(rawText);

  if (!hay) {
    return 0;
  }

  let score = 0;

  const query = normalizeText(
    item.search_query || ""
  );

  const numbers = Array.isArray(item.numbers)
    ? item.numbers
    : [];

  const firstLink = item.first_link || "";

  const relatedLinks = Array.isArray(
    item.related_links
  )
    ? item.related_links
    : [];

  const messageUrls = extractUrls(rawText)
    .map(normalizeUrl);

  // Exact first product link match.

  if (firstLink) {

    const normalized = normalizeUrl(firstLink);

    if (messageUrls.includes(normalized)) {
      score += 65;
    }
  }

  // Related product link match.

  for (const link of relatedLinks) {

    if (
      link &&
      messageUrls.includes(normalizeUrl(link))
    ) {
      score += 35;
      break;
    }
  }

  // Caption keyword matching.

  if (query) {

    const noiseWords = new Set([
      "अगर", "टरन", "जगह", "आपक",
      "इसस", "अपड", "नक", "पर",
      "और", "है", "का", "की", "के",
      "the", "and", "for", "with",
      "this", "that", "from", "your"
    ]);

    const words = query
      .split(/\s+/)
      .filter((word) =>
        word.length >= 2 &&
        !noiseWords.has(word)
      );

    let matched = 0;

    for (const word of words) {

      if (hay.includes(word)) {
        matched++;
      }
    }

    score += Math.min(matched * 8, 40);
  }

  // Numeric matching.

  let numberMatches = 0;

  for (const num of numbers) {

    const n = String(num).trim();

    if (
      n &&
      new RegExp(
        `(^|\\D)${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\D|$)`
      ).test(rawText)
    ) {
      numberMatches++;
    }
  }

  score += Math.min(numberMatches * 5, 15);

  // Date proximity.

  const postSec = parsePostTimestamp(item);

  if (postSec && msgDateSec) {

    const diffHours = Math.abs(
      msgDateSec - postSec
    ) / 3600;

    if (diffHours <= 1) {
      score += 30;
    } else if (diffHours <= 6) {
      score += 24;
    } else if (diffHours <= 24) {
      score += 18;
    } else if (diffHours <= 72) {
      score += 10;
    } else if (diffHours <= 168) {
      score += 4;
    }
  }

  return score;
}

// ==================================================
// 11. PHOTO DETECTION
// ==================================================

function isTelegramPhotoMessage(msg) {

  if (!msg || !msg.media) {
    return false;
  }

  // Telegram native photo.

  if (msg.photo) {
    return true;
  }

  const mediaClass = msg.media.className || "";

  return mediaClass === "MessageMediaPhoto";
}

// ==================================================
// 12. IMAGE VALIDATION
// ==================================================

function detectImageExtAndMime(buf) {

  if (
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    return {
      ext: "jpg",
      mime: "image/jpeg"
    };
  }

  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return {
      ext: "png",
      mime: "image/png"
    };
  }

  if (
    buf.length >= 12 &&
    buf.slice(0, 4).toString("ascii") === "RIFF" &&
    buf.slice(8, 12).toString("ascii") === "WEBP"
  ) {
    return {
      ext: "webp",
      mime: "image/webp"
    };
  }

  if (
    buf.length >= 6 &&
    (
      buf.slice(0, 6).toString("ascii") === "GIF87a" ||
      buf.slice(0, 6).toString("ascii") === "GIF89a"
    )
  ) {
    return {
      ext: "gif",
      mime: "image/gif"
    };
  }

  return null;
}

// ==================================================
// 13. DOWNLOAD ORIGINAL TELEGRAM PHOTO
// ==================================================

async function downloadBestMsgMedia(
  client,
  bestMsg,
  item
) {

  try {

    const downloaded = await withTimeout(
      client.downloadMedia(bestMsg, {}),
      MEDIA_DOWNLOAD_TIMEOUT_MS,
      `downloadMedia(post=${item.post_id || item.target_id})`
    );

    if (
      !Buffer.isBuffer(downloaded) ||
      downloaded.length === 0
    ) {
      return null;
    }

    if (downloaded.length > MAX_MEDIA_BYTES) {

      log(
        `Photo too large: ${downloaded.length} bytes.`
      );

      return null;
    }

    // Verify actual image format.

    const imageInfo = detectImageExtAndMime(downloaded);

    if (!imageInfo) {

      log(
        `Rejected non-image media for post ${item.post_id || item.target_id}.`
      );

      return null;
    }

    return downloaded;

  } catch (err) {

    const message = err && err.message
      ? err.message
      : String(err);

    log(
      `GramJS download error: ${message}`
    );

    if (
      /timed out|disconnect|connection|flood wait/i.test(message)
    ) {

      if (/flood wait/i.test(message)) {
        log("Telegram FloodWait detected. Avoiding aggressive reconnect.");
      } else {
        await getTelegramClient(true).catch(() => {});
      }
    }

    return null;
  }
}

// ==================================================
// 14. FIND ORIGINAL CHANNEL PHOTO
// ==================================================

async function searchAndDownloadFromChannel(item) {

  let client = await getTelegramClient(false);

  // Queue channel username takes priority.
  // CHANNEL environment variable remains fallback.

  const channel =
    item.channel_username ||
    item.channel_id ||
    CHANNEL;

  const postTs = parsePostTimestamp(item);

  let entity;

  try {

    entity = await client.getEntity(channel);

  } catch (err) {

    log(
      `Cannot access channel ${channel}: ${err.message}`
    );

    return null;
  }

  const fetchOptions = {
    limit: MESSAGE_SEARCH_LIMIT
  };

  // Telegram offsetDate returns messages before this date.
  // Use a small margin after the original post date.

  if (postTs) {

    fetchOptions.offsetDate = postTs + 3600;
  }

  let messages = [];

  try {

    messages = await withTimeout(
      client.getMessages(entity, fetchOptions),
      20000,
      `getMessages(post=${item.post_id || item.target_id})`
    );

  } catch (err) {

    log(
      `Channel search retry: ${err.message}`
    );

    if (/flood wait/i.test(err.message || "")) {
      throw err;
    }

    client = await getTelegramClient(true);

    entity = await client.getEntity(channel);

    messages = await withTimeout(
      client.getMessages(entity, fetchOptions),
      20000,
      "getMessages-retry"
    );
  }

  const candidates = [];

  for (const msg of messages || []) {

    if (!msg || !isTelegramPhotoMessage(msg)) {
      continue;
    }

    const text = getMessageText(msg);

    const msgDate = Number(msg.date || 0);

    const score = scoreChannelMessage(
      text,
      msgDate,
      item
    );

    if (score >= MIN_MATCH_SCORE) {

      candidates.push({
        msg,
        score,
        msgId: msg.id,
        date: msgDate,
        text
      });
    }
  }

  candidates.sort(
    (a, b) => b.score - a.score
  );

  if (candidates.length === 0) {

    log(
      `No matching photo found for post ${item.post_id || item.target_id}.`
    );

    return null;
  }

  const best = candidates[0];

  const second = candidates[1];

  // Avoid attaching an ambiguous photo to the wrong post.

  if (
    second &&
    best.score - second.score < MIN_MATCH_GAP
  ) {

    log(
      `Ambiguous match rejected. Top scores: ${best.score}, ${second.score}.`
    );

    return null;
  }

  log(
    `Best Telegram photo match: message=${best.msgId}, score=${best.score}.`
  );

  const buffer = await downloadBestMsgMedia(
    client,
    best.msg,
    item
  );

  if (!buffer) {
    return null;
  }

  return {
    buffer,

    source: `telegram_channel(msgId=${best.msgId},score=${best.score})`,

    messageId: best.msgId,

    score: best.score
  };
}

// ==================================================
// 15. RECOVERY PROCESS
// ==================================================

async function recoverMediaForExpiredItem(item) {

  // Try old URL first.
  // This is useful when the URL is still temporarily valid.

  let directUrl = item.old_url || "";

  const wpMatch = directUrl.match(
    /https?:\/\/i[0-3]\.wp\.com\/(api\.telegram\.org\/file\/bot[^"'\s<>?&]+)/i
  );

  if (wpMatch) {

    directUrl = `https://${wpMatch[1]}`;
  }

  if (directUrl) {

    const directBuffer = await downloadBuffer(
      directUrl,
      12000
    );

    if (directBuffer) {

      const imageInfo = detectImageExtAndMime(
        directBuffer
      );

      if (imageInfo) {

        return {
          buffer: directBuffer,
          source: "direct_telegram_url"
        };
      }
    }
  }

  // Direct URL failed.
  // Search original channel message using MTProto.

  const channelResult =
    await searchAndDownloadFromChannel(item);

  if (
    channelResult &&
    channelResult.buffer
  ) {
    return channelResult;
  }

  return null;
}

// ==================================================
// 16. IMGBB UPLOAD
// ==================================================

async function uploadToImgBB(
  imageBuffer,
  postLabel = ""
) {

  const total = IMGBB_API_KEYS.length;

  if (total === 0) {

    log("No ImgBB API keys configured.");

    return null;
  }

  if (
    !Buffer.isBuffer(imageBuffer) ||
    imageBuffer.length === 0 ||
    imageBuffer.length > MAX_MEDIA_BYTES
  ) {
    return null;
  }

  const imageInfo = detectImageExtAndMime(
    imageBuffer
  );

  if (!imageInfo) {
    return null;
  }

  for (let attempt = 0; attempt < total; attempt++) {

    const idx = (keyCursor + attempt) % total;

    const apiKey = IMGBB_API_KEYS[idx];

    const maskedKey =
      `${apiKey.slice(0, 5)}...`;

    const controller = new AbortController();

    const timer = setTimeout(
      () => controller.abort(),
      IMGBB_UPLOAD_TIMEOUT_MS
    );

    try {

      const formData = new FormData();

      formData.append("key", apiKey);

      const blob = new Blob(
        [imageBuffer],
        {
          type: imageInfo.mime
        }
      );

      formData.append(
        "image",
        blob,
        `telegram_${Date.now()}.${imageInfo.ext}`
      );

      const response = await fetch(
        "https://api.imgbb.com/1/upload",
        {
          method: "POST",
          body: formData,
          signal: controller.signal
        }
      );

      const rawText = await response.text();

      let json = null;

      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }

      if (
        response.ok &&
        json &&
        json.success &&
        json.data &&
        json.data.url
      ) {

        keyCursor = (idx + 1) % total;

        log(
          `ImgBB upload successful ${postLabel}.`
        );

        return json.data.url;
      }

      log(
        `ImgBB key #${idx} (${maskedKey}) failed HTTP ${response.status}: ${rawText.slice(0, 120)}`
      );

    } catch (err) {

      log(
        `ImgBB key #${idx} (${maskedKey}) error: ${err.message}`
      );

    } finally {

      clearTimeout(timer);
    }
  }

  return null;
}

// ==================================================
// 17. PHP UPDATE CALLBACK
// ==================================================

async function sendUpdateCallback(payload) {

  if (!PHP_SECRET) {
    throw new Error("PHP_SECRET is missing.");
  }

  const form = new URLSearchParams({
    action: "update_url",

    secret: PHP_SECRET,

    target: payload.target,

    target_id: String(payload.target_id),

    old_url: payload.old_url,

    new_url: payload.new_url || "",

    skip_reason: ""
  });

  const result = await fetchJson(
    PHP_ENDPOINT,
    {
      method: "POST",

      headers: {
        "Content-Type":
          "application/x-www-form-urlencoded"
      },

      body: form
    },
    30000
  );

  if (
    result.status !== 200 ||
    !result.data ||
    !result.data.ok
  ) {

    log(
      `PHP callback failed HTTP ${result.status}: ${result.raw.slice(0, 200)}`
    );

    return false;
  }

  // The PHP endpoint returns success when the URL was updated
  // or when the URL was already updated.

  return Boolean(
    result.data.success ||
    result.data.updated ||
    result.data.already_updated
  );
}

// ==================================================
// 18. PHP QUEUE FETCH
// ==================================================

async function fetchExpiredQueue() {

  if (!PHP_SECRET) {
    throw new Error("PHP_SECRET is missing.");
  }

  const url = new URL(PHP_ENDPOINT);

  url.searchParams.set("action", "get_expired");

  url.searchParams.set("secret", PHP_SECRET);

  url.searchParams.set(
    "limit",
    String(EXPIRED_BATCH_LIMIT)
  );

  const result = await fetchJson(
    url.toString(),
    {},
    20000
  );

  if (
    result.status !== 200 ||
    !result.data ||
    !result.data.ok
  ) {

    throw new Error(
      `get_expired failed HTTP ${result.status}: ${result.raw.slice(0, 200)}`
    );
  }

  return result.data;
}

// ==================================================
// 19. RETRY COOLDOWN
// ==================================================

function isCoolingDown(item) {

  const key = itemKey(item);

  const record = retryCache.get(key);

  if (!record) {
    return false;
  }

  if (Date.now() >= record.nextRetry) {

    retryCache.delete(key);

    return false;
  }

  return true;
}

function recordFailure(item, reason) {

  const key = itemKey(item);

  const previous = retryCache.get(key);

  const attempts = previous
    ? previous.attempts + 1
    : 1;

  const delay = Math.min(
    RETRY_COOLDOWN_MS * Math.pow(2, attempts - 1),
    60 * 60 * 1000
  );

  retryCache.set(key, {
    attempts,
    nextRetry: Date.now() + delay,
    reason
  });

  log(
    `Recovery failed. Attempt=${attempts}/${MAX_RETRY_ATTEMPTS}. Next retry in ${Math.round(delay / 60000)} minutes.`
  );

  if (attempts >= MAX_RETRY_ATTEMPTS) {

    log(
      `Maximum in-memory retry count reached for ${key}.`
    );
  }
}

function recordSuccess(item) {

  retryCache.delete(itemKey(item));
}

// ==================================================
// 20. PROCESS ONE QUEUE ITEM
// ==================================================

async function processOneItem(item) {

  const postTag =
    `[post ${item.post_id || item.target_id}]`;

  const key = itemKey(item);

  if (isCoolingDown(item)) {

    log(
      `Cooldown active ${postTag}.`
    );

    return;
  }

  const record = retryCache.get(key);

  if (
    record &&
    record.attempts >= MAX_RETRY_ATTEMPTS
  ) {

    return;
  }

  log(
    `Starting photo recovery ${postTag} | query="${item.search_query || ""}"`
  );

  // Step 1: Find and download original photo.

  let recovered;

  try {

    recovered = await recoverMediaForExpiredItem(item);

  } catch (err) {

    recordFailure(item, err.message);

    log(
      `Telegram recovery error ${postTag}: ${err.message}`
    );

    return;
  }

  if (
    !recovered ||
    !recovered.buffer
  ) {

    recordFailure(
      item,
      "original_photo_not_found"
    );

    log(
      `Photo not found ${postTag}. Queue item retained for retry.`
    );

    // IMPORTANT:
    // Do not send skip_reason here.
    // PHP would remove the item from the queue.

    return;
  }

  log(
    `PHOTO_FOUND ${postTag} source=${recovered.source} bytes=${recovered.buffer.length}`
  );

  // Step 2: Upload recovered photo to ImgBB.

  const newImgbbUrl = await uploadToImgBB(
    recovered.buffer,
    postTag
  );

  if (!newImgbbUrl) {

    recordFailure(
      item,
      "imgbb_upload_failed"
    );

    log(
      `ImgBB upload failed ${postTag}. Queue item retained.`
    );

    return;
  }

  // Step 3: Update existing WordPress post/meta.

  let callbackSuccess = false;

  try {

    callbackSuccess = await sendUpdateCallback({
      target: item.target,

      target_id: item.target_id,

      old_url: item.old_url,

      new_url: newImgbbUrl
    });

  } catch (err) {

    log(
      `WordPress update error ${postTag}: ${err.message}`
    );
  }

  if (!callbackSuccess) {

    recordFailure(
      item,
      "wordpress_update_failed"
    );

    log(
      `WordPress update not confirmed ${postTag}.`
    );

    return;
  }

  recordSuccess(item);

  log(
    `RECOVERY_SUCCESS ${postTag} source=${recovered.source} new_url=${newImgbbUrl}`
  );
}

// ==================================================
// 21. PROCESS QUEUE
// ==================================================

async function processQueueOnce() {

  if (workerBusy) {
    return;
  }

  workerBusy = true;

  try {

    const data = await fetchExpiredQueue();

    const items = Array.isArray(data.items)
      ? data.items
      : [];

    if (items.length === 0) {

      log(
        `Queue empty. Waiting ${LOOP_DELAY_MS}ms.`
      );

      return;
    }

    log(
      `Queue fetched: ${items.length} items | Total=${data.total_queued}`
    );

    let processed = 0;

    for (const item of items) {

      if (!item.old_url || !item.target || !item.target_id) {

        log("Invalid queue item ignored.");

        continue;
      }

      if (isCoolingDown(item)) {
        continue;
      }

      await processOneItem(item);

      processed++;

      await sleep(1000);
    }

    if (processed === 0) {

      log(
        "All fetched items are in retry cooldown."
      );
    }

  } finally {

    workerBusy = false;
  }
}

// ==================================================
// 22. HEALTH SERVER
// ==================================================

const server = http.createServer((req, res) => {

  const pathname = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`
  ).pathname;

  if (pathname === "/health") {

    res.writeHead(200, {
      "Content-Type": "application/json"
    });

    res.end(
      JSON.stringify({
        ok: true,
        service: "telegram-photo-recovery",
        telegram_connected: Boolean(
          clientInstance && clientInstance.connected
        ),
        worker_busy: workerBusy,
        time: new Date().toISOString()
      })
    );

    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8"
  });

  res.end(
    "Telegram Photo Recovery Worker Running\n"
  );
});

// ==================================================
// 23. MAIN LOOP
// ==================================================

async function startLoop() {

  log("Telegram Photo Recovery Worker started.");

  log(`Channel fallback: ${CHANNEL}`);

  log(`PHP endpoint: ${PHP_ENDPOINT}`);

  log(`Batch limit: ${EXPIRED_BATCH_LIMIT}`);

  log(`Maximum photo size: ${MAX_MEDIA_BYTES} bytes`);

  log(`ImgBB keys configured: ${IMGBB_API_KEYS.length}`);

  while (true) {

    try {

      await processQueueOnce();

    } catch (err) {

      log(
        `Main loop error: ${err.message || err}`
      );

      if (
        /disconnect|connection|socket/i.test(
          err.message || ""
        )
      ) {

        await getTelegramClient(true).catch(
          (e) => log(`Reconnect failed: ${e.message}`)
        );
      }
    }

    await sleep(LOOP_DELAY_MS);
  }
}

// ==================================================
// 24. START SERVER AND WORKER
// ==================================================

server.listen(PORT, "0.0.0.0", () => {

  log(`HTTP server listening on port ${PORT}`);

  startLoop().catch((err) => {
    log(`Worker stopped: ${err.message}`);
  });
});

// ==================================================
// 25. GRACEFUL SHUTDOWN
// ==================================================

async function shutdown(signal) {

  log(`${signal} received. Shutting down.`);

  try {

    server.close();

    if (clientInstance) {
      await clientInstance.disconnect();
    }

  } catch (err) {

    log(`Shutdown error: ${err.message}`);
  }

  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));

process.on("SIGINT", () => shutdown("SIGINT"));
