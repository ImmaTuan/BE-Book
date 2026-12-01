import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { app } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { checkReturnTransition, refundForQuantity } from '../src/order-return-policy.js';

test('partial refunds use the final item price, allocated voucher and whole đồng', () => {
  const item = { unit_price: '1000.25', original_unit_price: '1200', order_discount_amount: '100.50', quantity: 3 };
  assert.deepEqual([0, 1, 2].map(returned => refundForQuantity(item, returned, 1)), [966, 967, 967]);
  assert.equal(refundForQuantity(item, 0, 3), 2900);
});

test('return transitions separate customer and admin and cannot repeat inventory actions', () => {
  assert.doesNotThrow(() => checkReturnTransition('customer', 'approved', 'shipped'));
  assert.doesNotThrow(() => checkReturnTransition('admin', 'shipped', 'received'));
  for (const [role, from, to] of [
    ['customer', 'pending', 'approved'], ['admin', 'pending', 'completed'],
    ['admin', 'received', 'received'], ['admin', 'completed', 'completed'],
  ]) {
    assert.throws(() => checkReturnTransition(role, from, to), { status: 409 });
  }
});

test('real MySQL return workflow with isolated fixtures and rollback', {
  skip: process.env.RUN_ORDER_RETURN_MYSQL_TEST !== '1',
}, async t => {
  const db = await pool.getConnection();
  await db.beginTransaction();
  const savedExecute = pool.execute;
  const savedConnection = pool.getConnection;
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'order-return-integration-test-key-at-least-32';
  pool.execute = db.execute.bind(db);
  pool.getConnection = async () => ({
    execute: db.execute.bind(db),
    beginTransaction: () => db.query('SAVEPOINT return_inner'),
    commit: () => db.query('RELEASE SAVEPOINT return_inner'),
    rollback: () => db.query('ROLLBACK TO SAVEPOINT return_inner'),
    release() {},
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    pool.execute = savedExecute;
    pool.getConnection = savedConnection;
    await db.rollback();
    db.release();
    await pool.end();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });
  await new Promise(resolve => server.once('listening', resolve));
  const tag = randomUUID().slice(0, 8);
  const [category] = await db.execute('INSERT INTO categories (name) VALUES (?)', [`TEST-RETURN-${tag}`]);
  const [book] = await db.execute(
    'INSERT INTO books (category_id,title,price,stock_quantity,weight_grams,is_active) VALUES (?,?,50000,10,300,0)',
    [category.insertId, `TEST-RETURN-${tag}`],
  );
  async function makeUser(role, suffix) {
    return (await db.execute(
      'INSERT INTO users (full_name,email,password_hash,role,is_active) VALUES (?,?,?,?,1)',
      ['Return fixture', `return-${tag}-${suffix}@example.test`, 'test-only', role],
    ))[0].insertId;
  }
  const admin = await makeUser('admin', 1);
  const customer = await makeUser('customer', 2);
  const other = await makeUser('customer', 3);
  const [order] = await db.execute(
    `INSERT INTO orders (user_id,order_code,recipient_name,recipient_phone,shipping_address,
      subtotal,shipping_fee,total_amount,status,payment_method,payment_status,ghn_shop_id,to_district_id,to_ward_code,
      package_weight_grams,package_length_cm,package_width_cm,package_height_cm,service_type_id,payment_type_id,
      cod_amount,insurance_value,ghn_to_ward_name,ghn_to_province_name)
      VALUES (?,?,'Fixture','0000000000','Fixture',150000,0,149000,'shipped','vnpay','paid',0,0,'',300,1,1,1,0,0,0,0,'','')`,
    [customer, `TEST-RETURN-${tag}`],
  );
  await db.execute("UPDATE orders SET ghn_status='delivered' WHERE id=?", [order.insertId]);
  await db.execute("INSERT INTO order_events (order_id,event_type,source,to_status) VALUES (?,'shipping_status','ghn','delivered')", [order.insertId]);
  async function makeItem(format, quantity) {
    return (await db.execute(
      'INSERT INTO order_items (order_id,book_id,book_title,unit_price,quantity,weight_grams,book_format,order_discount_amount) VALUES (?,?,?,?,?,300,?,1000)',
      [order.insertId, book.insertId, 'Fixture', 50000, quantity, format],
    ))[0].insertId;
  }
  const paper = await makeItem('paper', 3);
  const combo = await makeItem('combo', 1);
  await makeItem('ebook', 1);
  const own = `/orders/${order.insertId}/returns`;
  const queue = '/admin/order-returns';
  const token = user => jwt.sign({}, process.env.JWT_SECRET, {
    subject: String(user), expiresIn: '5m', issuer: 'book-backend', audience: 'book-app',
  });
  async function call(path, user, method = 'GET', body) {
    const form = body instanceof FormData;
    return fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, body: form ? body : body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `Bearer ${token(user)}`, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
    });
  }
  async function expect(path, user, status, method, body) {
    const response = await call(path, user, method, body);
    if (response.status !== status) assert.fail(`Expected ${status} for ${path}, got ${response.status} ${await response.text()}`);
    return response;
  }
  const request = { item_id: paper, quantity: 1, reason: 'damaged', resolution: 'refund', description: 'Fixture' };
  const form = new FormData();
  for (const [key, value] of Object.entries(request)) form.append(key, String(value));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9a8AAAAASUVORK5CYII=', 'base64');
  // Exercise uploads that exceed a single 1 MB database packet.
  const largeEvidence = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024 - png.length, 123)]);
  form.append('evidence', new Blob([largeEvidence], { type: 'image/png' }), 'fixture.png');
  assert.deepEqual((await (await expect(own, customer, 200)).json()).data.items.map(item => item.id), [paper, combo]);
  await expect(own, other, 404);
  await expect(queue, customer, 403);
  await expect(own, customer, 409, 'POST', { ...request, item_id: combo });
  const { data } = await (await expect(own, customer, 201, 'POST', form)).json();
  const detail = `${own}/${data.id}`;
  const administer = `${queue}/${data.id}`;
  const { data: openRequests } = await (await expect(queue, admin, 200)).json();
  assert.ok(openRequests.some(row => row.id === data.id && row.status === 'pending'));
  await expect(own, customer, 409, 'POST', request);
  await expect(detail + '/evidence', other, 404);
  const image = await expect(administer + '/evidence', admin, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await image.arrayBuffer()).equals(largeEvidence));
  await expect(administer, admin, 409, 'PATCH', { status: 'completed', note: 'OUT-001' });
  await expect(administer, admin, 204, 'PATCH', { status: 'approved', note: 'Return fixture address' });
  await expect(detail, customer, 204, 'PATCH', { status: 'shipped', note: 'BACK-001' });
  await expect(administer, admin, 204, 'PATCH', { status: 'received', restock: true });
  await expect(administer, admin, 409, 'PATCH', { status: 'received', restock: true });
  await expect(administer, admin, 204, 'PATCH', { status: 'completed', note: 'REFUND-001' });
  const refund = (await (await expect(own, customer, 200)).json()).data.requests[0];
  assert.equal(Number(refund.refund_amount), 49666);
  assert.equal(refund.completion_reference, 'REFUND-001');
  const { data: allRequests } = await (await expect(queue + '?scope=all', admin, 200)).json();
  assert.ok(allRequests.some(row => row.id === data.id && row.status === 'completed'));
  const replacement = await (await expect(own, customer, 201, 'POST', { ...request, item_id: combo, resolution: 'exchange' })).json();
  const replacementAdmin = `${queue}/${replacement.data.id}`;
  await expect(replacementAdmin, admin, 204, 'PATCH', { status: 'approved', note: 'Return fixture address' });
  await expect(replacementAdmin, admin, 204, 'PATCH', { status: 'received' });
  await expect(replacementAdmin, admin, 204, 'PATCH', { status: 'completed', note: 'EXCHANGE-001' });
  const [[stock]] = await db.execute('SELECT stock_quantity FROM books WHERE id=?', [book.insertId]);
  assert.equal(stock.stock_quantity, 10);
  await db.execute('UPDATE order_events SET created_at = DATE_SUB(NOW(), INTERVAL 16 DAY) WHERE order_id=? AND to_status=?', [order.insertId, 'delivered']);
  await expect(own, customer, 409, 'POST', request);
});
