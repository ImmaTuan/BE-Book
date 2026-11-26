import { fail } from './validation.js';
import { getVnpayConfig } from './config/vnpay.js';

export function normalizeBookFormat(value = 'paper') {
  if (!['paper', 'ebook', 'combo'].includes(value)) fail('Phiên bản sách không hợp lệ.');
  return value;
}

export const needsShipping = items => items.some(item => item.book_format !== 'ebook');
export const includesEbook = items => items.some(item => ['ebook', 'combo'].includes(item.book_format));
export const suggestedEbookPrice = paperPrice => Math.round(Number(paperPrice) / 2);
export const ebookPrice = (paperPrice, edition) => edition.use_default_ebook_price
  ? suggestedEbookPrice(paperPrice) : Number(edition.full_price);

export function demoEbookPaymentsEnabled() {
  try {
    return new URL(getVnpayConfig().paymentUrl).hostname === 'sandbox.vnpayment.vn';
  } catch {
    return false;
  }
}

function digitalContentReady(book, edition) {
  if (!edition || !book.is_active || !(Number(edition.page_count) > 0)) return false;
  if (edition.is_demo && !demoEbookPaymentsEnabled()) return false;
  const price = ebookPrice(book.price, edition);
  return price >= 5000 && price < Number(book.price);
}

export const ebookOnSale = (book, edition) => Boolean(edition?.published) && digitalContentReady(book, edition);
export const comboOnSale = (book, edition) => Boolean(edition?.combo_enabled) && digitalContentReady(book, edition);

export function comboPrice(paperPrice, edition) {
  return edition.combo_price ?? Math.round(Number(paperPrice) + ebookPrice(paperPrice, edition) / 2);
}

function failAlreadyOwned(format) {
  fail(format === 'combo'
    ? 'Bạn đã sở hữu Ebook của cuốn này. Hãy chọn sách giấy thay cho Combo.'
    : 'Bạn đã có bản điện tử trong Tủ sách điện tử.', 409);
}

export async function checkDigitalOrder(db, userId, bookId, format) {
  const [[existing]] = await db.execute(
    `SELECT o.status, o.payment_status, i.book_format FROM orders o
     JOIN order_items i ON i.order_id = o.id
     WHERE o.user_id = ? AND i.book_id = ? AND i.book_format IN ('ebook','combo')
       AND o.status <> 'cancelled'
       AND (o.payment_status = 'paid' OR o.status = 'pending')
     ORDER BY (o.payment_status <> 'paid') DESC LIMIT 1`,
    [userId, bookId],
  );
  if (existing && existing.payment_status !== 'paid') {
    fail('Bạn có đơn đang chờ thanh toán cho bản điện tử. Hãy xem Đơn hàng của tôi.', 409);
  }
  if (existing) failAlreadyOwned(format);
  const [[purchase]] = await db.execute(
    `SELECT 1 FROM ebook_purchases WHERE user_id = ? AND book_id = ? AND status = 'paid'
     AND first_page IS NULL AND last_page IS NULL LIMIT 1`, [userId, bookId],
  );
  if (purchase) failAlreadyOwned(format);
}
