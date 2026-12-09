import { receiveServerBResult } from '../services/serverBResult.service.js';

export async function serverBResult(req, res) {
  res.json(await receiveServerBResult(req.validated.body));
}
