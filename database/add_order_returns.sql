CREATE TABLE IF NOT EXISTS order_returns (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  order_item_id INT NOT NULL,
  quantity INT NOT NULL,
  resolution ENUM('exchange','refund') NOT NULL,
  reason ENUM('damaged','wrong_book','printing_defect','other') NOT NULL,
  description VARCHAR(1000) NOT NULL,
  status ENUM('pending','approved','shipped','received','completed','rejected','cancelled') NOT NULL DEFAULT 'pending',
  refund_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  return_instructions VARCHAR(1000) NULL,
  tracking_code VARCHAR(80) NULL,
  rejection_reason VARCHAR(1000) NULL,
  completion_reference VARCHAR(120) NULL,
  restocked BOOLEAN NOT NULL DEFAULT FALSE,
  evidence_type VARCHAR(20) NULL,
  evidence MEDIUMBLOB NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_returns_order (order_id, id),
  KEY idx_returns_status (status, id),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (order_item_id) REFERENCES order_items(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS order_return_evidence_chunks (
  return_id INT NOT NULL,
  chunk_index TINYINT UNSIGNED NOT NULL,
  content MEDIUMBLOB NOT NULL,
  PRIMARY KEY (return_id, chunk_index),
  FOREIGN KEY (return_id) REFERENCES order_returns(id) ON DELETE CASCADE
) ENGINE=InnoDB;
