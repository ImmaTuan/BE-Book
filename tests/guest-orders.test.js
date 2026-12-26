import test from 'node:test';
import assert from 'node:assert/strict';
import { guestInput, guestPhone } from '../src/routes/guest-order.routes.js';
import { pool } from '../src/config/db.js';
import { app } from '../src/app.js';

const body = {
  guest_key: 'a'.repeat(64), recipient_phone: '+84 912 345 678',
  shipping_address: '12 Đường A', to_province_name: 'Hà Nội', to_ward_name: 'Ba Đình',
  items: [{ book_id: 1, quantity: 1 }], payment_method: 'cod',
};

test('guest checkout normalizes phone and accepts optional email', () => {
  assert.equal(guestInput(body).recipient_phone, '0912345678');
  assert.equal(guestPhone('0912.345.678'), '0912345678');
  assert.equal(guestInput(body).guest_email, null);
  assert.equal(guestInput({ ...body, guest_email: 'guest@example.org' }).guest_email, 'guest@example.org');
});

test('guest checkout rejects digital products, coupons, invalid contact and missing address', () => {
  for (const change of [
    { guest_key: '' }, { user_id: 1 }, { recipient_phone: '123' }, { guest_email: 'bad' },
    { shipping_address: ' ' }, { to_ward_name: '' }, { to_province_name: '' },
    { is_new_to_address: false }, { order_promotion_code: 'VIP' },
    ...['ebook', 'combo'].map(book_format => ({ items: [{ book_id: 1, quantity: 1, book_format }] })),
  ]) assert.throws(() => guestInput({ ...body, ...change }), { status: 400 });
});

test('guest COD order, inventory and private repeat count (rolled back)', {
  skip: process.env.RUN_GUEST_MYSQL_TEST !== '1',
}, async t => {
  const db = await pool.getConnection();
  const original = { execute: pool.execute, getConnection: pool.getConnection };
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    Object.assign(pool, original);
    await db.rollback();
    db.release();
    await pool.end();
  });
  process.env.GHN_TOKEN = process.env.GHN_SHOP_ID = '';
  await db.beginTransaction();
  pool.execute = db.execute.bind(db);
  pool.getConnection = async () => ({ execute: pool.execute, beginTransaction() {}, commit() {}, rollback() {}, release() {} });
  const [[book]] = await db.execute('SELECT id, stock_quantity FROM books WHERE is_active=1 AND stock_quantity>0 LIMIT 1 FOR UPDATE');
  const input = { ...body, items: [{ book_id: book.id, quantity: 1 }] };
  const post = async (path, data, expected = 200) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/guest-orders' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const json = await response.json();
    assert.equal(response.status, expected, json.message);
    return json.data;
  };
  const quote = await post('/quote', { items: input.items });
  assert.deepEqual(quote.order_promotions, []);
  const before = await post('/count', input);
  const order = await post('', input, 201);
  const [[saved]] = await db.execute('SELECT user_id, recipient_phone,total_amount FROM orders WHERE id=?', [order.id]);
  assert.equal(saved.user_id, null);
  assert.equal(saved.recipient_phone, '0912345678');
  assert.equal(Number(saved.total_amount), quote.total_amount);
  const [[stock]] = await db.execute('SELECT stock_quantity FROM books WHERE id=?', [book.id]);
  assert.equal(stock.stock_quantity, book.stock_quantity - 1);
  assert.equal((await post('/count', { ...input, recipient_phone: '0912345678' })).count, before.count + 1);
  assert.equal((await post('/count', { ...input, guest_key: 'b'.repeat(64) })).count, 0);
  await post('/' + order.id + '/status', { guest_key: 'b'.repeat(64) }, 404);
  assert.equal((await post('/' + order.id + '/status', input)).order_code, order.order_code);
});
