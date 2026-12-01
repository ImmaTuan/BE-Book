import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import { RETURN_REASONS } from '../order-return-policy.js';
import { fail, id, pagination } from '../validation.js';
import * as returns from '../models/order-return.model.js';

export const ownOrderReturns = Router({ mergeParams: true });
export const adminOrderReturns = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 + 1, files: 1, fields: 5, fieldSize: 4096, parts: 8 },
}).single('evidence');
const limiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { message: 'Bạn gửi quá nhiều yêu cầu đổi trả. Vui lòng thử lại sau.' } });

function evidenceType(bytes) {
  if (!bytes) return null;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.length >= 4 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  fail('Ảnh minh chứng phải là JPG, PNG hoặc WebP.');
}

function requiredText(value, max, message) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max) fail(message);
  return text;
}

ownOrderReturns.get('/', async (req, res) => {
  res.json({ data: await returns.getOwnReturns(id(req.params.id), req.user.id) });
});
ownOrderReturns.post('/', limiter, (req, res, next) => {
  upload(req, res, error => {
    if (error instanceof multer.MulterError) return next(Object.assign(error, {
      status: 400, message: 'Chỉ đính kèm một ảnh minh chứng, tối đa 2 MB.',
    }));
    next(error);
  });
}, async (req, res) => {
  const body = req.body ?? {};
  if (Object.keys(body).some(key => !['item_id', 'quantity', 'resolution', 'reason', 'description'].includes(key))) {
    fail('Thông tin đổi trả không hợp lệ.');
  }
  const quantity = Number(body.quantity);
  if (!['number', 'string'].includes(typeof body.quantity) || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    fail('Số lượng đổi trả không hợp lệ.');
  }
  if (!['exchange', 'refund'].includes(body.resolution) || !RETURN_REASONS.includes(body.reason)) {
    fail('Vui lòng chọn hình thức và lý do đổi trả.');
  }
  const evidence = req.file?.buffer ?? null;
  if (!['number', 'string'].includes(typeof body.item_id)) fail('Vui lòng chọn sách cần đổi trả.');
  const itemId = id(body.item_id);
  const returnId = await returns.createReturn(id(req.params.id), req.user.id, {
    itemId, quantity, resolution: body.resolution, reason: body.reason,
    description: requiredText(body.description, 1000, 'Mô tả tình trạng sách, tối đa 1.000 ký tự.'),
    evidenceType: evidenceType(evidence), evidence,
  });
  res.status(201).json({ data: { id: returnId } });
});

async function sendEvidence(req, res) {
  const orderId = req.user.role === 'customer' ? id(req.params.id) : null;
  const row = await returns.getEvidence(id(req.params.returnId), req.user, orderId);
  res.set({
    'Content-Type': row.evidence_type, 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  }).send(row.evidence);
}

function changeStatus(allowed) {
  return async (req, res) => {
    const body = req.body ?? {};
    if (!allowed.includes(body.status)) fail('Trạng thái đổi trả không hợp lệ.');
    const input = { status: body.status, instructions: null, tracking: null, rejection: null, reference: null, restock: false };
    if (body.status === 'approved') input.instructions = requiredText(body.note, 1000, 'Nhập địa chỉ và hướng dẫn gửi sách.');
    if (body.status === 'shipped') input.tracking = requiredText(body.note, 80, 'Nhập mã vận đơn trả hàng, tối đa 80 ký tự.');
    if (body.status === 'rejected') input.rejection = requiredText(body.note, 1000, 'Nhập lý do từ chối.');
    if (body.status === 'completed') input.reference = requiredText(body.note, 120, 'Nhập mã hoàn tiền hoặc mã vận đơn gửi đổi.');
    if (body.status === 'received') input.restock = body.restock === true;
    const orderId = req.user.role === 'customer' ? id(req.params.id) : null;
    await returns.changeReturn(id(req.params.returnId), req.user, input, orderId);
    res.sendStatus(204);
  };
}

ownOrderReturns.get('/:returnId/evidence', sendEvidence);
ownOrderReturns.patch('/:returnId', changeStatus(['cancelled', 'shipped']));
adminOrderReturns.get('/', async (req, res) => {
  res.json(await returns.listReturns({ ...pagination(req.query), open: req.query.scope !== 'all' }));
});
adminOrderReturns.get('/:returnId/evidence', sendEvidence);
adminOrderReturns.patch('/:returnId', changeStatus(['approved', 'rejected', 'received', 'completed']));
