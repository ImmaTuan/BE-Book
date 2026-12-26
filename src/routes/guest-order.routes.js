import { createHash } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool } from '../config/db.js';
import { fail, id } from '../validation.js';
import { includesEbook } from '../book-formats.js';
import { placeOrder, validateCreateOrder, validateQuoteBody } from '../controllers/order.controller.js';
import { findOrder, quoteOrder } from '../models/promotional-order.model.js';
import { prepareVnpayPayment } from '../services/order-vnpay.service.js';
import { paymentIp } from '../services/vnpay.service.js';

const router = Router();
const limit = (count) => rateLimit({ windowMs: 60_000, limit: count, standardHeaders: true, legacyHeaders: false,
  message: { message: 'Bạn thao tác quá nhanh. Vui lòng thử lại sau.' } });
router.use(limit(90));

export function guestPhone(value) {
  const phone = typeof value === 'string' ? value.trim().replace(/[\s().-]/g, '').replace(/^\+84/, '0') : '';
  if (!/^0(?:[35789]\d{8}|2\d{9})$/.test(phone)) fail('Số điện thoại không hợp lệ.');
  return phone;
}

// The phone groups purchases. The device secret prevents public phone lookups.
function deviceHash(key) {
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) fail('Phiên mua hàng không hợp lệ.');
  return createHash('sha256').update(key).digest();
}

export function guestInput(body) {
  const { guest_key, guest_email, ...fields } = body ?? {};
  if (!Array.isArray(fields.items) || fields.items.some(item => (item?.book_format ?? 'paper') !== 'paper'))
    fail('Khách vãng lai chỉ có thể mua sách giấy.');
  if (fields.order_promotion_code) fail('Vui lòng đăng nhập để sử dụng mã giảm giá.');
  const email = guest_email == null ? '' : guest_email;
  if (typeof email !== 'string' || email.length > 254 || (email.trim() && !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email.trim())))
    fail('Email không hợp lệ.');
  fields.recipient_phone = guestPhone(fields.recipient_phone);
  fields.recipient_name = 'Khách vãng lai';
  const input = validateCreateOrder(fields, true, {});
  return { ...input, guest_email: email.trim() || null, guest_key_hash: deviceHash(guest_key) };
}

router.post('/quote', async (req, res) => {
  const { items, code } = validateQuoteBody(req.body);
  if (code) fail('Vui lòng đăng nhập để sử dụng mã giảm giá.');
  if (includesEbook(items)) fail('Khách vãng lai chỉ có thể mua sách giấy.');
  res.json({ data: await quoteOrder(null, items) });
});

router.post('/count', limit(15), async (req, res) => {
  const [[row]] = await pool.execute(
    "SELECT COUNT(*) AS total FROM orders WHERE recipient_phone=? AND guest_key_hash=? AND user_id IS NULL AND status <> 'cancelled' AND (payment_method='cod' OR payment_status='paid')",
    [guestPhone(req.body?.recipient_phone), deviceHash(req.body?.guest_key)]);
  res.json({ data: { count: Number(row.total) } });
});

router.post('/', limit(5), async (req, res) => {
  const input = guestInput(req.body);
  return placeOrder(req, res, input, null, input.guest_email);
});

async function guestOrder(req) {
  const orderId = id(req.params.id);
  const [[match]] = await pool.execute(
    'SELECT id FROM orders WHERE id=? AND user_id IS NULL AND guest_key_hash=?',
    [orderId, deviceHash(req.body?.guest_key)]);
  if (!match) fail('Không tìm thấy đơn hàng', 404);
  return findOrder(orderId);
}

router.post('/:id/payments/vnpay', limit(10), async (req, res) => {
  const order = await guestOrder(req);
  const payment = await prepareVnpayPayment(order, null, paymentIp(req));
  res.json({ data: { payment } });
});

router.post('/:id/status', async (req, res) => {
  const order = await guestOrder(req);
  res.json({ data: { order_code: order.order_code, payment_status: order.payment_status } });
});

export default router;
