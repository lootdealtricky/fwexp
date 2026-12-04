
"use strict";

/*
|--------------------------------------------------------------------------
| LDT Telegram Expired Photo Recovery Worker
|--------------------------------------------------------------------------
| Telegram channel -> Find original photo -> Download -> ImgBB -> WordPress
|
| IMPORTANT:
| 1. Only Telegram photos are recovered.
| 2. No new WordPress posts are created.
| 3. If a photo is not found, the queue item remains pending.
| 4. Never send skip_reason for a normal "photo not found" result.
|--------------------------------------------------------------------------
*/

const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const crypto = require("crypto");
const http = require("http");

// ==========================================================================
// 1. EXISTING ENVIRONMENT VARIABLES
// ==========================================================================

const API_ID = Number(process.env.API_ID || 0);
const API_HASH = process.env.API_HASH || "";

const CHANNEL = process.env.CHANNEL || "";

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


// ==========================================================================
// 2. HARDCODED SETTINGS
//    These do NOT need Environment Variables.
// ==========================================================================

// Replace these placeholders with your NEW ImgBB API keys.
// Do not reuse keys that have already been exposed publicly.

const IMGBB_API_KEYS = [
    "904870685da8a7a613347ca9dd71bb12",
    "1ac014abb1ae3974f6a5f2aefd471cfe",
    "72d1a839d9aa44c5b753f75fcdf07373",
    "1db21c53686390a92ddcef8c6e51fd7a",
    "96fe90ea37c61f68e1c50864e0e0e7d5",
    "ddaa9d6e90942755881721bd236e0487"
];

const MIN_MATCH_SCORE = 35;
const MIN_MATCH_GAP = 12;

const MESSAGE_SEARCH_LIMIT = 300;


const REQUEST_TIMEOUT_MS = 20000;

const VALID_IMGBB_API_KEYS = IMGBB_API_KEYS.filter(
    key =>
        typeof key === "string" &&
        key.trim() !== "" &&
        !key.startsWith("PASTE_NEW_")
);


// ==========================================================================
// 3. GLOBAL VARIABLES
// ==========================================================================

let telegramClient = null;
let workerRunning = false;
let shuttingDown = false;

let imgBBKeyIndex = 0;

// Prevent a failed PHP callback from causing the same recovery attempt again
// during this process lifetime. The worker will only retry mark_failed persistence.
const permanentFailurePending = new Map();



// ==========================================================================
// 4. LOGGING
// ==========================================================================

function log(message, extra = "") {
    const timestamp = new Date().toISOString();

    if (extra !== "") {
        console.log(`[${timestamp}] ${message}`, extra);
    } else {
        console.log(`[${timestamp}] ${message}`);
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}


// ==========================================================================
// 5. CONFIGURATION VALIDATION
// ==========================================================================

function validateConfiguration() {
    const missing = [];

    if (!API_ID || !Number.isFinite(API_ID)) {
        missing.push("API_ID");
    }

    if (!API_HASH) {
        missing.push("API_HASH");
    }

    if (!PHP_SECRET) {
        missing.push("PHP_SECRET");
    }

    if (!STRING_SESSION) {
        missing.push("STRING_SESSION");
    }

    if (!PHP_ENDPOINT) {
        missing.push("PHP_ENDPOINT");
    }

    if (VALID_IMGBB_API_KEYS.length === 0) {
        missing.push("At least one valid ImgBB API key in index.js");
    }

    if (missing.length > 0) {
        throw new Error(
            "Missing configuration: " + missing.join(", ")
        );
    }

    try {
        new URL(PHP_ENDPOINT);
    } catch {
        throw new Error("PHP_ENDPOINT is not a valid URL.");
    }

    log("Configuration validation successful.");
    log(`ImgBB API keys available: ${VALID_IMGBB_API_KEYS.length}`);
}


// ==========================================================================
// 6. GENERIC TIMEOUT HELPER
// ==========================================================================

async function withTimeout(promise, timeoutMs, errorMessage) {
    let timeout;

    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timeout = setTimeout(() => {
                    reject(new Error(errorMessage || "Operation timed out"));
                }, timeoutMs);
            })
        ]);
    } finally {
        clearTimeout(timeout);
    }
}


// ==========================================================================
// 7. HTTP REQUEST HELPER
// ==========================================================================

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();

    const timeout = setTimeout(() => {
        controller.abort();
    }, timeoutMs);

    try {
        return await fetch(url, {
            ...options,
            signal: controller.signal
        });
    } finally {
        clearTimeout(timeout);
    }
}


// ==========================================================================
// 8. TELEGRAM CONNECTION
// ==========================================================================

async function connectTelegram() {
    log("Connecting to Telegram...");

    const session = new StringSession(STRING_SESSION);

    telegramClient = new TelegramClient(
        session,
        API_ID,
        API_HASH,
        {
            connectionRetries: 5,
            autoReconnect: true,
            requestRetries: 3,
            retryDelay: 2000
        }
    );

    await telegramClient.connect();

    const authorized = await telegramClient.isUserAuthorized();

    if (!authorized) {
        throw new Error(
            "Telegram session is not authorized. Generate a valid STRING_SESSION."
        );
    }

    const me = await telegramClient.getMe();

    log(
        `Telegram connected successfully. Account ID: ${me.id}`
    );

    log(
        "Session is authorized. Original Telegram posts can now be searched."
    );
}


// ==========================================================================
// 9. NORMALIZATION HELPERS
// ==========================================================================

function normalizeText(value) {
    return String(value || "")
        .toLowerCase()
        .replace(/https?:\/\/\S+/gi, " ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function extractWords(value) {
    return normalizeText(value)
        .split(" ")
        .filter(word => word.length >= 3);
}

function uniqueArray(items) {
    return [...new Set(items)];
}

function extractUrls(value) {
    const matches = String(value || "").match(
        /https?:\/\/[^\s<>"')\]]+/gi
    );

    return matches || [];
}

function normalizeUrl(value) {
    try {
        const url = new URL(value);

        url.hash = "";

        return url.hostname
            .toLowerCase()
            .replace(/^www\./, "") +
            url.pathname.replace(/\/+$/, "") +
            url.search;
    } catch {
        return String(value || "")
            .toLowerCase()
            .trim()
            .replace(/\/+$/, "");
    }
}

// The first product URL in the source caption is the primary identity key.
// Telegram Bot API file URLs are image URLs, not product links, so exclude them.
function isExpiredTelegramFileUrl(value) {
    try {
        const url = new URL(value);
        return /(^|\.)api\.telegram\.org$/i.test(url.hostname) &&
            url.pathname.includes("/file/bot");
    } catch {
        return false;
    }
}

function getPrimaryProductUrl(item) {
    const candidates = [];

    if (typeof item.first_link === "string" && item.first_link.trim()) {
        candidates.push(...extractUrls(item.first_link));
        if (/^https?:\/\//i.test(item.first_link.trim())) {
            candidates.unshift(item.first_link.trim());
        }
    }

    // Preserve source caption order: the first URL in the original caption wins.
    for (const field of [item.source_text, item.caption, item.search_query]) {
        if (typeof field === "string" && field.trim()) {
            candidates.push(...extractUrls(field));
        }
    }

    if (typeof item.product_url === "string" && item.product_url.trim()) {
        candidates.push(...extractUrls(item.product_url));
        if (/^https?:\/\//i.test(item.product_url.trim())) {
            candidates.push(item.product_url.trim());
        }
    }

    const oldUrl = normalizeUrl(item.old_url || "");
    for (const candidate of candidates) {
        const cleaned = String(candidate).replace(/[.,;!?]+$/, "");
        const normalized = normalizeUrl(cleaned);
        if (!normalized || normalized === oldUrl || isExpiredTelegramFileUrl(cleaned)) {
            continue;
        }
        return { raw: cleaned, normalized };
    }

    return null;
}

function getMessageUrls(message) {
    const text = getMessageText(message);
    const urls = extractUrls(text);

    // Telegram can store a clickable URL in a TextUrl entity, where the URL
    // is not necessarily present in the visible caption text.
    for (const entity of (message?.entities || [])) {
        const className = entity?.className || entity?.constructor?.name || "";
        if (/MessageEntityTextUrl/i.test(className) && entity.url) {
            urls.push(String(entity.url));
        }
    }

    return uniqueArray(urls.map(normalizeUrl).filter(Boolean));
}

function extractNumbers(value) {
    return uniqueArray(
        String(value || "").match(/\d+(?:\.\d+)?/g) || []
    );
}

function getMessageText(message) {
    if (!message) return "";

    return String(
        message.message ||
        message.text ||
        ""
    );
}

function getMessageDate(message) {
    if (!message || !message.date) return null;

    const date = Number(message.date);

    if (!Number.isFinite(date)) return null;

    return date;
}


// ==========================================================================
// 10. QUEUE ITEM HELPERS
// ==========================================================================

function getQueueText(item) {
    return [
        item.source_text,
        item.search_query,
        item.post_title,
        item.title,
        item.caption,
        item.first_link,
        item.product_url,
        item.old_url
    ]
        .filter(Boolean)
        .join(" ");
}

function getQueueUrls(item) {
    const primary = getPrimaryProductUrl(item);
    const source = [item.source_text, item.caption, item.search_query, item.product_url, item.related_links]
        .filter(Boolean)
        .join(" ");

    let urls = extractUrls(source);
    if (Array.isArray(item.related_links)) {
        urls = urls.concat(item.related_links.filter(value => typeof value === "string"));
    }

    const oldUrl = normalizeUrl(item.old_url || "");
    const normalized = urls
        .filter(url => !isExpiredTelegramFileUrl(url) && normalizeUrl(url) !== oldUrl)
        .map(normalizeUrl)
        .filter(Boolean);

    return uniqueArray([...(primary ? [primary.normalized] : []), ...normalized]);
}

function getQueueNumbers(item) {
    const source = [
        item.source_text,
        item.search_query,
        item.post_title,
        item.title,
        item.numbers
    ]
        .filter(Boolean)
        .join(" ");

    return extractNumbers(source);
}

function getTargetTimestamp(item) {
    const possibleDates = [
        item.message_date,
        item.post_date,
        item.date,
        item.created_at
    ];

    for (const value of possibleDates) {
        if (!value) continue;

        const timestamp = Math.floor(
            new Date(value).getTime() / 1000
        );

        if (Number.isFinite(timestamp) && timestamp > 0) {
            return timestamp;
        }
    }

    return null;
}


// ==========================================================================
// 11. TELEGRAM CHANNEL RESOLUTION
// ==========================================================================

async function resolveChannel(item) {
    const channelReference =
        item.channel_username ||
        item.channel_id ||
        CHANNEL;

    if (!channelReference) {
        throw new Error(
            "Channel username/ID is missing in queue item and CHANNEL setting."
        );
    }

    log(`Resolving Telegram channel: ${channelReference}`);

    return await telegramClient.getEntity(channelReference);
}


// ==========================================================================
// 12. PHOTO MESSAGE VALIDATION
// ==========================================================================

function isTelegramPhotoMessage(message) {
    if (!message) return false;

    // Do not recover video, documents, animations or other media.
    if (message.photo) {
        return true;
    }

    const media = message.media;

    if (!media) return false;

    const className =
        media.className ||
        media.constructor?.name ||
        "";

    return className === "MessageMediaPhoto";
}


// ==========================================================================
// 13. MATCH SCORING
// ==========================================================================

function calculateMatchScore(message, item) {
    const messageText = getMessageText(message);
    const queueText = getQueueText(item);
    const messageNormalized = normalizeText(messageText);
    const queueNormalized = normalizeText(queueText);
    const queueWords = uniqueArray(extractWords(queueNormalized));
    const messageWords = new Set(extractWords(messageNormalized));
    const primary = getPrimaryProductUrl(item);
    const messageUrls = getMessageUrls(message);

    let score = 0;
    let matchedWords = 0;

    for (const word of queueWords) {
        if (messageWords.has(word)) matchedWords++;
    }

    if (queueWords.length > 0) {
        score += Math.round((matchedWords / queueWords.length) * 45);
    }

    if (
        queueNormalized.length > 10 &&
        messageNormalized.includes(queueNormalized.substring(0, Math.min(35, queueNormalized.length)))
    ) {
        score += 15;
    }

    // Exact normalized match for the FIRST product URL has dominant priority.
    const primaryUrlMatched = Boolean(primary && messageUrls.includes(primary.normalized));
    if (primaryUrlMatched) {
        score += 1000;
    } else {
        const otherUrls = getQueueUrls(item).filter(url => !primary || url !== primary.normalized);
        if (otherUrls.some(url => messageUrls.includes(url))) score += 30;
    }

    const queueNumbers = getQueueNumbers(item);
    const messageNumbers = extractNumbers(messageText);
    let matchedNumbers = 0;
    for (const number of queueNumbers) {
        if (messageNumbers.includes(number)) matchedNumbers++;
    }
    if (queueNumbers.length > 0) {
        score += Math.min(15, Math.round((matchedNumbers / queueNumbers.length) * 15));
    }

    const targetTimestamp = getTargetTimestamp(item);
    const messageTimestamp = getMessageDate(message);
    if (targetTimestamp && messageTimestamp) {
        const differenceHours = Math.abs(targetTimestamp - messageTimestamp) / 3600;
        if (differenceHours <= 1) score += 25;
        else if (differenceHours <= 6) score += 20;
        else if (differenceHours <= 24) score += 15;
        else if (differenceHours <= 72) score += 8;
        else if (differenceHours <= 168) score += 3;
    }

    return {
        score,
        matchedWords,
        totalWords: queueWords.length,
        primaryUrlMatched,
        messageUrls,
        messageText
    };
}


// ==========================================================================
// 14. SEARCH TELEGRAM MESSAGES
// ==========================================================================

async function getTelegramMessages(entity, item) {
    const messages = new Map();

    async function collect(iterable, label) {
        let count = 0;
        for await (const message of iterable) {
            if (message?.id) {
                messages.set(message.id, message);
                count++;
            }
        }
        log(`${label} returned ${count} messages.`);
    }

    const primary = getPrimaryProductUrl(item);
    if (primary) {
        log("Primary product URL extracted from source caption:", primary.raw);
        const searchTerms = [];
        searchTerms.push(primary.raw);
        try {
            const parsed = new URL(primary.raw);
            const pathPart = parsed.pathname.split("/").filter(Boolean).pop();
            if (pathPart && pathPart.length >= 5) searchTerms.push(pathPart);
            if (parsed.hostname) searchTerms.push(parsed.hostname.replace(/^www\./i, ""));
        } catch {}

        for (const term of uniqueArray(searchTerms).slice(0, 3)) {
            try {
                await collect(
                    telegramClient.iterMessages(entity, {
                        search: term,
                        limit: MESSAGE_SEARCH_LIMIT
                    }),
                    `Primary-link search (${term.substring(0, 70)})`
                );
            } catch (error) {
                log("Primary-link Telegram search failed:", error.message);
            }
        }
    } else {
        log("No primary product URL found in queue caption; using caption/title fallback search.");
    }

    // Recent channel messages are a fallback and are still locally filtered below.
    try {
        await collect(
            telegramClient.iterMessages(entity, { limit: MESSAGE_SEARCH_LIMIT }),
            "Latest-message search"
        );
    } catch (error) {
        log("Latest message search failed:", error.message);
    }

    // Date-based search is an additional fallback, not the primary identifier.
    const targetTimestamp = getTargetTimestamp(item);
    if (targetTimestamp) {
        try {
            await collect(
                telegramClient.iterMessages(entity, {
                    limit: MESSAGE_SEARCH_LIMIT,
                    offsetDate: targetTimestamp + 86400
                }),
                "Date-based search"
            );
        } catch (error) {
            log("Date-based message search failed:", error.message);
        }
    }

    return [...messages.values()];
}


// ==========================================================================
// 15. FIND BEST MATCH
// ==========================================================================

async function findBestPhotoMessage(item) {
    const entity = await resolveChannel(item);
    const messages = await getTelegramMessages(entity, item);

    if (!messages.length) {
        log("No Telegram messages found for this queue item.");
        return null;
    }

    // Only Telegram messages with BOTH a photo and a non-empty caption qualify.
    const photoCaptionMessages = messages.filter(message =>
        isTelegramPhotoMessage(message) && getMessageText(message).trim().length > 0
    );

    log(`Photo messages with captions found: ${photoCaptionMessages.length}`);
    if (!photoCaptionMessages.length) {
        log("No photo messages with captions found. Item remains pending.");
        return null;
    }

    const primary = getPrimaryProductUrl(item);
    if (primary) {
        log("Checking exact primary product URL in photo captions:", primary.raw);
    }

    const scored = photoCaptionMessages.map(message => ({
        message,
        ...calculateMatchScore(message, item)
    }));

    // Exact match of the first product URL outranks all keyword/date matches.
    const exactPrimaryMatches = scored.filter(result => result.primaryUrlMatched);
    const pool = exactPrimaryMatches.length ? exactPrimaryMatches : scored;
    if (exactPrimaryMatches.length) {
        log(`Exact first-link matches found in photo captions: ${exactPrimaryMatches.length}`);
    } else if (primary) {
        log("No exact first-link match found; using caption/title/date fallback scoring.");
    }

    pool.sort((a, b) => b.score - a.score);
    const best = pool[0];
    const second = pool[1];

    log("Best Telegram photo-caption match:", {
        messageId: best.message.id,
        score: best.score,
        primaryUrlMatched: best.primaryUrlMatched,
        matchedWords: best.matchedWords,
        totalWords: best.totalWords
    });

    if (second) {
        log("Second best photo-caption match:", {
            messageId: second.message.id,
            score: second.score,
            primaryUrlMatched: second.primaryUrlMatched
        });
    }

    // Exact first-link match is accepted as strong evidence unless another
    // exact-link candidate is too close; fallback matches retain the threshold.
    if (!best.primaryUrlMatched && best.score < MIN_MATCH_SCORE) {
        log(`Fallback match rejected. Score ${best.score} is below minimum ${MIN_MATCH_SCORE}.`);
        return null;
    }

    if (second && best.score - second.score < MIN_MATCH_GAP) {
        log("Match rejected because the top two eligible results are too close.");
        return null;
    }

    return best.message;
}


// ==========================================================================
// 16. IMAGE BUFFER VALIDATION
// ==========================================================================

function isValidImageBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
        return false;
    }

    // JPEG
    if (
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
    ) {
        return true;
    }

    // PNG
    if (
        buffer.subarray(0, 8).equals(
            Buffer.from([
                0x89, 0x50, 0x4e, 0x47,
                0x0d, 0x0a, 0x1a, 0x0a
            ])
        )
    ) {
        return true;
    }

    // WEBP
    if (
        buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP"
    ) {
        return true;
    }

    // GIF
    const gifHeader = buffer.toString("ascii", 0, 6);

    if (
        gifHeader === "GIF87a" ||
        gifHeader === "GIF89a"
    ) {
        return true;
    }

    return false;
}


// ==========================================================================
// 17. DOWNLOAD TELEGRAM PHOTO
// ==========================================================================

async function downloadTelegramPhoto(message) {
    log(`Downloading Telegram photo. Message ID: ${message.id}`);

    const mediaBuffer = await withTimeout(
        telegramClient.downloadMedia(message, {
            workers: 2
        }),
        MEDIA_DOWNLOAD_TIMEOUT_MS,
        "Telegram photo download timed out"
    );

    if (!mediaBuffer) {
        throw new Error("Telegram returned an empty media buffer.");
    }

    const buffer = Buffer.isBuffer(mediaBuffer)
        ? mediaBuffer
        : Buffer.from(mediaBuffer);

    if (buffer.length === 0) {
        throw new Error("Downloaded photo is empty.");
    }

    if (buffer.length > MAX_MEDIA_BYTES) {
        throw new Error(
            `Photo too large: ${buffer.length} bytes. Limit: ${MAX_MEDIA_BYTES}`
        );
    }

    if (!isValidImageBuffer(buffer)) {
        throw new Error(
            "Downloaded file is not a supported image format."
        );
    }

    log(
        `Photo downloaded successfully. Size: ${buffer.length} bytes`
    );

    return buffer;
}


// ==========================================================================
// 18. IMGBB UPLOAD
// ==========================================================================

function getNextImgBBKey() {
    if (!VALID_IMGBB_API_KEYS.length) {
        throw new Error("No valid ImgBB API keys are configured.");
    }

    const key =
        VALID_IMGBB_API_KEYS[
            imgBBKeyIndex % VALID_IMGBB_API_KEYS.length
        ];

    imgBBKeyIndex++;

    return key;
}

async function uploadToImgBB(buffer) {
    if (!Buffer.isBuffer(buffer)) {
        throw new Error("ImgBB upload requires a Buffer.");
    }

    const totalKeys = VALID_IMGBB_API_KEYS.length;

    let lastError = null;

    for (let attempt = 0; attempt < totalKeys; attempt++) {
        const apiKey = getNextImgBBKey();

        try {
            log(
                `Uploading photo to ImgBB. Key attempt ${attempt + 1}/${totalKeys}`
            );

            const formData = new FormData();

            formData.append(
                "image",
                new Blob([buffer], {
                    type: "application/octet-stream"
                }),
                "telegram-photo.jpg"
            );

            const endpoint =
                "https://api.imgbb.com/1/upload?key=" +
                encodeURIComponent(apiKey);

            // DEBUG: Show exactly what is being sent to ImgBB.
            // API key is deliberately redacted from logs.
            const safeEndpoint = endpoint.replace(
                /([?&]key=)[^&]+/i,
                "$1[REDACTED]"
            );

            log("[IMGBB DEBUG] Upload request details:", {
                method: "POST",
                endpoint: safeEndpoint,
                payload_type: "multipart/form-data (boundary generated by Node)",
                form_fields: ["image"],
                file_name: "telegram-photo.jpg",
                mime_type: "application/octet-stream",
                image_bytes: buffer.length,
                image_sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
                api_key_included: Boolean(apiKey),
                api_key: "[REDACTED]"
            });

            const response = await fetchWithTimeout(
                endpoint,
                {
                    method: "POST",
                    body: formData
                },
                IMGBB_UPLOAD_TIMEOUT_MS
            );

            const responseText = await response.text();

            log("[IMGBB DEBUG] Upload response:", {
                http_status: response.status,
                ok: response.ok,
                content_type: response.headers.get("content-type"),
                response_url: response.url,
                response_preview: responseText.substring(0, 500)
            });

            let data;

            try {
                data = JSON.parse(responseText);
            } catch {
                throw new Error(
                    "ImgBB returned invalid JSON: " +
                    responseText.substring(0, 200)
                );
            }

            if (
                response.ok &&
                data.success &&
                data.data &&
                data.data.url
            ) {
                log("[IMGBB DEBUG] ImgBB upload successful. NEW IMAGE URL:", data.data.url);
                log("[IMGBB DEBUG] ImgBB returned URL details:", {
                    url: data.data.url,
                    display_url: data.data.display_url || null,
                    delete_url_received: Boolean(data.data.delete_url)
                });

                return data.data.url;
            }

            const apiError =
                data.error?.message ||
                data.status_txt ||
                `HTTP ${response.status}`;

            throw new Error(`ImgBB upload failed: ${apiError}`);
        } catch (error) {
            lastError = error;

            log(
                `ImgBB key attempt ${attempt + 1} failed:`,
                error.message
            );
        }
    }

    throw new Error(
        "All ImgBB API keys failed. Last error: " +
        (lastError?.message || "Unknown error")
    );
}


// ==========================================================================
// 19. PHP QUEUE API
// ==========================================================================

async function fetchExpiredQueue() {
    const formData = new URLSearchParams();

    formData.set("action", "get_expired");
    formData.set("secret", PHP_SECRET);
    formData.set(
        "limit",
        String(EXPIRED_BATCH_LIMIT)
    );

    const response = await fetchWithTimeout(
        PHP_ENDPOINT,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded"
            },
            body: formData.toString()
        },
        REQUEST_TIMEOUT_MS
    );

    const responseText = await response.text();

    let data;

    try {
        data = JSON.parse(responseText);
    } catch {
        throw new Error(
            "PHP queue API returned invalid JSON: " +
            responseText.substring(0, 300)
        );
    }

    if (!response.ok) {
        throw new Error(
            `PHP queue API HTTP error: ${response.status}`
        );
    }

    if (!data || data.ok === false || data.success === false) {
        throw new Error(
            data?.error ||
            data?.message ||
            "PHP queue API returned an error."
        );
    }

    const items = Array.isArray(data.items)
        ? data.items
        : [];

    log(
        `Queue received. Pending count: ${data.pending_count ?? "unknown"}. Items: ${items.length}`
    );

    return items;
}


// ==========================================================================
// 20. PERMANENT FAILURE CALLBACK (PHP stores separate JSON skip lists)
// ==========================================================================

async function markItemFailed(item, reason, category, telegramMessageId = null) {
    const formData = new URLSearchParams();
    formData.set("action", "mark_failed");
    formData.set("secret", PHP_SECRET);
    formData.set("target", String(item.target || "post"));
    formData.set("target_id", String(item.target_id || item.post_id || ""));
    formData.set("post_id", String(item.post_id || item.target_id || ""));
    formData.set("post_title", String(item.post_title || item.title || ""));
    formData.set("old_url", String(item.old_url || ""));
    formData.set("reason", String(reason || "Unspecified recovery failure"));
    formData.set("category", category === "media_not_found" ? "media_not_found" : "media_recovery_failed");
    if (telegramMessageId !== null) formData.set("telegram_message_id", String(telegramMessageId));

    const response = await fetchWithTimeout(PHP_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formData.toString()
    }, REQUEST_TIMEOUT_MS);

    const responseText = await response.text();
    let data;
    try { data = JSON.parse(responseText); }
    catch { throw new Error("PHP mark_failed returned invalid JSON: " + responseText.substring(0, 250)); }

    if (!response.ok || data.ok !== true) {
        throw new Error(data.error || `PHP mark_failed HTTP ${response.status}`);
    }

    log("Item permanently skipped and saved to PHP failure list.", {
        category: data.category,
        target_id: item.target_id || item.post_id,
        post_title: item.post_title || item.title || ""
    });
    return data;
}


// ==========================================================================
// 21. UPDATE WORDPRESS URL THROUGH PHP
// ==========================================================================

async function sendUpdateCallback(item, newUrl) {
    const formData = new URLSearchParams();

    formData.set("action", "update_url");
    formData.set("secret", PHP_SECRET);

    formData.set(
        "target",
        String(item.target || "post")
    );

    formData.set(
        "target_id",
        String(item.target_id || item.post_id || "")
    );

    formData.set(
        "old_url",
        String(item.old_url || "")
    );

    formData.set(
        "new_url",
        String(newUrl)
    );

    // Do not send skip_reason for normal recovery failures.
    // PHP may remove the queue item when skip_reason is supplied.

    // DEBUG: Show callback destination and fields sent to PHP.
    // PHP_SECRET is deliberately never printed.
    log("[PHP CALLBACK DEBUG] Sending recovered URL to PHP:", {
        endpoint: PHP_ENDPOINT,
        method: "POST",
        action: "update_url",
        target: String(item.target || "post"),
        target_id: String(item.target_id || item.post_id || ""),
        old_url_present: Boolean(item.old_url),
        new_url: String(newUrl),
        secret: "[REDACTED]",
        skip_reason: "NOT SENT"
    });

    const response = await fetchWithTimeout(
        PHP_ENDPOINT,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded"
            },
            body: formData.toString()
        },
        REQUEST_TIMEOUT_MS
    );

    const responseText = await response.text();

    let data;

    try {
        data = JSON.parse(responseText);
    } catch {
        throw new Error(
            "PHP update API returned invalid JSON: " +
            responseText.substring(0, 300)
        );
    }

    log("[PHP CALLBACK DEBUG] PHP response:", {
        http_status: response.status,
        ok: response.ok,
        content_type: response.headers.get("content-type"),
        response_preview: responseText.substring(0, 500)
    });

    if (!response.ok) {
        throw new Error(
            `PHP update HTTP error: ${response.status}`
        );
    }

    // PHP versions may return updated or already_updated.
    // Do not treat ok:true alone as proof that a URL was replaced.
    const updateConfirmed =
        data.success === true ||
        data.updated === true ||
        data.already_updated === true;

    if (!updateConfirmed) {
        throw new Error(
            data.error ||
            data.message ||
            "PHP did not confirm that the URL was updated."
        );
    }

    log("WordPress URL update confirmed.", {
        target: item.target,
        target_id: item.target_id || item.post_id
    });

    return data;
}


// ==========================================================================
// 22. PROCESS ONE QUEUE ITEM - PERMANENT SKIP ON FAILURE
// ==========================================================================

async function processQueueItem(item) {
    if (!item || !item.old_url) {
        log("Skipping invalid queue item (missing old_url).");
        return;
    }

    const itemKey = [item.target || "", item.target_id || item.post_id || "", item.old_url || ""].join("|");
    const pendingFailure = permanentFailurePending.get(itemKey);
    if (pendingFailure) {
        try {
            await markItemFailed(item, pendingFailure.reason, pendingFailure.category, pendingFailure.telegramMessageId);
            permanentFailurePending.delete(itemKey);
        } catch (error) {
            log("Permanent skip is waiting for PHP persistence; recovery will not be retried:", error.message);
        }
        return;
    }

    log("-----------------------------------------------");
    log("Processing expired photo queue item:", {
        target: item.target,
        target_id: item.target_id || item.post_id,
        post_title: item.post_title || item.title || "",
        old_url_present: Boolean(item.old_url)
    });

    try {
        const mediaType = String(item.media_type || item.type || "photo").toLowerCase();
        if (mediaType && !["photo", "image", "telegram_photo"].includes(mediaType)) {
            await markItemFailed(item, `Unsupported media type: ${mediaType}`, "media_recovery_failed");
            return;
        }

        const message = await findBestPhotoMessage(item);
        if (!message) {
            const reason = "No confident Telegram photo+caption match found after all configured searches.";
            permanentFailurePending.set(itemKey, { reason, category: "media_not_found", telegramMessageId: null });
            try {
                await markItemFailed(item, reason, "media_not_found");
                permanentFailurePending.delete(itemKey);
            } catch (error) {
                log("Could not save media_not_found list yet; recovery will not be retried:", error.message);
            }
            return;
        }

        const imageBuffer = await downloadTelegramPhoto(message);
        log("Image ready for ImgBB upload:", {
            telegram_message_id: message.id,
            image_bytes: imageBuffer.length
        });

        const newUrl = await uploadToImgBB(imageBuffer);
        if (!newUrl) throw new Error("ImgBB did not return a new image URL.");

        const updateResult = await sendUpdateCallback(item, newUrl);
        log("RECOVERY SUCCESSFUL", {
            message_id: message.id,
            target_id: item.target_id || item.post_id,
            update_confirmed: Boolean(updateResult.success || updateResult.updated || updateResult.already_updated)
        });
    } catch (error) {
        // User requested no retries: remember the failure before contacting PHP.
        const reason = error?.message || String(error);
        permanentFailurePending.set(itemKey, { reason, category: "media_recovery_failed", telegramMessageId: null });
        try {
            await markItemFailed(item, reason, "media_recovery_failed");
            permanentFailurePending.delete(itemKey);
        } catch (markError) {
            // The next cycle retries only the mark_failed callback, never media recovery.
            log("Could not persist permanent failure to PHP; recovery will not be retried:", markError.message);
        }
        log("Media recovery failed; permanent skip requested:", error?.stack || error?.message || String(error));
    }
}


// ==========================================================================
// 23. MAIN WORKER LOOP
// ==========================================================================

async function runWorkerCycle() {
    if (workerRunning || shuttingDown) {
        return;
    }

    workerRunning = true;

    try {
        if (
            !telegramClient ||
            !telegramClient.connected
        ) {
            log("Telegram client disconnected. Reconnecting...");

            await connectTelegram();
        }

        const items = await fetchExpiredQueue();

        if (!items.length) {
            log("No pending expired photos found.");
            return;
        }

        for (const item of items) {
            if (shuttingDown) break;

            await processQueueItem(item);

            await sleep(LOOP_DELAY_MS);
        }
    } catch (error) {
        log(
            "Worker cycle error:",
            error.stack || error.message
        );
    } finally {
        workerRunning = false;
    }
}


// ==========================================================================
// 24. START WORKER
// ==========================================================================

async function startWorker() {
    validateConfiguration();

    await connectTelegram();

    log("LDT Photo Recovery Worker started.");

    // Start first cycle immediately.
    runWorkerCycle();

    // Continue checking PHP queue.
    setInterval(() => {
        runWorkerCycle();
    }, LOOP_DELAY_MS * 4);
}


// ==========================================================================
// 25. HEALTH CHECK SERVER
// ==========================================================================

const server = http.createServer((req, res) => {
    if (req.url === "/health" || req.url === "/") {
        const body = {
            ok: true,
            service: "LDT Telegram Photo Recovery Worker",
            telegram_connected: Boolean(
                telegramClient && telegramClient.connected
            ),
            worker_running: workerRunning,
            timestamp: new Date().toISOString()
        };

        res.writeHead(200, {
            "Content-Type": "application/json"
        });

        res.end(JSON.stringify(body));
        return;
    }

    res.writeHead(404, {
        "Content-Type": "application/json"
    });

    res.end(
        JSON.stringify({
            ok: false,
            error: "Not found"
        })
    );
});


// ==========================================================================
// 26. GRACEFUL SHUTDOWN
// ==========================================================================

async function shutdown(signal) {
    if (shuttingDown) return;

    shuttingDown = true;

    log(`${signal} received. Shutting down worker...`);

    try {
        server.close();

        if (telegramClient) {
            await telegramClient.disconnect();
        }
    } catch (error) {
        log("Shutdown error:", error.message);
    }

    process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));


// ==========================================================================
// 27. START HTTP SERVER AND WORKER
// ==========================================================================

server.listen(PORT, "0.0.0.0", async () => {
    log(`Health server listening on port ${PORT}`);

    try {
        await startWorker();
    } catch (error) {
        log(
            "Worker startup failed:",
            error.stack || error.message
        );

        process.exit(1);
    }
});
