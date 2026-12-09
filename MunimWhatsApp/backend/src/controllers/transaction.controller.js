import { recordTransaction } from '../services/transaction.service.js';

export async function borrow(req, res) {
  res.status(201).json(await recordTransaction(req.validated.body, 'borrow'));
}

export async function returnPayment(req, res) {
  res.status(201).json(await recordTransaction(req.validated.body, 'return'));
}
