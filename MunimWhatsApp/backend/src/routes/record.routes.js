import { Router } from 'express';
import { records } from '../controllers/record.controller.js';
import { validateRequest } from '../middleware/validateRequest.js';
import { recordsQuery } from '../validators/transaction.validator.js';

const router = Router();
router.get('/', validateRequest(recordsQuery, 'query'), records);
export default router;
