import { z } from 'zod';

export const userExistsQuery = z.object({
  name: z.string().trim().min(1).max(200)
});

export const createUserBody = z.object({
  name: z.string().trim().min(1).max(200),
  whatsapp_number: z.string().trim().min(7).max(20).optional()
});
