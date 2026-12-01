import { readFile } from 'node:fs/promises';
import { pool } from '../src/config/db.js';

try {
  const sql = await readFile(new URL('../database/add_order_returns.sql', import.meta.url), 'utf8');
  for (const statement of sql.split(';').map(part => part.trim()).filter(Boolean)) {
    await pool.query(statement);
  }
  console.log('Order returns and evidence tables are ready');
} finally {
  await pool.end();
}
