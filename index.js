require('dotenv').config();
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const fs = require('fs');
const path = require('path');

const apiId = Number(process.env.API_ID);
const apiHash = process.env.API_HASH;
const stringSession = new StringSession(process.env.STRING_SESSION || '');
const channel = process.env.CHANNEL; // जैसे '@yourchannel' या channel ID
const downloadDir = path.join(__dirname, 'downloads');

if (!fs.existsSync(downloadDir)) {
  fs.mkdirSync(downloadDir, { recursive: true });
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
    }
  }

  console.log(`पूरा हुआ! कुल ${count} मीडिया फाइलें प्रोसेस हुईं।`);
  await client.disconnect();
})();
