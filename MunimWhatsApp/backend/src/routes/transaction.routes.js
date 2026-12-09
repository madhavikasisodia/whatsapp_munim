import { Router } from 'express';
import { borrow, returnPayment } from '../controllers/transaction.controller.js';
import { validateRequest } from '../middleware/validateRequest.js';
import { borrowBody, returnBody } from '../validators/transaction.validator.js';

const router = Router();
router.post('/borrow', validateRequest(borrowBody), borrow);
router.post('/return', validateRequest(returnBody), returnPayment);
export default router;
