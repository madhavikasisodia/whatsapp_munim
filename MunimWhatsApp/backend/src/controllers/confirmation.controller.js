import { createConfirmation } from '../services/confirmation.service.js';

export async function confirm(req, res) {
  res.status(202).json(await createConfirmation(req.validated.body));
}
