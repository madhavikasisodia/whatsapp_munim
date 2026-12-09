import { getBalances } from '../services/ledger.service.js';

export async function balances(req, res) {
  const rawNames = req.validated.query.names;
  const names = rawNames === undefined ? [] : Array.isArray(rawNames) ? rawNames : [rawNames];
  res.json({ balances: await getBalances(names) });
}
