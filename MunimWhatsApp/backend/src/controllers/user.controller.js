import { checkUser, createUser } from '../services/user.service.js';

export async function userExists(req, res) {
  res.json(await checkUser(req.validated.query.name));
}

export async function addUser(req, res) {
  const result = await createUser(req.validated.body.name, req.validated.body.whatsapp_number);
  res.status(result.created ? 201 : 200).json(result);
}
