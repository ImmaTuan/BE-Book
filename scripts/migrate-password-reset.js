import { readFile } from 'node:fs/promises';
import { pool } from '../src/config/db.js';

try {
  const [[column]] = await pool.execute(
    "SELECT 1 AS present FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='auth_version'",
  );
  if (!column) await pool.query('ALTER TABLE users ADD COLUMN auth_version INT UNSIGNED NOT NULL DEFAULT 0');
  await pool.query(await readFile(new URL('../database/add_password_reset.sql', import.meta.url), 'utf8'));
  console.log('Password reset schema is ready');
} finally {
  await pool.end();
}
