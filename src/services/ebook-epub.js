import { posix } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import { parse } from 'parse5';
import yauzl from 'yauzl';
import { fail } from '../validation.js';

export const MAX_EPUB_BYTES = 16 * 1024 * 1024;
export const MAX_EBOOK_PAGES = 10000;
export const MAX_EBOOK_PAGE_CHARS = 40000;
const PAGE_TARGET = 6000;
const MAX_RESOURCE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_RESOURCES_BYTES = 24 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 5000;

function indexArchive(zip) {
  return new Promise((resolve, reject) => {
    const entries = new Map();
    zip.once('error', reject);
    zip.once('end', () => resolve(entries));
    zip.on('entry', entry => {
      if (!entry.fileName.endsWith('/')) {
        if (entries.has(entry.fileName)) {
          reject(new Error('Duplicate EPUB resource'));
          return;
        }
        entries.set(entry.fileName, entry);
      }
      zip.readEntry();
    });
    zip.readEntry();
  });
}

async function readText(zip, entries, name, budget) {
  const entry = entries.get(name);
  if (!entry) fail('File EPUB thiếu tài liệu trong thứ tự đọc.');
  budget.bytes += entry.uncompressedSize;
  if (entry.uncompressedSize > MAX_RESOURCE_BYTES || budget.bytes > MAX_TEXT_RESOURCES_BYTES) {
    fail('Nội dung văn bản giải nén của EPUB vượt giới hạn.', 413);
  }
  if (entry.generalPurposeBitFlag & 1) fail('File EPUB có nội dung được mã hóa.');
  const stream = await zip.openReadStreamPromise(entry);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_RESOURCE_BYTES) fail('Nội dung văn bản giải nén của EPUB vượt giới hạn.', 413);
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

function parseXml(text) {
  if (/<!DOCTYPE/i.test(text)) fail('Tệp cấu hình EPUB chứa khai báo XML chưa được hỗ trợ.');
  return new DOMParser({
    onError(level, message) {
      if (level !== 'warning') throw new Error(message);
    },
  }).parseFromString(text, 'application/xml');
}

const childrenNamed = (node, name) =>
  Array.from(node?.childNodes ?? []).filter(child => child.nodeType === 1 && child.localName === name);

function archivePath(base, reference) {
  const relative = decodeURIComponent(reference.split(/[?#]/, 1)[0]);
  if (!relative || relative.startsWith('/') || /[:\\\u0000]/.test(relative)) {
    fail('EPUB chứa đường dẫn tài liệu không hợp lệ.');
  }
  const path = posix.normalize(posix.join(base, relative));
  if (path === '..' || path.startsWith('../')) fail('EPUB chứa đường dẫn tài liệu không hợp lệ.');
  return path;
}

const paragraphs = new Set(['address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt', 'figcaption',
  'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'p', 'pre', 'section', 'table', 'tr']);
const omitted = new Set(['script', 'style', 'template', 'svg', 'nav', 'noscript', 'audio', 'video', 'iframe', 'object']);

function extractChapterSections(markup) {
  const html = parse(markup).childNodes.find(node => node.tagName === 'html');
  const body = html?.childNodes.find(node => node.tagName === 'body');
  const stack = body ? [body] : [];
  const output = [];
  const sections = [];
  function finishSection() {
    const text = output.join('').replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n').trim();
    if (text) sections.push(text);
    output.length = 0;
  }
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === 'string') { output.push(node); continue; }
    if (node.nodeName === '#text') { output.push(node.value.replace(/\s+/g, ' ')); continue; }
    const explicitPageBreak = node.attrs?.some(({ name, value }) =>
      (name === 'epub:type' && value.split(/\s+/).includes('pagebreak'))
      || (name === 'role' && value.split(/\s+/).includes('doc-pagebreak')),
    );
    if (explicitPageBreak) { finishSection(); continue; }
    if (omitted.has(node.tagName) || node.attrs?.some(attr => attr.name === 'hidden')) continue;
    if (node.tagName === 'br' || node.tagName === 'hr') { output.push('\n'); continue; }
    const block = paragraphs.has(node.tagName);
    if (block) { output.push('\n\n'); stack.push('\n\n'); }
    if (node.tagName === 'li') output.push('• ');
    if (node.tagName === 'td' || node.tagName === 'th') output.push(' ');
    const children = node.childNodes ?? [];
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
  finishSection();
  return sections;
}

function appendChapterPages(pages, text) {
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + PAGE_TARGET, text.length);
    if (end < text.length) {
      const min = start + PAGE_TARGET / 2;
      const paragraph = text.lastIndexOf('\n\n', end);
      const space = text.lastIndexOf(' ', end);
      if (paragraph > min) end = paragraph;
      else if (space > min) end = space;
      else if (/^[\uDC00-\uDFFF]$/.test(text[end])) end--;
    }
    const page = text.slice(start, end).trim();
    if (page) pages.push(page);
    if (pages.length > MAX_EBOOK_PAGES) fail('Ebook vượt quá 10.000 trang.', 413);
    start = end;
  }
}

function readingDocuments(packageDoc) {
  const root = packageDoc.documentElement;
  const [manifest] = childrenNamed(root, 'manifest');
  const [spine] = childrenNamed(root, 'spine');
  if (root?.localName !== 'package' || !manifest || !spine) fail('File EPUB thiếu manifest hoặc spine.');
  const byId = new Map(childrenNamed(manifest, 'item').map(item => [item.getAttribute('id'), item]));
  return childrenNamed(spine, 'itemref').map(ref => {
    let id = ref.getAttribute('idref');
    const seen = new Set();
    while (id && !seen.has(id)) {
      seen.add(id);
      const item = byId.get(id);
      if (!item) break;
      if (item.getAttribute('media-type') === 'application/xhtml+xml' && item.getAttribute('href')) {
        return item.getAttribute('href');
      }
      id = item.getAttribute('fallback');
    }
    if (ref.getAttribute('linear') !== 'no') fail('EPUB có chương không có bản XHTML dạng văn bản.');
    return null;
  }).filter(Boolean);
}

async function encryptedResources(zip, entries, budget) {
  const filename = 'META-INF/encryption.xml';
  if (!entries.has(filename)) return new Set();
  const document = parseXml(await readText(zip, entries, filename, budget));
  const references = Array.from(document.getElementsByTagNameNS('*', 'CipherReference'));
  return new Set(references.map(reference => archivePath('', reference.getAttribute('URI') ?? '')));
}

export async function readEpubPages(bytes) {
  let zip;
  try {
    zip = await yauzl.fromBufferPromise(bytes, { validateEntrySizes: true, strictFileNames: true });
    if (zip.entryCount > MAX_ARCHIVE_ENTRIES) fail('EPUB chứa quá nhiều tài liệu.', 413);
    const entries = await indexArchive(zip);
    const budget = { bytes: 0 };
    if (await readText(zip, entries, 'mimetype', budget) !== 'application/epub+zip') fail('File không đúng định dạng EPUB.');
    const container = parseXml(await readText(zip, entries, 'META-INF/container.xml', budget));
    const [rootfiles] = childrenNamed(container.documentElement, 'rootfiles');
    const [rootfile] = childrenNamed(rootfiles, 'rootfile');
    if (!rootfile?.getAttribute('full-path')) fail('File EPUB thiếu đường dẫn tới tài liệu gói.');
    const packagePath = archivePath('', rootfile.getAttribute('full-path'));
    const packageDoc = parseXml(await readText(zip, entries, packagePath, budget));
    const encrypted = await encryptedResources(zip, entries, budget);
    const pages = [];
    for (const href of readingDocuments(packageDoc)) {
      const path = archivePath(posix.dirname(packagePath), href);
      if (encrypted.has(path)) fail('File EPUB có nội dung được mã hóa.');
      const markup = await readText(zip, entries, path, budget);
      for (const section of extractChapterSections(markup)) appendChapterPages(pages, section);
    }
    if (!pages.length) fail('File EPUB không có nội dung văn bản để nhập.');
    return pages;
  } catch (error) {
    if (error.status) throw error;
    fail('Không đọc được file EPUB. Hãy kiểm tra định dạng và xuất lại bản thảo.');
  } finally {
    zip?.close();
  }
}
