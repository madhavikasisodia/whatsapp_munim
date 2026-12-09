import { Router } from 'express';
import { addUser, userExists } from '../controllers/user.controller.js';
import { validateRequest } from '../middleware/validateRequest.js';
import { createUserBody, userExistsQuery } from '../validators/user.validator.js';

const router = Router();
router.get('/exists', validateRequest(userExistsQuery, 'query'), userExists);
router.post('/', validateRequest(createUserBody), addUser);
export default router;
