import { z } from 'zod';

const baseTransaction = z.object({
  name: z.string().trim().min(1).max(200),
  amount_paise: z.string().regex(/^[1-9]\d*$/, 'Must be a positive integer string.'),
  reason: z.string().trim().max(1000).optional(),
  whatsapp_message_id: z.string().trim().min(1).max(255),
  confirmation_id: z.string().uuid().optional()
});

export const borrowBody = baseTransaction;
export const returnBody = baseTransaction;

export const recordsQuery = z.object({
  names: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1))]).optional(),
  start_date: z.string().date().optional(),
  end_date: z.string().date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100)
}).refine((value) => !value.start_date || !value.end_date || value.start_date <= value.end_date, {
  message: 'start_date must be on or before end_date.'
});

export const balancesQuery = z.object({
  names: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1))]).optional()
});

export const confirmationBody = z.object({
  question: z.string().trim().min(1).max(1000),
  options: z.array(z.string().trim().min(1).max(200)).min(2).max(10),
  request_id: z.string().trim().min(1).max(200).optional(),
  expires_in_seconds: z.coerce.number().int().min(10).max(3600).optional()
});

export const serverBResultBody = z.object({
  success: z.boolean(),
  correlationId: z.string().uuid(),
  voiceNoteId: z.string().uuid(),
  status: z.string().trim().min(1).max(100),
  transcript: z.string().optional(),
  replyText: z.string().trim().min(1).optional()
}).passthrough().refine((value) => !value.success || Boolean(value.replyText), {
  message: 'replyText is required for a successful result.'
});

