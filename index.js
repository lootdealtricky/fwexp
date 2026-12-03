require('dotenv').config();
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const express = require('express');

const app = express();
const PORT = process.env.PORT || 3000;

const apiId = Number(process.env.API_ID);
const apiHash = process.env.API_HASH;
const stringSession = new StringSession(process.env.STRING_SESSION || '');
const channel = process.env.CHANNEL;

// जैसे 'https://lootdealtricky.in/tg2wp/mig.php'
const phpEndpoint = process.env.PHP_ENDPOINT;
const apiSecret = process.env.PHP_SECRET || 'hvhjhgyuyt78687697t8784';

// ImgBB keys seedha index.js file se hi uthengi (env variable ki zaroorat nahi)
const imgbbApiKeys = [
  '904870685da8a7a613347ca9dd71bb12',
  '1ac014abb1ae3974f6a5f2aefd471cfe',
  '72d1a839d9aa44c5b753f75fcdf07373',
  '1db21c53686390a92ddcef8c6e51fd7a',
  '96fe90ea37c61f68e1c50864e0e0e7d5',
  'ddaa9d6e90942755881721bd236e0487',
];

const downloadDir = path.join(__dirname, 'downloads');
const expiredBatchLimit = Number(process.env.EXPIRED_BATCH_LIMIT || 15);
const loopIntervalMs = Number(process.env.LOOP_INTERVAL_MS || 8000);

if (!fs.existsSync(downloadDir)) {
  fs.mkdirSync(downloadDir, { recursive: true });
}

function hasImgbbLink(text) {
  if (!text) return false;
  return /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?(?:imgbb\.com|i\.ibb\.co|ibb\.co)/i.test(text);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let keyCursor = 0;

function extractMsgIdFromUrlOrItem(item) {
  if (item.message_id) return Number(item.message_id);
  const url = String(item.old_url || '');
  const m = url.match(/file_(\d+)/i);
  return m ? Number(m[1]) : null;
}

async function fetchExpiredItemsFromPhp() {
  if (!phpEndpoint) {
    console.warn('PHP_ENDPOINT सेट नहीं है।');
    return [];
  }
  const url = `${phpEndpoint}?action=get_expired&secret=${encodeURIComponent(apiSecret)}&limit=${expiredBatchLimit}`;
  const res = await axios.get(url, { timeout: 20000 });
  if (res.data && res.data.ok && Array.isArray(res.data.items)) {
    return res.data.items;
  }
  return [];
}

async function uploadBufferToImgBB(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  if (!Array.isArray(imgbbApiKeys) || imgbbApiKeys.length === 0) {
    console.warn('index.js में कोई ImgBB key मौजूद नहीं है।');
    return null;
  }

  const binary = fs.readFileSync(filePath);
  if (!binary || binary.length === 0) return null;

  const base64Image = binary.toString('base64');

  for (let attempt = 0; attempt < imgbbApiKeys.length; attempt++) {
    const idx = (keyCursor + attempt) % imgbbApiKeys.length;
    const key = imgbbApiKeys[idx];

    try {
      const form = new URLSearchParams();
      form.append('key', key);
      form.append('image', base64Image);

      const res = await axios.post('https://api.imgbb.com/1/upload', form.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 25000,
      });

      if (res.data && res.data.success && res.data.data && res.data.data.url) {
        keyCursor = (idx + 1) % imgbbApiKeys.length;
        return String(res.data.data.url);
      }
    } catch (err) {
      console.warn(`ImgBB key #${idx} फेल: ${err.message}`);
    }
  }
  return null;
}

async function sendUpdatedUrlToPhp(item, newImgbbUrl) {
  const form = new FormData();
  form.append('secret', apiSecret);
  form.append('action', 'update_url');
  form.append('target', String(item.target));
  form.append('target_id', String(item.target_id));
  form.append('old_url', String(item.old_url));
  form.append('new_url', String(newImgbbUrl));

  const res = await axios.post(phpEndpoint, form, {
    headers: form.getHeaders(),
    timeout: 20000,
  });
  return res.data;
}

async function downloadMediaForExpiredItem(client, item) {
  const candidateMsgId = extractMsgIdFromUrlOrItem(item);
  const fileName = `exp_${item.target}_${item.target_id}_${Date.now()}`;
  const targetFile = path.join(downloadDir, fileName);

  if (candidateMsgId && channel) {
    try {
      const messages = await client.getMessages(channel, { ids: [candidateMsgId] });
      const msg = Array.isArray(messages) ? messages[0] : null;
      if (msg && msg.media) {
        const caption = msg.message || '';
        if (hasImgbbLink(caption)) {
          return { skippedImgbb: true, savedPath: null };
        }
        const savedPath = await client.downloadMedia(msg, { outputFile: targetFile });
        const actualPath = savedPath || (fs.existsSync(targetFile) ? targetFile : null);
        if (actualPath) {
          return { skippedImgbb: false, savedPath: actualPath };
        }
      }
    } catch (err) {
      console.warn(`Msg ID ${candidateMsgId} से मीडिया डाउनलोड नहीं हो सका: ${err.message}`);
    }
  }

  return { skippedImgbb: false, savedPath: null };
}

async function processExpiredQueue(client) {
  const items = await fetchExpiredItemsFromPhp();
  if (!items.length) {
    console.log('कोई pending एक्सपायर telegram.org आइटम क्यू में नहीं मिला।');
    return;
  }

  console.log(`PHP से ${items.length} एक्सपायर आइटम मिले — सिर्फ़ इन्हीं का मीडिया डाउनलोड किया जाएगा...`);

  for (const item of items) {
    let savedPath = null;
    try {
      console.log(`चेक कर रहा है: [${item.target} #${item.target_id}] URL=${item.old_url}`);
      const dl = await downloadMediaForExpiredItem(client, item);

      if (dl.skippedImgbb) {
        console.log(`स्किप (पहले से ImgBB मौजूद): [${item.target} #${item.target_id}]`);
        continue;
      }

      if (!dl.savedPath) {
        console.log(`मीडिया उपलब्ध नहीं मिला (स्किप): [${item.target} #${item.target_id}]`);
        continue;
      }

      savedPath = dl.savedPath;
      const newImgbbUrl = await uploadBufferToImgBB(savedPath);
      if (!newImgbbUrl) {
        console.warn(`ImgBB अपलोड विफल: [${item.target} #${item.target_id}]`);
        continue;
      }

      const phpRes = await sendUpdatedUrlToPhp(item, newImgbbUrl);
      console.log(`अपडेट रिस्पॉन्स [${item.target} #${item.target_id}] -> ${newImgbbUrl}:`, phpRes);
    } catch (err) {
      console.error(`आइटम प्रोसेस एरर [${item.target} #${item.target_id}]:`, err.message);
    } finally {
      if (savedPath && fs.existsSync(savedPath)) {
        try {
          fs.unlinkSync(savedPath);
        } catch (_) {}
      }
    }
  }
}

async function startWorkerLoop() {
  const client = new TelegramClient(stringSession, apiId, apiHash, {
    connectionRetries: 5,
    retryDelay: 2000,
    autoReconnect: true,
  });

  await client.connect();
  console.log('Telegram क्लाइंट कनेक्ट हो गया (Expired-only queue mode, local ImgBB keys)...');

  while (true) {
    try {
      if (!client.connected) {
        await client.connect();
      }
      await processExpiredQueue(client);
    } catch (err) {
      console.error('Worker loop एरर:', err.message);
      try {
        if (!client.connected) {
          await client.connect();
        }
      } catch (reconnErr) {
        console.error('Reconnect एरर:', reconnErr.message);
      }
    }

    console.log(`अगले चेक के लिए ${Math.round(loopIntervalMs / 1000)} सेकंड इंतज़ार...`);
    await sleep(loopIntervalMs);
  }
}

app.get('/', (req, res) => {
  res.status(200).send('OK - Expired telegram.org queue worker active');
});

app.listen(PORT, () => {
  console.log(`Express server running on port ${PORT}`);
  startWorkerLoop().catch((err) => {
    console.error('Fatal worker loop error:', err);
  });
});
