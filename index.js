const http = require("http");

const PHP_MIG_URL = process.env.PHP_MIG_URL || "https://lootdealtricky.in/tg2wp/mig.php";
const WEBHOOK_SECRET = process.env.PHP_SECRET || "hvhjhgyuyt78687697t8784";
const BOT_TOKEN = process.env.BOT_TOKEN || "8985235603:AAH32YmypWuJFDXGCVdoB6i4O-ftVXKK0lI";
const CHANNEL_ID = process.env.CHANNEL_ID || "-1002354926121";
const CHANNEL_SEARCH_API_URL = process.env.CHANNEL_SEARCH_API_URL || "";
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

async function getFileUrlByFileId(fileId) {
  if (!fileId) return null;
  const apiUrl = `https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`;
  const { status, data } = await fetchJson(apiUrl);
  if (status === 200 && data && data.ok && data.result && data.result.file_path) {
    return `https://api.telegram.org/file/bot${BOT_TOKEN}/${data.result.file_path.replace(/^\/+/, "")}`;
  }
  return null;
}

// Post ke text (search_query) aur related_links dono se channel mein search karke media download karna
async function searchByTextAndLinksInChannel(item) {
  const query = (item.search_query || "").trim();
  const relatedLinks = Array.isArray(item.related_links) ? item.related_links : [];
  const candidateQueries = [];

  if (query) candidateQueries.push(query);
  for (const rLink of relatedLinks) {
    if (rLink) candidateQueries.push(rLink);
  }

  if (candidateQueries.length === 0) return null;

  // 1. Agar external channel-search endpoint set hai to query aur related_links dono bhej kar check karein
  if (CHANNEL_SEARCH_API_URL) {
    for (const qTerm of candidateQueries) {
      try {
        const endpoint =
          `${CHANNEL_SEARCH_API_URL}?channel_id=${encodeURIComponent(CHANNEL_ID)}` +
          `&q=${encodeURIComponent(query)}` +
          `&term=${encodeURIComponent(qTerm)}` +
          `&links=${encodeURIComponent(relatedLinks.join(","))}`;

        const { status, data } = await fetchJson(endpoint);
        if (status === 200 && data && data.ok) {
          if (data.media_url) {
            const buf = await downloadBuffer(data.media_url);
            if (buf) return buf;
          }
          if (data.file_id) {
            const freshUrl = await getFileUrlByFileId(data.file_id);
            if (freshUrl) {
              const buf = await downloadBuffer(freshUrl);
              if (buf) return buf;
            }
          }
        }
      } catch {
        // Continue to next candidate
      }
    }
  }

  // 2. Yahan aap apne GramJS/Telethon userbot search mein pehle `query` (post text) aur phir `relatedLinks` se channel message dhoondh kar download kar sakte hain
  return null;
}

async function recoverMediaForExpiredItem(item) {
  // Step 1: Pehle direct URL try karein
  let directUrl = item.old_url || "";
  const wpMatch = directUrl.match(/https?:\/\/i[0-3]\.wp\.com\/(api\.telegram\.org\/file\/bot[^"'\s<>?&]+)/i);
  if (wpMatch) {
    directUrl = `https://${wpMatch[1]}`;
  }
  if (directUrl) {
    const buf = await downloadBuffer(directUrl);
    if (buf) return buf;
  }

  // Step 2: Agar file_id hai to getFile se try karein
  if (item.file_id) {
    const freshUrl = await getFileUrlByFileId(item.file_id);
    if (freshUrl) {
      const buf = await downloadBuffer(freshUrl);
      if (buf) return buf;
    }
  }

  // Step 3: Post ke text (search_query) aur post se jude related_links dono se channel mein search + download
  const channelBuf = await searchByTextAndLinksInChannel(item);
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
    secret: WEBHOOK_SECRET,
    target: payload.target,
    target_id: String(payload.target_id),
    old_url: payload.old_url,
    new_url: payload.new_url || "",
    skip_reason: payload.skip_reason || "",
  });

  const { status, data } = await fetchJson(PHP_MIG_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });

  return status === 200 && data && data.ok;
}

async function processQueueOnce() {
  const url = `${PHP_MIG_URL}?action=get_expired&secret=${encodeURIComponent(WEBHOOK_SECRET)}&limit=${EXPIRED_BATCH_LIMIT}`;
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
        `[worker] Skipping [post ${item.post_id || item.target_id}] query="${item.search_query || ""}" links=${(item.related_links || []).length} -> ${item.old_url}`
      );
      await sendUpdateCallback({
        target: item.target,
        target_id: item.target_id,
        old_url: item.old_url,
        new_url: "",
        skip_reason: "media_not_found_by_text_or_links",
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
