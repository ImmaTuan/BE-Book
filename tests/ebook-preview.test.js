import test from 'node:test';
import assert from 'node:assert/strict';
import { previewPages, previewPage } from '../src/models/ebook.model.js';
import { pool } from '../src/config/db.js';

test('preview is capped and never includes the whole book', () => {
  assert.deepEqual([0, 1, 2, 3, 10, 21, 100, 300, 10000].map(previewPages),
    [0, 0, 1, 2, 2, 3, 10, 20, 20]);
});

test('public reading checks current availability and bounds before fetching page text', async t => {
  const edition = { is_active: 1, published: 1, page_count: 10, price: 50000, full_price: 25000 };
  let reads = 0;
  t.mock.method(pool, 'getConnection', async () => ({
    beginTransaction() {}, commit() {}, rollback() {}, release() {},
    async execute(sql, values) {
      if (sql.includes('FROM ebooks e')) return [[edition]];
      assert.match(sql, /^SELECT page_number, content FROM ebook_pages/);
      reads++;
      return [[{ page_number: values[1], content: 'Example' }]];
    },
  }));
  assert.equal((await previewPage(1, 2)).content, 'Example');
  await assert.rejects(previewPage(1, 3), { status: 403 });
  edition.published = 0;
  await assert.rejects(previewPage(1, 1), { status: 404 });
  edition.combo_enabled = 1;
  assert.equal((await previewPage(1, 1)).page_number, 1);
  edition.is_active = 0;
  await assert.rejects(previewPage(1, 1), { status: 404 });
  assert.equal(reads, 2);
});
