import { Router } from 'express';
import { confirm } from '../controllers/confirmation.controller.js';
import { validateRequest } from '../middleware/validateRequest.js';
import { confirmationBody } from '../validators/transaction.validator.js';

const router = Router();
router.post('/', validateRequest(confirmationBody), confirm);
export default router;
