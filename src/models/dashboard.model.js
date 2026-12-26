import { pool } from '../config/db.js';
import { dashboardSeries } from '../dashboard-periods.js';
import { paidOrders } from '../order-payment.js';

const paidDate = 'COALESCE(o.paid_at, o.created_at)';
const normalize = row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value || 0)]));

async function customerStats(db, range) {
  // Group after summing quantities per order so multiple titles never multiply the payment.
  const [rows] = await db.execute(
    `WITH purchases AS (
       SELECT o.user_id, IF(o.user_id IS NULL, o.recipient_phone, NULL) AS guest_phone,
              o.guest_email, o.total_amount, ${paidDate} AS purchased_at,
              (SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id = o.id) AS units,
              ROW_NUMBER() OVER (
                PARTITION BY o.user_id, IF(o.user_id IS NULL, o.recipient_phone, NULL)
                ORDER BY (o.guest_email IS NULL), ${paidDate} DESC, o.id DESC
              ) AS contact_rank
       FROM orders o WHERE ${paidOrders} AND ${paidDate} >= ? AND ${paidDate} < ?
     ), buyers AS (
       SELECT user_id, guest_phone, MAX(CASE WHEN contact_rank = 1 THEN guest_email END) AS guest_email,
              COUNT(*) AS orders, SUM(units) AS units, SUM(total_amount) AS spent,
              DATE_FORMAT(MAX(purchased_at), '%Y-%m-%d %H:%i:%s') AS last_purchase
       FROM purchases GROUP BY user_id, guest_phone
     )
     SELECT b.user_id, COALESCE(NULLIF(p.full_name, ''), u.full_name) AS name,
            COALESCE(b.guest_phone, NULLIF(p.phone, ''), u.phone) AS phone,
            IF(b.user_id IS NULL, b.guest_email, u.email) AS email,
            b.orders, b.units, b.spent, b.last_purchase
     FROM buyers b LEFT JOIN users u ON u.id = b.user_id
     LEFT JOIN profiles p ON p.user_id = b.user_id
     ORDER BY b.orders DESC, b.spent DESC, b.last_purchase DESC, b.user_id, b.guest_phone`,
    [range.from, range.toExclusive],
  );
  return rows.map(row => ({
    ...row, orders: Number(row.orders), units: Number(row.units), spent: Number(row.spent),
    last_purchase: row.last_purchase.replace(' ', 'T') + '+07:00',
  }));
}

export async function getDashboard(range) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const [[inventory]] = await db.execute(
      `SELECT COUNT(*) AS total_products,
        COALESCE(SUM(is_active = 1), 0) AS active_products,
        COALESCE(SUM(is_active = 0), 0) AS hidden_products,
        COALESCE(SUM(stock_quantity), 0) AS stock_units,
        COALESCE(SUM(is_active = 1 AND stock_quantity = 0), 0) AS out_of_stock,
        COALESCE(SUM(is_active = 1 AND stock_quantity BETWEEN 1 AND 5), 0) AS low_stock,
        COALESCE(ROUND(SUM(price * stock_quantity), 2), 0) AS inventory_value
       FROM books`,
    );
    const [daily] = await db.execute(
      `SELECT DATE_FORMAT(${paidDate}, '%Y-%m-%d') AS day, COUNT(*) AS orders,
        COALESCE(SUM(q.units), 0) AS units,
        COALESCE(ROUND(SUM(o.total_amount), 2), 0) AS gross_revenue,
        COALESCE(ROUND(SUM(o.shipping_fee), 2), 0) AS shipping_fee,
        COALESCE(ROUND(SUM(o.total_amount - o.shipping_fee), 2), 0) AS net_revenue,
        SUM(o.paid_at IS NULL) AS legacy_paid_orders
       FROM orders o
       LEFT JOIN (SELECT order_id, SUM(quantity) AS units FROM order_items GROUP BY order_id) q ON q.order_id = o.id
       WHERE ${paidOrders} AND ${paidDate} >= ? AND ${paidDate} < ?
       GROUP BY day ORDER BY day`,
      [range.from, range.toExclusive],
    );
    const [[lifetime]] = await db.execute(
      `SELECT COUNT(*) AS orders,
        COALESCE(ROUND(SUM(o.total_amount), 2), 0) AS gross_revenue,
        COALESCE(ROUND(SUM(o.shipping_fee), 2), 0) AS shipping_fee,
        COALESCE(ROUND(SUM(o.total_amount - o.shipping_fee), 2), 0) AS net_revenue,
        COALESCE(SUM(o.paid_at IS NULL), 0) AS legacy_paid_orders
       FROM orders o WHERE ${paidOrders}`,
    );
    const [statuses] = await db.execute(
      'SELECT status, COUNT(*) AS count FROM orders WHERE created_at >= ? AND created_at < ? GROUP BY status',
      [range.from, range.toExclusive],
    );
    const [topProducts] = await db.execute(
      `SELECT oi.book_id, MAX(oi.book_title) AS title, SUM(oi.quantity) AS units, COUNT(DISTINCT o.id) AS orders
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE ${paidOrders} AND ${paidDate} >= ? AND ${paidDate} < ?
       GROUP BY oi.book_id ORDER BY units DESC, oi.book_id LIMIT 5`,
      [range.from, range.toExclusive],
    );
    const [recentPayments] = await db.execute(
      `SELECT o.id, o.order_code, o.payment_method, o.status, o.total_amount, o.shipping_fee,
         DATE_FORMAT(${paidDate}, '%Y-%m-%d %H:%i:%s') AS paid_date
       FROM orders o WHERE ${paidOrders} AND ${paidDate} >= ? AND ${paidDate} < ?
       ORDER BY ${paidDate} DESC, o.id DESC LIMIT 5`,
      [range.from, range.toExclusive],
    );
    const customers = await customerStats(db, range);
    await db.commit();
    const series = dashboardSeries(daily, range);
    const summary = normalize({ orders: 0, units: 0, gross_revenue: 0, shipping_fee: 0, net_revenue: 0, legacy_paid_orders: 0 });
    for (const row of series) for (const key of Object.keys(summary)) summary[key] += row[key];
    for (const key of Object.keys(summary)) summary[key] = Math.round(summary[key] * 100) / 100;
    return {
      range: { period: range.period, from: range.from, to: range.to },
      inventory: normalize(inventory), summary, lifetime: normalize(lifetime), series, customers,
      order_statuses: statuses.map(row => ({ status: row.status, count: Number(row.count) })),
      top_products: topProducts.map(row => ({ ...row, units: Number(row.units), orders: Number(row.orders) })),
      recent_payments: recentPayments.map(row => ({ ...row, total_amount: Number(row.total_amount), shipping_fee: Number(row.shipping_fee), paid_at: row.paid_date.replace(' ', 'T') + '+07:00' })),
      generated_at: new Date().toISOString(),
    };
  } catch (error) { await db.rollback(); throw error; } finally { db.release(); }
}
