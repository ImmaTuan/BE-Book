import { pool } from '../src/config/db.js';

try {
  const [columns] = await pool.query('SHOW COLUMNS FROM orders');
  const [indexes] = await pool.query('SHOW INDEX FROM orders');
  const changes = [];
  const user = columns.find(c => c.Field === 'user_id');
  if (user.Null === 'NO') changes.push('MODIFY user_id ' + user.Type + ' NULL');
  if (!columns.some(c => c.Field === 'guest_email')) changes.push('ADD guest_email VARCHAR(254) NULL');
  if (!columns.some(c => c.Field === 'guest_key_hash')) changes.push('ADD guest_key_hash BINARY(32) NULL');
  if (!indexes.some(i => i.Key_name === 'idx_guest_phone'))
    changes.push('ADD INDEX idx_guest_phone (recipient_phone, guest_key_hash, user_id)');
  if (changes.length) await pool.query('ALTER TABLE orders ' + changes.join(', '));
  console.log('Guest checkout schema ready.');
} finally {
  await pool.end();
}
