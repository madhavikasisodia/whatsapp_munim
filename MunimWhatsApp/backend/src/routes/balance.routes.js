import { Router } from 'express';
import { balances } from '../controllers/balance.controller.js';
import { validateRequest } from '../middleware/validateRequest.js';
import { balancesQuery } from '../validators/transaction.validator.js';

const router = Router();
router.get('/', validateRequest(balancesQuery, 'query'), balances);
export default router;
