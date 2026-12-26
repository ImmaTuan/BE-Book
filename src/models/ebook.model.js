import { randomBytes } from 'node:crypto';
import { pool } from '../config/db.js';
import { fail } from '../validation.js';
import { buildPaymentUrl, vnpayDate } from '../services/vnpay.service.js';
import { checkDigitalOrder, comboOnSale, comboPrice, ebookOnSale, ebookPrice, suggestedEbookPrice } from '../book-formats.js';

export const MIN_EBOOK_PAYMENT = 5000;
export const isEbookReference = reference => /^EB[a-f0-9]{30}$/.test(reference);

async function inTransaction(run) {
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

const editionQuery = `SELECT e.*, b.title, b.cover_url, b.price, b.is_active,
  (SELECT COUNT(*) FROM ebook_pages p WHERE p.book_id = e.book_id) AS page_count
  FROM ebooks e JOIN books b ON b.id = e.book_id WHERE e.book_id = ?`;

const paidAccess = `SELECT first_page, last_page FROM ebook_purchases
  WHERE user_id = ? AND book_id = ? AND status = 'paid'
  UNION
  SELECT NULL, NULL FROM orders o JOIN order_items i ON i.order_id = o.id
  WHERE o.user_id = ? AND i.book_id = ? AND i.book_format IN ('ebook','combo')
    AND o.payment_status = 'paid' AND o.status <> 'cancelled'`;

function isForSale(edition) {
  return ebookOnSale(edition, edition);
}

export function previewPages(count) {
  if (count < 2) return 0;
  return Math.min(count - 1, 20, Math.max(2, Math.ceil(count / 10)));
}

export async function previewPage(bookId, page) {
  return inTransaction(async db => {
    const [[edition]] = await db.execute(editionQuery, [bookId]);
    if (!edition || !(isForSale(edition) || comboOnSale(edition, edition)))
      fail('Không có bản đọc thử.', 404);
    const limit = previewPages(edition.page_count);
    if (page > limit) fail('Trang này nằm ngoài phần đọc thử.', 403);
    const [[row]] = await db.execute(
      'SELECT page_number, content FROM ebook_pages WHERE book_id = ? AND page_number = ?',
      [bookId, page],
    );
    if (!row) fail('Không có bản đọc thử.', 404);
    return row;
  });
}

export async function getEdition(bookId, userId = null) {
  const [[edition]] = await pool.execute(editionQuery, [bookId]);
  if (!edition) return null;
  const available = isForSale(edition);
  if (userId === null) {
    const comboAvailable = comboOnSale(edition, edition);
    if (!available && !comboAvailable) return null;
    const { book_id, title, page_count } = edition;
    return { book_id, title, full_price: ebookPrice(edition.price, edition), page_count,
      preview_pages: previewPages(page_count), is_demo: Boolean(edition.is_demo), ebook_available: available,
      combo_price: comboAvailable ? comboPrice(edition.price, edition) : null };
  }
  const [access] = await pool.execute(paidAccess, [userId, bookId, userId, bookId]);
  const [[progress]] = await pool.execute(
    'SELECT page_number FROM ebook_progress WHERE user_id = ? AND book_id = ?', [userId, bookId],
  );
  const [[pending]] = await pool.execute(
    `SELECT reference, first_page, last_page, status, expires_at_ms FROM ebook_purchases
     WHERE user_id = ? AND book_id = ? AND status IN ('pending', 'review') LIMIT 1`, [userId, bookId],
  );
  if (!available && !access.length && !pending) return null;
  return { ...edition, full_price: ebookPrice(edition.price, edition), available, access,
    last_read: progress?.page_number ?? null, pending: pending ?? null };
}

export async function listLibrary(userId) {
  const [rows] = await pool.execute(
    `SELECT b.id AS book_id, b.title, b.cover_url, p.page_number AS last_read, p.updated_at,
       library.can_read,
       (SELECT COUNT(*) FROM ebook_pages ep WHERE ep.book_id = b.id) AS page_count,
       (SELECT GROUP_CONCAT(a.name ORDER BY a.name SEPARATOR ', ')
        FROM book_authors ba JOIN authors a ON a.id = ba.author_id WHERE ba.book_id = b.id) AS authors
     FROM (
       SELECT book_id, MAX(paid) AS can_read FROM (
         SELECT book_id, status = 'paid' AS paid FROM ebook_purchases
         WHERE user_id = ? AND status IN ('paid', 'pending', 'review')
         UNION ALL
         SELECT i.book_id, 1 FROM orders o JOIN order_items i ON i.order_id = o.id
         WHERE o.user_id = ? AND i.book_format IN ('ebook','combo')
           AND o.payment_status = 'paid' AND o.status <> 'cancelled'
       ) purchases GROUP BY book_id
     ) library JOIN books b ON b.id = library.book_id
     LEFT JOIN ebook_progress p ON p.book_id = b.id AND p.user_id = ?
     ORDER BY p.updated_at DESC, b.title`, [userId, userId, userId],
  );
  return rows;
}

export async function readPage(userId, bookId, page) {
  return inTransaction(async db => {
    const [[row]] = await db.execute(
      `SELECT p.page_number, p.content FROM ebook_pages p
       WHERE p.book_id = ? AND p.page_number = ? AND (EXISTS (
         SELECT 1 FROM ebook_purchases a WHERE a.book_id = p.book_id AND a.user_id = ?
         AND a.status = 'paid' AND (a.first_page IS NULL OR p.page_number BETWEEN a.first_page AND a.last_page)
       ) OR EXISTS (
         SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id
         WHERE o.user_id = ? AND i.book_id = p.book_id AND i.book_format IN ('ebook','combo')
           AND o.payment_status = 'paid' AND o.status <> 'cancelled'
       ))`, [bookId, page, userId, userId],
    );
    if (!row) fail('Bạn chưa có quyền đọc trang này.', 403);
    await db.execute(
      `INSERT INTO ebook_progress (user_id, book_id, page_number) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE page_number = ?, updated_at = CURRENT_TIMESTAMP(3)`,
      [userId, bookId, page, page],
    );
    return row;
  });
}

export async function beginPurchase({ userId, bookId, ip }) {
  return inTransaction(async db => {
    // Serialize checkout for an edition, including simultaneous clicks from different tabs.
    await db.execute('SELECT book_id FROM ebooks WHERE book_id = ? FOR UPDATE', [bookId]);
    const [[existing]] = await db.execute(
      `SELECT * FROM ebook_purchases WHERE user_id = ? AND book_id = ?
       AND status IN ('pending', 'review') LIMIT 1 FOR UPDATE`, [userId, bookId],
    );
    if (existing) {
      if (existing.status === 'pending' && Number(existing.expires_at_ms) > Date.now()
          && existing.first_page === null && existing.last_page === null) return existing;
      fail('Hãy kiểm tra giao dịch đang chờ của cuốn sách trước khi mua tiếp.', 409);
    }
    const [[edition]] = await db.execute(editionQuery, [bookId]);
    if (!isForSale(edition)) fail('Sách điện tử hiện chưa mở bán.', 404);
    await checkDigitalOrder(db, userId, bookId, 'ebook');
    const amount = ebookPrice(edition.price, edition);
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + 15 * 60_000);
    const reference = 'EB' + randomBytes(15).toString('hex');
    const url = buildPaymentUrl({ reference, amount, ip, createdAt, expiresAt });
    await db.execute(
      `INSERT INTO ebook_purchases
       (reference, user_id, book_id, amount, payment_url, create_date, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [reference, userId, bookId, amount, url, vnpayDate(createdAt), expiresAt.getTime()],
    );
    return { reference, payment_url: url };
  });
}

export async function findPurchase(reference, userId = null) {
  const values = userId === null ? [reference] : [reference, userId];
  const [[purchase]] = await pool.execute(
    'SELECT * FROM ebook_purchases WHERE reference = ?' + (userId === null ? '' : ' AND user_id = ?'), values,
  );
  return purchase;
}

const reply = (RspCode, Message) => ({ RspCode, Message });

// Called only with parameters authenticated by the existing VNPAY verifier.
export async function settleEbookPurchase(params) {
  return inTransaction(async db => {
    const [[row]] = await db.execute(
      'SELECT * FROM ebook_purchases WHERE reference = ? FOR UPDATE', [params.vnp_TxnRef],
    );
    if (!row) return reply('01', 'Order not found');
    if (Number(params.vnp_Amount) !== row.amount * 100) return reply('04', 'Invalid amount');
    if (row.status === 'paid' || row.status === 'review') return reply('02', 'Already confirmed');
    const successful = params.vnp_ResponseCode === '00' && params.vnp_TransactionStatus === '00';
    if (!successful && row.status !== 'pending') return reply('02', 'Already confirmed');
    if (params.vnp_TransactionStatus === '01') return reply('00', 'Transaction pending');
    if (successful && !/^[1-9]\d{0,14}$/.test(String(params.vnp_TransactionNo))) {
      return reply('99', 'Invalid transaction');
    }
    // A payment reported after a retry was allowed needs reconciliation before granting access.
    const needsReview = ['04', '05', '06', '07', '09'].includes(params.vnp_TransactionStatus)
      || params.vnp_ResponseCode === '07';
    const status = successful ? (row.status === 'pending' ? 'paid' : 'review')
      : needsReview ? 'review' : 'failed';
    await db.execute(
      'UPDATE ebook_purchases SET status = ?, transaction_no = ? WHERE reference = ?',
      [status, successful ? String(params.vnp_TransactionNo) : null, row.reference],
    );
    return reply('00', 'Confirm success');
  });
}

export async function expireMissingPurchase(attempt) {
  if (Date.now() < Number(attempt.expires_at_ms) + 120_000) return;
  await pool.execute(
    "UPDATE ebook_purchases SET status = 'expired' WHERE reference = ? AND status = 'pending'", [attempt.reference],
  );
}

export async function getAdminEdition(bookId, page) {
  const [[book]] = await pool.execute('SELECT id, title, price FROM books WHERE id = ?', [bookId]);
  if (!book) fail('Không tìm thấy sách.', 404);
  const [[edition]] = await pool.execute(editionQuery, [bookId]);
  const [[row]] = await pool.execute(
    'SELECT content FROM ebook_pages WHERE book_id = ? AND page_number = ?', [bookId, page],
  );
  return { book, edition: edition ?? null, content: row?.content ?? '' };
}

export async function saveAdminEdition(bookId, { fullPrice, published, comboEnabled, comboOverride, useDefaultPrice }) {
  return inTransaction(async db => {
    const [[book]] = await db.execute('SELECT price FROM books WHERE id = ? FOR UPDATE', [bookId]);
    if (!book) fail('Không tìm thấy sách.', 404);
    const price = useDefaultPrice ? suggestedEbookPrice(book.price) : fullPrice;
    if (price < MIN_EBOOK_PAYMENT) fail('Giá Ebook phải từ 5.000 đ.');
    if ((published || comboEnabled) && price >= Number(book.price)) fail('Giá sách điện tử phải thấp hơn giá sách in.');
    const values = [price, published, comboEnabled, comboOverride, useDefaultPrice];
    // page_price remains in the legacy schema, but new editions do not offer individual pages.
    await db.execute(
      `INSERT INTO ebooks (book_id, full_price, page_price, published, combo_enabled, combo_price, use_default_ebook_price)
       VALUES (?, ?, 0, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE
       full_price = ?, published = ?, combo_enabled = ?, combo_price = ?, use_default_ebook_price = ?`,
      [bookId, ...values, ...values],
    );
  });
}

export async function saveAdminPage(bookId, page, content) {
  return inTransaction(async db => {
    const [[edition]] = await db.execute('SELECT book_id FROM ebooks WHERE book_id = ? FOR UPDATE', [bookId]);
    if (!edition) fail('Hãy lưu thiết lập sách điện tử trước.');
    const [[row]] = await db.execute(
      'SELECT COALESCE(MAX(page_number), 0) AS last_page FROM ebook_pages WHERE book_id = ?', [bookId],
    );
    if (page > Number(row.last_page) + 1) fail('Hãy thêm trang theo thứ tự, bắt đầu từ trang 1.');
    await db.execute(
      `INSERT INTO ebook_pages (book_id, page_number, content) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE content = ?`, [bookId, page, content, content],
    );
  });
}

export async function importAdminEbook(bookId, pages, { replace, expectedPageCount }) {
  return inTransaction(async db => {
    const [[edition]] = await db.execute('SELECT book_id FROM ebooks WHERE book_id = ? FOR UPDATE', [bookId]);
    if (!edition) fail('Hãy lưu thiết lập sách điện tử trước.');
    const [[current]] = await db.execute('SELECT COUNT(*) AS total FROM ebook_pages WHERE book_id = ?', [bookId]);
    if (Number(current.total) !== expectedPageCount) {
      fail('Số trang đã thay đổi. Hãy mở lại sách trước khi nhập EPUB.', 409);
    }
    if (Number(current.total) && !replace) fail('Hãy xác nhận thay thế nội dung Ebook hiện có.', 409);

    if (pages.length < Number(current.total)) {
      const [[bookmark]] = await db.execute(
        'SELECT MAX(page_number) AS last_page FROM ebook_progress WHERE book_id = ?', [bookId],
      );
      const [[access]] = await db.execute(
        `SELECT MAX(last_page) AS last_page FROM ebook_purchases WHERE book_id = ?
         AND status IN ('pending','paid','review')`, [bookId],
      );
      const requiredPages = Math.max(Number(bookmark.last_page), Number(access.last_page));
      if (pages.length < requiredPages) {
        fail(`File EPUB tạo được ${pages.length} trang. Cần ít nhất ${requiredPages} trang để giữ dấu trang và quyền đọc đã có.`, 409);
      }
    }

    for (let offset = 0; offset < pages.length; offset += 40) {
      const batch = pages.slice(offset, offset + 40);
      await db.execute(
        `INSERT INTO ebook_pages (book_id, page_number, content)
         VALUES ${batch.map(() => '(?, ?, ?)').join(', ')}
         ON DUPLICATE KEY UPDATE content = VALUES(content)`,
        batch.flatMap((content, index) => [bookId, offset + index + 1, content]),
      );
    }
    try {
      await db.execute('DELETE FROM ebook_pages WHERE book_id = ? AND page_number > ?', [bookId, pages.length]);
    } catch (error) {
      if (error.code === 'ER_ROW_IS_REFERENCED_2') fail('Có dấu trang đang dùng một trang sẽ bị xóa. Chọn bản EPUB có đủ trang.', 409);
      throw error;
    }
    await db.execute('UPDATE ebooks SET is_demo = 0 WHERE book_id = ?', [bookId]);
    return pages.length;
  });
}
