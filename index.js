require('dotenv').config();
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const express = require('express');
const app = express();

const apiId = Number(process.env.API_ID);
const apiHash = process.env.API_HASH;
const stringSession = new StringSession(process.env.STRING_SESSION || '');
const channel = process.env.CHANNEL;
const phpEndpoint = process.env.PHP_ENDPOINT; // जैसे 'https://lootdealtricky.in/save-media.php'
const apiSecret = process.env.PHP_SECRET || 'your_secret_key'; // सुरक्षा के लिए
const downloadDir = path.join(__dirname, 'downloads');

if (!fs.existsSync(downloadDir)) {
  fs.mkdirSync(downloadDir, { recursive: true });
}

async function sendToPhp(savedPath, message) {
  if (!phpEndpoint) {
    console.warn('PHP_ENDPOINT सेट नहीं है, डेटा PHP को नहीं भेजा गया।');
    return;
  }

  const form = new FormData();
  form.append('secret', apiSecret);
  form.append('message_id', String(message.id));
  form.append('caption', message.message || '');
  form.append('file', fs.createReadStream(savedPath));

  const res = await axios.post(phpEndpoint, form, {
    headers: form.getHeaders(),
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    timeout: 60000,
  });

  return res.data;
}

(async () => {
  const client = new TelegramClient(stringSession, apiId, apiHash, {
    connectionRetries: 5,
  });

  await client.connect();
  console.log('Telegram से कनेक्ट हो गया...');

  let count = 0;
  for await (const message of client.iterMessages(channel, { limit: 100 })) {
    if (message.media) {
      count++;
      const fileName = `${message.id}_${Date.now()}`;
      const savedPath = await client.downloadMedia(message, {
        outputFile: path.join(downloadDir, fileName),
      });

      console.log(`Message ID: ${message.id} | Saved: ${savedPath}`);

      try {
        const phpResponse = await sendToPhp(savedPath, message);
        console.log(`PHP Response (Msg ${message.id}):`, phpResponse);

        // PHP में सेव होने के बाद लोकल फ़ाइल डिलीट कर दें
        if (savedPath && fs.existsSync(savedPath)) {
          fs.unlinkSync(savedPath);
        }
      } catch (err) {
        console.error(`PHP भेजने में एरर (Msg ${message.id}):`, err.message);
      }
    }
  }

  console.log(`पूरा हुआ! कुल ${count} मीडिया फाइलें प्रोसेस हुईं।`);
  await client.disconnect();
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log('Running'));
})();
