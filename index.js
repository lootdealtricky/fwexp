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
const phpEndpoint = process.env.PHP_ENDPOINT; // जैसे 'https://lootdealtricky.in/tg2wp/mig.php'
const apiSecret = process.env.PHP_SECRET || 'your_secret_key';
const downloadDir = path.join(__dirname, 'downloads');

// Continuous loop settings
const batchLimit = Number(process.env.BATCH_LIMIT || 100);
const loopIntervalMs = Number(process.env.LOOP_INTERVAL_MS || 60000); // डिफ़ॉल्ट 60 सेकंड

if (!fs.existsSync(downloadDir)) {
  fs.mkdirSync(downloadDir, { recursive: true });
}

function hasImgbbLink(text) {
  if (!text) return false;
  return /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?(?:imgbb\.com|i\.ibb\.co|ibb\.co)/i.test(text);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// पहले से प्रोसेस किए गए message_id को इस रन के लिए याद रखने के लिए (बड़े सेट के लिए सीमा के साथ)
const processedMessageIds = new Set();
const MAX_TRACKED_IDS = 5000;

function trackMessageId(id) {
  processedMessageIds.add(id);
  if (processedMessageIds.size > MAX_TRACKED_IDS) {
    const firstId = processedMessageIds.values().next().value;
    processedMessageIds.delete(firstId);
  }
}

async function sendToPhp(savedPath, message) {
  if (!phpEndpoint) {
    console.warn('PHP_ENDPOINT सेट नहीं है, डेटा PHP को नहीं भेजा गया।');
    return null;
  }

  const form = new FormData();
  form.append('secret', apiSecret);
  form.append('message_id', String(message.id));
  form.append('caption', message.message || '');

  if (savedPath && fs.existsSync(savedPath)) {
    form.append('file', fs.createReadStream(savedPath));
  }

  const res = await axios.post(phpEndpoint, form, {
    headers: form.getHeaders(),
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    timeout: 60000,
  });

  return res.data;
}

async function processBatch(client) {
  let count = 0;
  let skippedImgbb = 0;

  for await (const message of client.iterMessages(channel, { limit: batchLimit })) {
    if (!message.media) continue;

    const caption = message.message || '';

    // 1. कैप्शन में पहले से ImgBB लिंक हो तो स्किप करें
    if (hasImgbbLink(caption)) {
      skippedImgbb++;
      continue;
    }

    // 2. इसी सेशन में पहले प्रोसेस हो चुका message_id हो तो स्किप करें
    if (processedMessageIds.has(message.id)) {
      continue;
    }

    count++;
    const fileName = `${message.id}_${Date.now()}`;
    const targetFile = path.join(downloadDir, fileName);
    let savedPath = null;

    try {
      savedPath = await client.downloadMedia(message, {
        outputFile: targetFile,
      });

      const actualPath = savedPath || (fs.existsSync(targetFile) ? targetFile : null);
      console.log(`Message ID: ${message.id} | Saved: ${actualPath}`);

      const phpResponse = await sendToPhp(actualPath, message);
      console.log(`PHP Response (Msg ${message.id}):`, phpResponse);

      trackMessageId(message.id);
    } catch (err) {
      console.error(`PHP/मीडिया प्रोसेस करने में एरर (Msg ${message.id}):`, err.message);
    } finally {
      // लोकल फ़ाइल ज़रूर साफ़ करें ताकि डिस्क न भरे
      if (savedPath && fs.existsSync(savedPath)) {
        try {
          fs.unlinkSync(savedPath);
        } catch (_) {}
      }
      if (fs.existsSync(targetFile)) {
        try {
          fs.unlinkSync(targetFile);
        } catch (_) {}
      }
    }
  }

  console.log(`बैच पूरा हुआ! प्रोसेस: ${count} | ImgBB स्किप: ${skippedImgbb}`);
}

async function startBotLoop() {
  const client = new TelegramClient(stringSession, apiId, apiHash, {
    connectionRetries: 5,
    retryDelay: 2000,
    autoReconnect: true,
  });

  await client.connect();
  console.log('Telegram से कनेक्ट हो गया...');

  while (true) {
    try {
      if (!client.connected) {
        await client.connect();
      }
      await processBatch(client);
    } catch (err) {
      console.error('Loop एरर:', err.message);
      try {
        if (!client.connected) {
          await client.connect();
        }
      } catch (reconnErr) {
        console.error('Reconnect एरर:', reconnErr.message);
      }
    }

    console.log(`अगले चक्र के लिए ${Math.round(loopIntervalMs / 1000)} सेकंड इंतज़ार...`);
    await sleep(loopIntervalMs);
  }
}

// Render के port binding और health check के लिए Express route
app.get('/', (req, res) => {
  res.status(200).send('OK - Running');
});

app.listen(PORT, () => {
  console.log(`Express server running on port ${PORT}`);
  startBotLoop().catch((err) => {
    console.error('Fatal bot loop error:', err);
  });
});
