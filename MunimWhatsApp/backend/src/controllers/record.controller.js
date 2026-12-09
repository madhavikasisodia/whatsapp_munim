import { getRecords } from '../services/transaction.service.js';

export async function records(req, res) {
  const query = req.validated.query;
  const names = query.names === undefined ? [] : Array.isArray(query.names) ? query.names : [query.names];
  res.json({ records: await getRecords({ ...query, names }) });
}
