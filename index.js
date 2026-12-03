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

// Continuous loop & backward (older messages) settings
const batchLimit = Number(process.env.BATCH_LIMIT || 50);
const loopIntervalMs = Number(process.env.LOOP_INTERVAL_MS || 6000); // डिफ़ॉल्ट 6 सेकंड
const enablePhpSend = String(process.env.ENABLE_PHP_SEND || 'true').toLowerCase() !== 'false';
const resetAtOldest = String(process.env.RESET_AT_OLDEST || 'true').toLowerCase() !== 'false';
let currentOffsetId = process.env.OFFSET_ID ? Number(process.env.OFFSET_ID) : 0; // 0 = latest से शुरू करके पीछे जाना

if (!fs.existsSync(downloadDir)) {
  fs.mkdirSync(downloadDir, { recursive: true });
}

function hasImgbbLink(text) {
  if (!text) return false;
  return /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?(?:imgbb\.com|i\.ibb\.co|ibb\.co)/i.test(text);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const processedMessageIds = new Set();
const MAX_TRACKED_IDS = 10000;

function trackMessageId(id) {
  processedMessageIds.add(id);
  if (processedMessageIds.size > MAX_TRACKED_IDS) {
    const firstId = processedMessageIds.values().next().value;
    processedMessageIds.delete(firstId);
  }
}

async function sendToPhp(savedPath, message) {
  if (!enablePhpSend) {
    return { skipped: true, reason: 'ENABLE_PHP_SEND=false' };
  }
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
  let fetchedInBatch = 0;
  let lowestMsgIdInBatch = null;

  const iterOptions = { limit: batchLimit };
  if (currentOffsetId > 0) {
    // iterMessages में offsetId से पुराने (कम ID वाले) मैसेज मिलते हैं
    iterOptions.offsetId = currentOffsetId;
  }

  console.log(
    `पुराने मैसेज स्कैन शुरू... offsetId=${currentOffsetId || 'LATEST'} | limit=${batchLimit}`
  );

  for await (const message of client.iterMessages(channel, iterOptions)) {
    fetchedInBatch++;
    if (lowestMsgIdInBatch === null || message.id < lowestMsgIdInBatch) {
      lowestMsgIdInBatch = message.id;
    }

    if (!message.media) continue;

    const caption = message.message || '';

    // 1. कैप्शन में पहले से ImgBB लिंक हो तो स्किप करें (उसे न छेड़ें)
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

  // अगले बैच के लिए offsetId को सबसे पुराने मैसेज ID पर सेट करें ताकि पीछे की ओर बढ़े
  if (fetchedInBatch > 0 && lowestMsgIdInBatch !== null) {
    currentOffsetId = lowestMsgIdInBatch;
  } else if (resetAtOldest) {
    console.log('सबसे पुराने मैसेज तक पहुँच गए — offsetId रीसेट करके फिर से शुरू किया जा रहा है...');
    currentOffsetId = 0;
  }

  console.log(
    `बैच पूरा हुआ! प्रोसेस: ${count} | ImgBB स्किप: ${skippedImgbb} | अगला offsetId: ${currentOffsetId || 'LATEST'}`
  );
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

app.get('/', (req, res) => {
  res.status(200).send('OK - Backward Old Media Loop Running');
});

app.listen(PORT, () => {
  console.log(`Express server running on port ${PORT}`);
  startBotLoop().catch((err) => {
    console.error('Fatal bot loop error:', err);
  });
});
