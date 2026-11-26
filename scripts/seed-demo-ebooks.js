import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pool } from '../src/config/db.js';
import { demoEbookPaymentsEnabled, suggestedEbookPrice } from '../src/book-formats.js';

const sourceCommit = 'e1e67093ff6ce0a3e4fe85946efb5e215e559577';
const names = ['An', 'Bình', 'Chi', 'Duy', 'Hạ', 'Khánh', 'Linh', 'Mai', 'Nam', 'Vy'];
const places = ['bến sông', 'ga xép', 'ngõ ven đồi', 'làng chài', 'chợ cũ', 'xóm trồng hoa', 'bãi bồi'];
const colors = ['xanh rêu', 'nâu đất', 'xanh lam', 'vàng nhạt', 'tím than', 'đỏ gạch'];

function originalBooks() {
  const dump = execFileSync('git', ['show', `${sourceCommit}:database/cua_hang_sach.sql`], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  const originals = new Map();
  for (const line of dump.split(/\r?\n/)) {
    const id = line.match(/^\((\d+), \d+,/);
    const cover = line.match(/'(https:\/\/books\.toscrape\.com\/media\/[^']+)'/);
    const created = line.match(/'(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})', \d+\)[,;]$/);
    if (id && cover && created) originals.set(Number(id[1]), { cover: cover[1], created: created[1] });
  }
  if (originals.size !== 200) throw new Error('The original catalog could not be identified. No books were changed.');
  return originals;
}

function demoPages(book) {
  const name = names[(book.id - 1) % names.length];
  const place = places[Math.floor((book.id - 1) / names.length) % places.length];
  const color = colors[Math.floor((book.id - 1) / (names.length * places.length))];
  const scenes = [
    ['Cuốn sổ bên cửa sổ', `Mưa vừa dứt khi ${name} đến thư viện nhỏ gần ${place}. Trên bậu cửa sổ có một cuốn sổ bìa ${color}, được chặn bằng viên đá nhẵn. Trang đầu chỉ ghi một câu: nếu tìm thấy cuốn sổ, hãy viết lại một điều bạn từng bỏ qua trên đường về.`],
    ['Tấm vé trong kẽ giấy', `Khi lật cuốn sổ, ${name} thấy một tấm vé xe cũ kẹp giữa hai trang. Vé không ghi điểm đến, chỉ có giờ xuất phát và một hình vẽ ba chiếc ghế. Nhìn ra cửa, ${name} chợt nhớ đến hàng ghế bỏ trống cạnh tiệm sửa xe ở đầu ngõ.`],
    ['Ba chiếc ghế', `Chiếc ghế đầu tiên kê lệch hẳn xuống mép vỉa hè. Chiếc thứ hai có một vệt sơn mới. Ở chiếc còn lại, ${name} nhặt được một mảnh giấy nhắc mang theo bút chì. Từ trong tiệm, tiếng bánh xe quay thử vẫn đều đều, chẳng ai để ý người vừa dừng lại.`],
    ['Bản đồ nét chì', `Người thợ đưa cho ${name} một cây bút ngắn, bảo thử đặt ngang ruột bút và tô nhẹ lên mặt sau tấm vé. Những vết hằn hiện ra thành một bản đồ nhỏ. Bản đồ đánh dấu giếng nước cũ, nơi trẻ con vẫn rủ nhau sang chơi mỗi khi phố mất điện.`],
    ['Một tiếng gõ', `Ở cạnh giếng, ${name} nghe hai tiếng gõ đều từ phía hàng rào. Một người đang đóng lại cánh cổng xô lệch sau trận mưa. Họ kể rằng năm nào cũng có ai đó để lại một cuốn sổ, rồi đủ người đi qua để biến nó thành câu chuyện của cả khu phố.`],
    ['Mẩu chuyện đầu tiên', `${name} ngồi dưới mái hiên và viết về hàng ghế. Một người đi chợ ghé nhìn, nhận ra vệt sơn còn mới do họ quét hôm qua. Họ kể chiếc ghế được sửa để người chờ xe có chỗ tránh mưa. ${name} chừa nửa trang cho người đó viết tiếp.`],
    ['Trời lại mưa', `Mưa trở lại đúng lúc ${name} định mang cuốn sổ về thư viện. Một đứa trẻ chạy sang trả chiếc ô mượn từ tuần trước. Hai người đi chung một đoạn đường. Đến chỗ rẽ, đứa trẻ nhờ ghi vào sổ rằng chiếc ô ấy đã che được cả ba người trong một lần đi chợ.`],
    ['Ngọn đèn trong thư viện', `Thư viện sắp đóng cửa. Người trông thư viện hạ thấp ngọn đèn bàn để ${name} đọc lại những dòng chữ mới. Mỗi người nhớ một chi tiết khác nhau về cùng một con đường. ${name} quyết định để nguyên cả những chỗ kể trùng, vì chúng giúp nhận ra ai đã nhìn thấy điều gì.`],
    ['Chỗ cho người đến sau', `Trước khi rời đi, ${name} gấp một tờ giấy mỏng làm dấu trang. Trên đó có tên con đường, ngày có mưa và một lời mời ngắn. Tấm vé cũ trở lại giữa hai trang, lần này kèm thêm một chiếc vé mới để người tiếp theo thử tìm đường.`],
    ['Buổi sáng hôm sau', `Ngày hôm sau, cuốn sổ vắng khỏi bậu cửa. ${name} nhìn thấy một người lạ đang giở nó trên chiếc ghế vừa sơn. Họ ngẩng lên hỏi nên bắt đầu từ đâu. ${name} chỉ vào chỗ trống ở cuối trang, rồi đi tiếp qua ${place} khi trời còn mát.`],
  ];
  return scenes.map(([heading, story], index) =>
    `BẢN ĐỌC DEMO • ${index + 1}/10\n${book.title}\nNội dung giả lập cho Nhà sách Mộc. Không phải văn bản của tác phẩm gốc.\n\n${heading}\n\n${story}`,
  );
}

try {
  const host = process.env.DB_HOST || '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) || !demoEbookPaymentsEnabled()) {
    throw new Error('Demo seeding requires a local database and VNPAY sandbox.');
  }
  const originals = originalBooks();
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const [books] = await db.execute(
      `SELECT id, title, price, cover_url, created_at FROM books
       WHERE id IN (${[...originals].map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, [...originals.keys()],
    );
    const matched = books.filter(book => {
      const source = originals.get(book.id);
      return source.cover === book.cover_url && source.created === book.created_at;
    });
    let seeded = 0;
    let retained = 0;
    for (const book of matched) {
      const [[edition]] = await db.execute('SELECT book_id FROM ebooks WHERE book_id = ? FOR UPDATE', [book.id]);
      const [[existingPage]] = await db.execute('SELECT page_number FROM ebook_pages WHERE book_id = ? LIMIT 1', [book.id]);
      if (existingPage) { retained++; continue; }
      if (edition) {
        await db.execute('UPDATE ebooks SET is_demo = 1 WHERE book_id = ?', [book.id]);
      } else {
        await db.execute(
          'INSERT INTO ebooks (book_id, full_price, page_price, use_default_ebook_price, is_demo) VALUES (?, ?, 0, 1, 1)',
          [book.id, suggestedEbookPrice(book.price)],
        );
      }
      const pages = demoPages(book);
      await db.execute(
        `INSERT INTO ebook_pages (book_id, page_number, content) VALUES ${pages.map(() => '(?, ?, ?)').join(', ')}`,
        pages.flatMap((content, index) => [book.id, index + 1, content]),
      );
      seeded++;
    }
    await db.commit();
    console.log(JSON.stringify({ original: originals.size, matched: matched.length, seeded, pages: seeded * 10, retained }));
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
} finally {
  await pool.end();
}
