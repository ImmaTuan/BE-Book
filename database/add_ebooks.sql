CREATE TABLE IF NOT EXISTS ebooks (
  book_id INT NOT NULL PRIMARY KEY,
  full_price INT UNSIGNED NOT NULL,
  page_price INT UNSIGNED NOT NULL,
  published BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT fk_ebook_book FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS ebook_pages (
  book_id INT NOT NULL,
  page_number INT UNSIGNED NOT NULL,
  content MEDIUMTEXT NOT NULL,
  PRIMARY KEY (book_id, page_number),
  CONSTRAINT fk_ebook_page FOREIGN KEY (book_id) REFERENCES ebooks(book_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS ebook_purchases (
  reference VARCHAR(40) PRIMARY KEY,
  user_id INT NOT NULL,
  book_id INT NOT NULL,
  first_page INT UNSIGNED NULL,
  last_page INT UNSIGNED NULL,
  amount INT UNSIGNED NOT NULL,
  payment_url TEXT NOT NULL,
  create_date CHAR(14) NOT NULL,
  expires_at_ms BIGINT UNSIGNED NOT NULL,
  status ENUM('pending','paid','failed','expired','review') NOT NULL DEFAULT 'pending',
  transaction_no VARCHAR(15) NULL UNIQUE,
  KEY ix_ebook_purchases_owner (user_id, book_id, status),
  CONSTRAINT fk_ebook_purchase_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_ebook_purchase_book FOREIGN KEY (book_id) REFERENCES ebooks(book_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS ebook_progress (
  user_id INT NOT NULL,
  book_id INT NOT NULL,
  page_number INT UNSIGNED NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, book_id),
  CONSTRAINT fk_ebook_progress_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_ebook_progress_page FOREIGN KEY (book_id, page_number) REFERENCES ebook_pages(book_id, page_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
