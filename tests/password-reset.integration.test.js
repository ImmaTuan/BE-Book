import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import { app } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { passwordResetRequestHandler } from '../src/controllers/password-reset.controller.js';

test('password reset via OTP on MySQL revokes refresh tokens and access tokens', {
  skip: process.env.RUN_PASSWORD_RESET_MYSQL_TEST !== '1',
}, async t => {
  const db = await pool.getConnection();
  await db.beginTransaction();
  const execute = pool.execute;
  const getConnection = pool.getConnection;
  pool.execute = db.execute.bind(db);
  pool.getConnection = async () => ({
    execute: db.execute.bind(db),
    beginTransaction: () => db.query('SAVEPOINT password_reset_test'),
    commit: () => db.query('RELEASE SAVEPOINT password_reset_test'),
    async rollback() {
      await db.query('ROLLBACK TO SAVEPOINT password_reset_test');
      await db.query('RELEASE SAVEPOINT password_reset_test');
    },
    release() {},
  });
  const received = [];
  const harness = express();
  harness.post('/api/auth/password-reset/request', express.json(),
    passwordResetRequestHandler(async issued => { received.push(issued); }));
  harness.use(app);
  const server = harness.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    pool.execute = execute;
    pool.getConnection = getConnection;
    await db.rollback();
    db.release();
    await pool.end();
  });
  await new Promise(resolve => server.once('listening', resolve));
  const email = `reset-${randomUUID()}@example.test`;
  const oldPassword = 'OldPassword-fixture';
  const password = 'NewPassword-fixture';
  const [user] = await db.execute(
    "INSERT INTO users (email,full_name,password_hash,role,is_active) VALUES (?,'Reset fixture',?,'customer',1)",
    [email, await bcrypt.hash(oldPassword, 4)],
  );
  const call = (path, body, token) => fetch(`http://127.0.0.1:${server.address().port}/api/auth/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const login = async candidate => {
    const response = await call('login', { email, password: candidate });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const oldSession = await login(oldPassword);
  const rotated = await call('refresh', { refresh_token: oldSession.refresh_token });
  assert.equal(rotated.status, 200);
  const session = (await rotated.json()).data;
  const request = () => call('password-reset/request', { email });
  const confirm = (otp, nextPassword = password) => call('password-reset/confirm', { email, otp, password: nextPassword });
  const unknown = await call('password-reset/request', { email: `unknown-${email}` });
  const known = await request();
  assert.equal(known.status, 202);
  assert.equal(unknown.status, known.status);
  assert.deepEqual(await unknown.json(), await known.json());
  assert.equal(received.length, 1);
  await request();
  assert.equal(received.length, 1);

  const otp = received[0].otp;
  const incorrect = otp === '000000' ? '000001' : '000000';
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await confirm(incorrect)).status, 400);
  assert.equal((await confirm(otp)).status, 400);

  await db.execute('UPDATE password_reset_otps SET sent_at = DATE_SUB(NOW(), INTERVAL 2 MINUTE) WHERE user_id = ?', [user.insertId]);
  await request();
  assert.equal(received.length, 2);
  await db.execute('UPDATE password_reset_otps SET expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = ?', [user.insertId]);
  assert.equal((await confirm(received[1].otp)).status, 400);

  await db.execute('UPDATE password_reset_otps SET sent_at = DATE_SUB(NOW(), INTERVAL 2 MINUTE) WHERE user_id = ?', [user.insertId]);
  await request();
  const validOtp = received[2].otp;
  assert.equal((await confirm(validOtp, 'ệ'.repeat(25))).status, 400);
  assert.equal((await confirm(validOtp)).status, 204);
  assert.equal((await confirm(validOtp)).status, 400);
  assert.equal((await call('me', null, session.access_token)).status, 401);
  assert.equal((await call('refresh', { refresh_token: session.refresh_token })).status, 401);
  assert.equal((await call('login', { email, password: oldPassword })).status, 401);
  assert.equal((await call('me', null, (await login(password)).access_token)).status, 200);
});
