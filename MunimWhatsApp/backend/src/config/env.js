import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  CORS_ORIGINS: z.string().default(''),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  WHATSAPP_OWNER_NUMBER: z.string().regex(/^\+?[0-9]{7,15}$/),
  WHATSAPP_SESSION_PATH: z.string().default('./.wwebjs_auth'),
  PUPPETEER_EXECUTABLE_PATH: z.string().default(''),
  AUDIO_STORAGE_PATH: z.string().default('./storage/audio'),
  MAX_AUDIO_BYTES: z.coerce.number().int().positive().default(25_000_000),
  INTERNAL_API_KEY: z.string().min(32),
  SERVER_B_VOICE_ENDPOINT: z.string().url().or(z.literal('')).default(''),
  SERVER_B_API_KEY: z.string().default(''),
  SERVER_B_API_KEY_HEADER: z.string().default('X-API-Key'),
  SERVER_B_AUDIO_FIELD_NAME: z.string().trim().min(1).default('audio'),
  SERVER_B_METADATA_FIELD_NAME: z.string().trim().min(1).default('metadata'),
  SERVER_B_RESULT_CALLBACK_PATH: z.string().startsWith('/').default('/api/internal/server-b/results'),
  SERVER_B_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  SERVER_B_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(3),
  CONFIRMATION_TTL_SECONDS: z.coerce.number().int().min(10).max(3600).default(300),
  WHATSAPP_REPLY_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000)
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
  throw new Error(`Invalid environment configuration: ${details}`);
}

export const env = {
  ...parsed.data,
  CORS_ORIGINS: parsed.data.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean),
  WHATSAPP_OWNER_NUMBER: parsed.data.WHATSAPP_OWNER_NUMBER.replace(/\D/g, '')
};
