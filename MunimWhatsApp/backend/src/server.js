import { app } from './app.js';
import { env } from './config/env.js';
import { registerWhatsAppEvents } from './bot/whatsapp.events.js';
import { startWhatsApp, stopWhatsApp } from './bot/whatsapp.client.js';
import { log } from './utils/logger.js';

registerWhatsAppEvents();

if (!env.SERVER_B_VOICE_ENDPOINT) {
  log('warn', 'Server B voice endpoint is not configured; voice notes will be stored but not forwarded');
}

const server = app.listen(env.PORT, () => {
  log('info', 'HTTP server listening', { port: env.PORT, environment: env.NODE_ENV });
});

startWhatsApp().catch((error) => {
  log('error', 'WhatsApp client initialization failed', { error: error.message });
});

async function shutdown(signal) {
  log('info', 'Shutting down server', { signal });
  server.close();
  await stopWhatsApp().catch((error) => log('error', 'WhatsApp shutdown failed', { error: error.message }));
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
