import { pool } from '../src/config/db.js';

const columns = [
  ['ebooks', 'use_default_ebook_price', 'BOOLEAN NOT NULL DEFAULT FALSE'],
  ['ebooks', 'combo_enabled', 'BOOLEAN NOT NULL DEFAULT FALSE'],
  ['ebooks', 'combo_price', 'INT UNSIGNED NULL'],
  ['ebooks', 'is_demo', 'BOOLEAN NOT NULL DEFAULT FALSE'],
  ['order_items', 'book_format', "ENUM('paper','ebook','combo') NOT NULL DEFAULT 'paper'"],
  ['order_items', 'ebook_is_demo', 'BOOLEAN NULL DEFAULT NULL'],
  ['order_items', 'shipping_unit_price', 'DECIMAL(15,2) NULL'],
];

const moneyColumns = {
  orders: {
    subtotal: '', shipping_fee: '', total_amount: '',
    discount_amount: ' DEFAULT 0', cod_amount: ' DEFAULT 0', insurance_value: ' DEFAULT 0',
  },
  order_items: { unit_price: '' },
};

try {
  for (const [table, column, definition] of columns) {
    const [[existing]] = await pool.execute(
      `SELECT COUNT(*) AS present FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, column],
    );
    if (!Number(existing.present)) await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  }
  await pool.execute(`UPDATE order_items i JOIN ebooks e ON e.book_id = i.book_id
    SET i.ebook_is_demo = e.is_demo WHERE i.book_format IN ('ebook','combo') AND i.ebook_is_demo IS NULL`);
  for (const [table, definitions] of Object.entries(moneyColumns)) {
    const [existing] = await pool.execute(
      `SELECT COLUMN_NAME AS column_name, DATA_TYPE AS data_type FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table],
    );
    const types = new Map(existing.map(row => [row.column_name, row.data_type]));
    const conversions = Object.entries(definitions)
      .filter(([column]) => ['float', 'double'].includes(types.get(column)))
      .map(([column, defaultValue]) => `MODIFY COLUMN \`${column}\` DECIMAL(15,2) NOT NULL${defaultValue}`);
    if (conversions.length) await pool.query(`ALTER TABLE \`${table}\` ${conversions.join(', ')}`);
  }
  console.log('Book format columns are ready');
} finally {
  await pool.end();
}
