import { pool } from '../config/db.js';
import { normalizeDeliveryDate } from '../delivery-estimate.js';
import { checkReturnTransition, refundForQuantity, RETURN_WINDOW_DAYS } from '../order-return-policy.js';
import { fail } from '../validation.js';
import { recordOrderEvent } from './order-event.model.js';

const returnColumns = `
  r.id, r.order_id, r.order_item_id, r.quantity, r.resolution, r.reason, r.description, r.status,
  r.refund_amount, r.return_instructions, r.tracking_code, r.rejection_reason,
  r.completion_reference, r.restocked, r.evidence_type, r.created_at, r.updated_at,
  i.book_title, i.book_format, o.order_code, o.payment_method`;
const returnTables = `order_returns r JOIN order_items i ON i.id = r.order_item_id
  JOIN orders o ON o.id = r.order_id`;
const openStatuses = "'pending','approved','shipped','received'";
const EVIDENCE_CHUNK_BYTES = 256 * 1024;
const statusNotes = {
  approved: 'Cửa hàng đã duyệt. Xem hướng dẫn để gửi sách.',
  rejected: 'Cửa hàng đã từ chối yêu cầu.',
  shipped: 'Đã ghi nhận mã vận đơn gửi trả.',
  received: 'Cửa hàng đã nhận sách gửi trả.',
  completed: 'Cửa hàng đã hoàn tất xử lý.',
  cancelled: 'Khách đã hủy yêu cầu.',
};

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

function view(row) {
  return { ...row, created_at: normalizeDeliveryDate(row.created_at), updated_at: normalizeDeliveryDate(row.updated_at) };
}

async function getCustomerOrder(db, orderId, userId, lock = false) {
  const [[order]] = await db.execute(
    `SELECT id, user_id, order_code, status, ghn_status, payment_status FROM orders
     WHERE id = ? AND user_id = ?${lock ? ' FOR UPDATE' : ''}`, [orderId, userId],
  );
  if (!order) fail('Không tìm thấy đơn hàng.', 404);
  const [[delivery]] = await db.execute(
    `SELECT DATE_ADD(MIN(created_at), INTERVAL ${RETURN_WINDOW_DAYS} DAY) AS deadline,
            NOW() > DATE_ADD(MIN(created_at), INTERVAL ${RETURN_WINDOW_DAYS} DAY) AS expired
     FROM order_events WHERE order_id = ? AND to_status = 'delivered'
     AND event_type IN ('order_status','shipping_status')`, [orderId],
  );
  const delivered = order.status !== 'cancelled' && (order.status === 'delivered' || order.ghn_status === 'delivered');
  return { ...order, canRequest: delivered && order.payment_status === 'paid' && !Number(delivery.expired),
    deadline: normalizeDeliveryDate(delivery.deadline) };
}

async function getReturnableItems(db, orderId) {
  const [items] = await db.execute(`
    SELECT i.id, i.book_title, i.book_format, i.quantity, i.unit_price, i.order_discount_amount,
           COALESCE(SUM(CASE WHEN r.status = 'completed' THEN r.quantity ELSE 0 END), 0) AS returned,
           COALESCE(MAX(r.status IN (${openStatuses})), 0) AS active
    FROM order_items i LEFT JOIN order_returns r ON r.order_item_id = i.id
    WHERE i.order_id = ? AND i.book_format IN ('paper','combo')
    GROUP BY i.id, i.book_title, i.book_format, i.quantity, i.unit_price, i.order_discount_amount
    ORDER BY i.id`, [orderId]);
  return items.map(item => ({
    ...item,
    available_quantity: Number(item.active) ? 0 : Math.max(0, item.quantity - Number(item.returned)),
  }));
}

export async function getOwnReturns(orderId, userId) {
  const order = await getCustomerOrder(pool, orderId, userId);
  const [rows] = await pool.execute(
    `SELECT ${returnColumns} FROM ${returnTables} WHERE r.order_id = ? ORDER BY r.id DESC`, [orderId],
  );
  return { requests: rows.map(view), deadline: order.deadline,
    items: order.canRequest ? (await getReturnableItems(pool, orderId)).filter(item => item.available_quantity > 0) : [] };
}

export async function createReturn(orderId, userId, request) {
  return transaction(async db => {
    const order = await getCustomerOrder(db, orderId, userId, true);
    if (!order.canRequest) fail('Đơn hàng chưa đủ điều kiện hoặc đã hết hạn đổi trả.', 409);
    const item = (await getReturnableItems(db, orderId)).find(item => item.id === request.itemId);
    if (!item || request.quantity > item.available_quantity) fail('Sách hoặc số lượng không đủ điều kiện đổi trả.', 409);
    if (request.resolution === 'refund' && item.book_format !== 'paper') {
      fail('Combo chỉ hỗ trợ đổi bản in.', 409);
    }
    const refund = request.resolution === 'refund' ? refundForQuantity(item, Number(item.returned), request.quantity) : 0;
    const [result] = await db.execute(
      `INSERT INTO order_returns (order_id, order_item_id, quantity, resolution, reason, description, refund_amount, evidence_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [orderId, item.id, request.quantity, request.resolution, request.reason, request.description,
        refund, request.evidenceType],
    );
    if (request.evidence) {
      const bytes = request.evidence;
      // Keep each packet comfortably below the MariaDB default.
      for (let offset = 0; offset < bytes.length; offset += EVIDENCE_CHUNK_BYTES) {
        await db.execute(`INSERT INTO order_return_evidence_chunks (return_id, chunk_index, content)
                         VALUES (?, ?, ?)`, [
          result.insertId, offset / EVIDENCE_CHUNK_BYTES, bytes.subarray(offset, offset + EVIDENCE_CHUNK_BYTES),
        ]);
      }
    }
    await recordOrderEvent(db, order, {
      type: 'return_requested', actorId: userId, source: 'customer', detail: `Yêu cầu đổi trả #${result.insertId} đã được gửi.`,
    });
    return result.insertId;
  });
}

export async function listReturns({ page, limit, offset, open }) {
  const where = open ? `WHERE r.status IN (${openStatuses})` : '';
  const [[count]] = await pool.execute(`SELECT COUNT(*) AS total FROM order_returns r ${where}`);
  const [rows] = await pool.execute(
    `SELECT ${returnColumns} FROM ${returnTables} ${where} ORDER BY r.id DESC LIMIT ? OFFSET ?`, [limit, offset],
  );
  return { data: rows.map(view), meta: { page, limit, total: Number(count.total) } };
}

export async function getEvidence(returnId, user, orderId) {
  const [rows] = await pool.execute(
    `SELECT r.evidence, r.evidence_type FROM order_returns r JOIN orders o ON o.id = r.order_id
     WHERE r.id = ? AND (? = 'admin' OR (o.user_id = ? AND o.id = ?))`, [returnId, user.role, user.id, orderId],
  );
  const row = rows[0];
  if (!row?.evidence_type) fail('Không tìm thấy ảnh minh chứng.', 404);
  if (row.evidence) return row;
  const [chunks] = await pool.execute(
    'SELECT content FROM order_return_evidence_chunks WHERE return_id = ? ORDER BY chunk_index',
    [returnId],
  );
  if (!chunks.length) fail('Không tìm thấy ảnh minh chứng.', 404);
  return { evidence_type: row.evidence_type, evidence: Buffer.concat(chunks.map(chunk => chunk.content)) };
}

export async function changeReturn(returnId, user, input, orderId) {
  return transaction(async db => {
    // Lock the order before the request to serialize quantity checks and state changes.
    const [[order]] = await db.execute(
      `SELECT o.id, o.user_id, o.order_code FROM orders o
       WHERE o.id = (SELECT order_id FROM order_returns WHERE id = ?)
         AND (? = 'admin' OR (o.user_id = ? AND o.id = ?)) FOR UPDATE`, [returnId, user.role, user.id, orderId],
    );
    if (!order) fail('Không tìm thấy yêu cầu đổi trả.', 404);
    const [[request]] = await db.execute(
      `SELECT r.status, r.quantity, r.resolution, i.book_id FROM order_returns r
       JOIN order_items i ON i.id = r.order_item_id WHERE r.id = ? FOR UPDATE`, [returnId],
    );
    checkReturnTransition(user.role, request.status, input.status);

    if (input.status === 'received' && input.restock) {
      const [restocked] = await db.execute('UPDATE books SET stock_quantity = stock_quantity + ? WHERE id = ?',
        [request.quantity, request.book_id]);
      if (!restocked.affectedRows) fail('Không tìm thấy sách để nhập lại kho.', 409);
    }
    if (input.status === 'completed' && request.resolution === 'exchange') {
      const [deducted] = await db.execute(
        'UPDATE books SET stock_quantity = stock_quantity - ? WHERE id = ? AND stock_quantity >= ?',
        [request.quantity, request.book_id, request.quantity],
      );
      if (!deducted.affectedRows) fail('Không đủ sách trong kho để gửi đổi.', 409);
    }
    await db.execute(
      `UPDATE order_returns SET status = ?, return_instructions = COALESCE(?, return_instructions),
       tracking_code = COALESCE(?, tracking_code), rejection_reason = COALESCE(?, rejection_reason),
       completion_reference = COALESCE(?, completion_reference), restocked = IF(?, 1, restocked) WHERE id = ?`,
      [input.status, input.instructions, input.tracking, input.rejection, input.reference, input.restock, returnId],
    );
    await recordOrderEvent(db, order, {
      type: 'return_status', from: request.status, to: input.status, actorId: user.id, source: user.role,
      detail: `#${returnId} · ${statusNotes[input.status]}`,
    });
  });
}
