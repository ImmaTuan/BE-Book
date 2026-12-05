import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { secret } from '../config/auth.js';
import { pool } from '../config/db.js';
import { sendPasswordResetOtp } from '../services/email.service.js';
import { fail } from '../validation.js';

const genericMessage = 'Nếu email đã đăng ký, bạn sẽ nhận được mã đặt lại mật khẩu. Mã có hiệu lực trong 10 phút.';
const invalidCode = 'Mã đặt lại mật khẩu không hợp lệ, đã hết hạn hoặc đã dùng. Hãy yêu cầu mã mới.';
const maxAttempts = 5;
const hashOtp = (userId, otp) => createHmac('sha256', secret()).update(`password-reset:${userId}:${otp}`).digest('hex');

function readEmail(body, fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => !fields.includes(key))) fail('Dữ liệu đặt lại mật khẩu không hợp lệ.');
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Email không hợp lệ');
  return email;
}

async function lockAccount(db, email) {
  const [[user]] = await db.execute(
    "SELECT id, email FROM users WHERE email = ? AND is_active = 1 AND role IN ('admin','customer') FOR UPDATE",
    [email],
  );
  return user;
}

async function transaction(run) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const result = await run(db);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

export function passwordResetRequestHandler(sendOtp = sendPasswordResetOtp) {
  return async (req, res) => {
    const email = readEmail(req.body, ['email']);
    const issued = await transaction(async db => {
      const user = await lockAccount(db, email);
      if (!user) return null;
      const [[previous]] = await db.execute(
        'SELECT sent_at > DATE_SUB(NOW(), INTERVAL 60 SECOND) AS cooldown FROM password_reset_otps WHERE user_id = ? FOR UPDATE',
        [user.id],
      );
      if (Number(previous?.cooldown)) return null;
      const otp = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const hash = hashOtp(user.id, otp);
      await db.execute(
        `INSERT INTO password_reset_otps (user_id, otp_hash, attempts, sent_at, expires_at)
         VALUES (?, ?, 0, NOW(), DATE_ADD(NOW(), INTERVAL 10 MINUTE))
         ON DUPLICATE KEY UPDATE otp_hash = VALUES(otp_hash), attempts = 0, sent_at = VALUES(sent_at), expires_at = VALUES(expires_at)`,
        [user.id, hash],
      );
      return { email: user.email, otp };
    });
    res.status(202).json({ message: genericMessage });
    if (issued) {
      try {
        await sendOtp(issued);
      } catch (error) {
        console.error('Password reset email delivery failed:', error.code || 'SMTP_ERROR');
      }
    }
  };
}

export async function confirmPasswordReset(req, res) {
  const email = readEmail(req.body, ['email', 'otp', 'password']);
  const { otp, password } = req.body;
  if (typeof otp !== 'string' || !/^\d{6}$/.test(otp)) fail('Mã xác minh phải gồm 6 chữ số');
  if (typeof password !== 'string' || password.length < 8 || !password.trim() || Buffer.byteLength(password, 'utf8') > 72) {
    fail('Mật khẩu mới cần ít nhất 8 ký tự và tối đa 72 byte UTF-8.');
  }

  const changed = await transaction(async db => {
    const user = await lockAccount(db, email);
    if (!user) return false;
    const [[challenge]] = await db.execute(
      'SELECT otp_hash, attempts, expires_at <= NOW() AS expired FROM password_reset_otps WHERE user_id = ? FOR UPDATE',
      [user.id],
    );
    if (!challenge || Number(challenge.expired) || Number(challenge.attempts) >= maxAttempts) return false;
    const expected = Buffer.from(hashOtp(user.id, otp), 'hex');
    const saved = Buffer.from(challenge.otp_hash, 'hex');
    if (saved.length !== expected.length || !timingSafeEqual(saved, expected)) {
      await db.execute('UPDATE password_reset_otps SET attempts = attempts + 1 WHERE user_id = ?', [user.id]);
      return false;
    }
    const passwordHash = await bcrypt.hash(password, 12);
    await db.execute('UPDATE users SET password_hash = ?, auth_version = auth_version + 1 WHERE id = ?', [passwordHash, user.id]);
    await db.execute('UPDATE user_login SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [user.id]);
    await db.execute('DELETE FROM password_reset_otps WHERE user_id = ?', [user.id]);
    return true;
  });
  if (!changed) fail(invalidCode);
  res.sendStatus(204);
}
