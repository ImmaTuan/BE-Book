import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import { fail, id } from '../validation.js';
import { paymentIp, queryVnpayTransaction } from '../services/vnpay.service.js';
import * as ebooks from '../models/ebook.model.js';
import { MAX_EBOOK_PAGE_CHARS, MAX_EBOOK_PAGES, MAX_EPUB_BYTES, readEpubPages } from '../services/ebook-epub.js';

export const publicEbooks = Router();
export const customerEbooks = Router();
export const adminEbooks = Router();

const paymentLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false });

function pageNumber(value) {
  const page = id(value);
  if (page > MAX_EBOOK_PAGES) fail('Số trang tối đa là 10.000.');
  return page;
}

const previewLimit = rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: 'draft-8', legacyHeaders: false });
publicEbooks.get('/:id/preview/:page', previewLimit, async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json({ data: await ebooks.previewPage(id(req.params.id), pageNumber(req.params.page)) });
});

publicEbooks.get('/:id', async (req, res) => {
  res.json({ data: await ebooks.getEdition(id(req.params.id)) });
});

customerEbooks.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

customerEbooks.get('/', async (req, res) => {
  res.json({ data: await ebooks.listLibrary(req.user.id) });
});

customerEbooks.get('/:id', async (req, res) => {
  const data = await ebooks.getEdition(id(req.params.id), req.user.id);
  if (!data) fail('Không tìm thấy sách điện tử.', 404);
  res.json({ data });
});

customerEbooks.put('/:id/read/:page', async (req, res) => {
  const data = await ebooks.readPage(req.user.id, id(req.params.id), pageNumber(req.params.page));
  res.json({ data });
});

customerEbooks.post('/:id/purchases', paymentLimit, async (req, res) => {
  const { mode = 'full', first_page, last_page } = req.body ?? {};
  if (mode !== 'full' || first_page != null || last_page != null) fail('Ebook chỉ bán theo cuốn.');
  const purchase = await ebooks.beginPurchase({
    userId: req.user.id, bookId: id(req.params.id), ip: paymentIp(req),
  });
  res.json({ data: { url: purchase.payment_url } });
});

customerEbooks.post('/:id/purchases/:reference/check', paymentLimit, async (req, res) => {
  const { reference } = req.params;
  if (!ebooks.isEbookReference(reference)) fail('Không tìm thấy giao dịch.', 404);
  const attempt = await ebooks.findPurchase(reference, req.user.id);
  if (!attempt || attempt.book_id !== id(req.params.id)) fail('Không tìm thấy giao dịch.', 404);
  if (attempt.status === 'pending') {
    const result = await queryVnpayTransaction(attempt, paymentIp(req));
    if (result.code === '91') await ebooks.expireMissingPurchase(attempt);
    if (result.params) {
      const response = await ebooks.settleEbookPurchase(result.params);
      if (!['00', '02'].includes(response.RspCode)) fail('Không đối chiếu được giao dịch VNPAY.', 409);
    }
  }
  const updated = await ebooks.findPurchase(reference, req.user.id);
  res.json({ data: { status: updated.status } });
});

adminEbooks.get('/:id', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json({ data: await ebooks.getAdminEdition(id(req.params.id), pageNumber(req.query.page ?? 1)) });
});

adminEbooks.put('/:id', async (req, res) => {
  const { fullPrice, published, comboEnabled = false, comboOverride = null, useDefaultPrice = false } = req.body ?? {};
  if (!Number.isInteger(fullPrice) || fullPrice < ebooks.MIN_EBOOK_PAYMENT || fullPrice > 1_000_000_000
      || typeof published !== 'boolean') fail('Giá cả cuốn phải từ 5.000 đ.');
  if (typeof useDefaultPrice !== 'boolean' || typeof comboEnabled !== 'boolean' || (comboOverride !== null
      && (!Number.isInteger(comboOverride) || comboOverride < 1 || comboOverride > 1_000_000_000))) {
    fail('Giá Combo không hợp lệ.');
  }
  await ebooks.saveAdminEdition(id(req.params.id), { fullPrice, published, comboEnabled, comboOverride, useDefaultPrice });
  res.json({ data: await ebooks.getAdminEdition(id(req.params.id), 1) });
});

adminEbooks.put('/:id/pages/:page', async (req, res) => {
  const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
  if (!content || content.length > MAX_EBOOK_PAGE_CHARS) fail('Nội dung trang phải từ 1 đến 40.000 ký tự.');
  await ebooks.saveAdminPage(id(req.params.id), pageNumber(req.params.page), content);
  res.sendStatus(204);
});

const epubLimit = rateLimit({
  windowMs: 60_000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { message: 'Bạn đã gửi quá nhiều file EPUB. Hãy thử lại sau.' },
});
const uploadEpub = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_EPUB_BYTES, files: 1, fields: 2, parts: 3, fieldSize: 12 },
  fileFilter(_req, file, done) {
    if (!/\.epub$/i.test(file.originalname)) {
      done(Object.assign(new Error('Chỉ nhận file .epub.'), { status: 400 }));
      return;
    }
    done(null, true);
  },
}).single('file');

adminEbooks.post('/:id/import-epub', epubLimit, (req, res, next) => {
  uploadEpub(req, res, error => {
    if (error?.code === 'LIMIT_FILE_SIZE') {
      return next(Object.assign(new Error('File EPUB tối đa 16 MB.'), { status: 413 }));
    }
    if (error instanceof multer.MulterError) error.status = 400;
    next(error);
  });
}, async (req, res) => {
  if (!req.file) fail('Hãy chọn file EPUB.');
  const bookId = id(req.params.id);
  const { replace, expectedPageCount } = req.body;
  if (!['true', 'false'].includes(replace) || !/^\d{1,5}$/.test(expectedPageCount)
      || Number(expectedPageCount) > MAX_EBOOK_PAGES) fail('Thiết lập nhập EPUB không hợp lệ.');
  const pages = await readEpubPages(req.file.buffer);
  const pageCount = await ebooks.importAdminEbook(bookId, pages, {
    replace: replace === 'true', expectedPageCount: Number(expectedPageCount),
  });
  res.status(201).json({ data: { page_count: pageCount } });
});
