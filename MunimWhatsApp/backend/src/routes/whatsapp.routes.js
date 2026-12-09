import { Router } from 'express';
import { getWhatsAppStatus, logoutWhatsApp } from '../bot/whatsapp.client.js';

const router = Router();
router.get('/status', (_req, res) => res.json(getWhatsAppStatus()));
router.post('/logout', async (_req, res) => res.json(await logoutWhatsApp()));
export default router;
