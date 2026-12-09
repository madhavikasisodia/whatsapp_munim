import { Router } from 'express';
import { serverBResult } from '../controllers/serverBResult.controller.js';
import { validateRequest } from '../middleware/validateRequest.js';
import { serverBResultBody } from '../validators/transaction.validator.js';

const router = Router();
router.post('/', validateRequest(serverBResultBody), serverBResult);
export default router;
