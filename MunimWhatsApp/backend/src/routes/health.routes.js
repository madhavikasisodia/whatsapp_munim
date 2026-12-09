import { Router } from 'express';
import { getWhatsAppStatus } from '../bot/whatsapp.client.js';

const router = Router();
router.get('/', (_req, res) => res.json({ status: 'ok', whatsapp: getWhatsAppStatus() }));
export default router;
