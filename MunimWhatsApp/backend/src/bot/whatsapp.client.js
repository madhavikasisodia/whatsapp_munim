import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import whatsappWeb from 'whatsapp-web.js';
import QRCode from 'qrcode';
import { env } from '../config/env.js';
import { log } from '../utils/logger.js';

const { Client, LocalAuth } = whatsappWeb;
const { toString: qrToString } = QRCode;

await mkdir(env.WHATSAPP_SESSION_PATH, { recursive: true });

function findSystemBrowser() {
  const candidates = process.platform === 'win32'
    ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean)
      .map((root) => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  return candidates.find((candidate) => existsSync(candidate));
}

const browserExecutablePath = env.PUPPETEER_EXECUTABLE_PATH || findSystemBrowser();

export const client = new Client({
  authStrategy: new LocalAuth({ dataPath: env.WHATSAPP_SESSION_PATH }),
  puppeteer: {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    ...(browserExecutablePath ? { executablePath: browserExecutablePath } : {})
  },
  takeoverOnConflict: true,
  takeoverTimeoutMs: 0
});

let connectionStatus = 'disconnected';
let reconnectTimer;
let reconnectAttempt = 0;
let initializePromise;
let stopping = false;

function scheduleReconnect() {
  if (stopping || reconnectTimer || initializePromise) return;
  const delay = Math.min(1000 * (2 ** reconnectAttempt), 30_000);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    initializeClient().catch(() => {});
  }, delay);
}

async function initializeClient() {
  if (initializePromise) return initializePromise;
  initializePromise = client.initialize()
    .catch((error) => {
      connectionStatus = 'disconnected';
      log('error', 'WhatsApp initialization failed', { error: error.message });
      scheduleReconnect();
      throw error;
    })
    .finally(() => {
      initializePromise = undefined;
    });
  return initializePromise;
}

client.on('qr', async (qr) => {
  connectionStatus = 'qr';
  try {
    const rendered = await qrToString(qr, { type: 'terminal', small: true });
    log('info', 'Scan the WhatsApp QR code to authenticate');
    console.log(rendered);
  } catch (error) {
    log('error', 'Could not render WhatsApp QR code', { error: error.message });
  }
});

client.on('authenticated', () => {
  connectionStatus = 'authenticated';
  log('info', 'WhatsApp authenticated');
});

client.on('ready', () => {
  connectionStatus = 'ready';
  reconnectAttempt = 0;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  log('info', 'WhatsApp client ready');
});

client.on('auth_failure', (message) => {
  connectionStatus = 'auth_failure';
  log('error', 'WhatsApp authentication failed', { message });
  scheduleReconnect();
});

client.on('disconnected', (reason) => {
  connectionStatus = 'disconnected';
  log('warn', 'WhatsApp disconnected', { reason });
  scheduleReconnect();
});

export function getWhatsAppStatus() {
  return { status: connectionStatus, ready: connectionStatus === 'ready' };
}

export async function logoutWhatsApp() {
  stopping = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  try {
    await client.logout();
  } finally {
    connectionStatus = 'disconnected';
    stopping = false;
  }
  return getWhatsAppStatus();
}

export async function startWhatsApp() {
  stopping = false;
  return initializeClient();
}

export async function stopWhatsApp() {
  stopping = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  await client.destroy();
  connectionStatus = 'disconnected';
}
