import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { api } from '../src/routes.mjs';
import { records } from '../src/db.mjs';
import { signToken } from '../src/auth.mjs';
import { resolveGoogleUser } from '../src/google-auth.mjs';

test('an admin promotes an existing Google account without creating a duplicate', async (t) => {
  const users = [
    { id: 'admin', identifier: 'owner@example.com', role: 'admin' },
    { id: 'customer', identifier: 'yeabseragerma39@gmail.com', role: 'customer', googleSubject: 'google-yeabsera' },
  ];
  t.mock.method(records, 'get', async (_collection, id) => users.find((user) => user.id === id));
  t.mock.method(records, 'find', async (_collection, predicate) => users.find(predicate));
  t.mock.method(records, 'update', async (_collection, id, patch) => Object.assign(users.find((user) => user.id === id), patch));
  const app = express(); app.use(express.json(), api);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (token, identifier) => fetch(`${base}/admin/users/admins/promote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ identifier }),
  });
  const adminToken = signToken(users[0]);
  const oldCustomerToken = signToken(users[1]);
  assert.equal((await post(null, users[1].identifier)).status, 401);
  assert.equal((await post(oldCustomerToken, users[1].identifier)).status, 403);
  assert.equal((await post(adminToken, 'missing@example.com')).status, 404);
  const response = await post(adminToken, ' YEABSERAGERMA39@GMAIL.COM ');
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).user.role, 'admin');
  assert.equal(users.length, 2);
  assert.equal((await post(adminToken, users[1].identifier)).status, 409);
  assert.equal((await post(oldCustomerToken, users[1].identifier)).status, 401);
  const googleUser = await resolveGoogleUser({ sub: 'google-yeabsera', email: users[1].identifier, email_verified: true });
  assert.equal(googleUser.role, 'admin');
  assert.equal(googleUser.id, 'customer');
});
