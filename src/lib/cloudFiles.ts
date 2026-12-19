import { db } from './db';
import { sha256 } from './import/detect';
import { importFile } from './import';
import { exchangeSession as session } from './sync';
import type { Book } from './types';

/**
 * Файлы книг в Supabase Storage (приватный бакет «books», папка = id владельца).
 * Путь строится из хеша файла: любое устройство владельца найдёт файл по записи книги, пришедшей синхронизацией.
 */
const BUCKET = 'books';
/** Лимит Supabase на один файл (бесплатный тариф — 50 МБ). */
export const CLOUD_FILE_LIMIT = 50 * 1024 * 1024;

const pathFor = (userId: string, book: Pick<Book, 'hash'>): string => `${userId}/${book.hash}`;

/** Понятное объяснение ошибки Supabase Storage. */
export function explainStorageError(message: string): string {
  if (/bucket not found/i.test(message)) return 'В Supabase нет хранилища «books»: выполни SQL для хранилища книг в SQL Editor.';
  if (/row-level security|unauthorized|403/i.test(message)) return 'Supabase не пускает к хранилищу: выполни SQL для хранилища книг (правило «books: своя папка») в SQL Editor.';
  if (/not found|404|object/i.test(message)) return 'В облаке этой книги нет. Открой сайт на ноутбуке, обнови страницу и нажми «Синхронизировать сейчас» — книга загрузится.';
  if (/payload too large|maximum allowed size|413/i.test(message)) return 'Файл больше 50 МБ — бесплатное облако Supabase его не принимает.';
  return `Облако ответило ошибкой: ${message}`;
}

// Отсутствие отметки после ошибки или закрытия вкладки означает повторную попытку.
// Для старых сканов с полной локальной копией архив также отправляется один раз.
export async function uploadAll(): Promise<string[]> {
  const s = await session();
  if (!s) throw new Error('Войди в аккаунт для отправки файлов.');
  const issues: string[] = [];
  const local = new Set(await db.files.toCollection().primaryKeys());
  for (const book of await db.books.toArray()) {
    if (book.deleted || !local.has(book.id)) continue;
    const key = 'cloud:' + book.hash;
    if (book.size > CLOUD_FILE_LIMIT) {
      issues.push(book.title + ': больше 50 МБ, файл только на устройстве.');
      continue;
    }
    if (!(await db.meta.get(key))) {
      const file = await db.files.get(book.id);
      if (!file) continue;
      const { error } = await s.sb.storage.from(BUCKET).upload(pathFor(s.userId, book), file.blob, {
        upsert: true, contentType: 'application/octet-stream',
      });
      if (error) {
        issues.push(book.title + ': ' + explainStorageError(error.message));
        continue;
      }
      await db.meta.put({ key, value: Date.now() });
    }
    const marker = 'cloud.ocr:' + book.id;
    if (!book.scan || await db.meta.get(marker)) continue;
    const pages = await db.ocr.where('bookId').equals(book.id).sortBy('page');
    if (!pages.length || pages.length !== book.pages) {
      const ready = await (await import('./ocr')).ensureScanText(book.id);
      if (!ready) issues.push(book.title + ': распознанный текст ещё не получен.');
      continue;
    }
    const body = JSON.stringify(pages.map(({ page, lines, paragraphs }) => ({ page, lines, paragraphs })));
    const { error } = await s.sb.storage.from(BUCKET).upload(ocrPath(s.userId, book), await gzip(body),
      { upsert: true, contentType: 'application/gzip' });
    if (error) issues.push(book.title + ': OCR — ' + error.message);
    else await db.meta.put({ key: marker, value: Date.now() });
  }
  return issues;
}

const EXT: Record<string, string> = { fb2: 'fb2', m4b: 'm4b' };

export type DownloadStep = { stage: 'download'; done: number; total: number } | { stage: 'open'; message: string };

/**
 * Скачивает файл книги из облака и прикрепляет к уже существующей записи (прогресс и заметки сохраняются).
 * onStep показывает, сколько скачано и что делает разбор файла. Если 30 секунд не приходит ни байта — ошибка, а не вечная загрузка.
 */
export async function downloadBook(book: Book, onStep?: (s: DownloadStep) => void): Promise<string | null> {
  const s = await session();
  if (!s) return 'Войди в аккаунт на экране «Облако», чтобы скачать книгу.';
  if (book.size > CLOUD_FILE_LIMIT) return 'Файл больше 50 МБ — в бесплатное облако Supabase он не помещается. Закинь его на это устройство вручную.';

  const signed = await s.sb.storage.from(BUCKET).createSignedUrl(pathFor(s.userId, book), 600);
  if (signed.error || !signed.data?.signedUrl) return explainStorageError(signed.error?.message || 'not found');

  const ctrl = new AbortController();
  let idle = window.setTimeout(() => ctrl.abort(), 30_000);
  const parts: Uint8Array[] = [];
  let done = 0;
  try {
    const res = await fetch(signed.data.signedUrl, { signal: ctrl.signal });
    if (!res.ok || !res.body) return explainStorageError(res.status === 400 || res.status === 404 ? 'not found' : `HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || book.size;
    const reader = res.body.getReader();
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      parts.push(value);
      done += value.length;
      window.clearTimeout(idle);
      idle = window.setTimeout(() => ctrl.abort(), 30_000);
      onStep?.({ stage: 'download', done, total });
    }
  } catch {
    return ctrl.signal.aborted
      ? 'Загрузка из облака встала: 30 секунд не приходило данных. Проверь интернет и нажми «Попробовать ещё раз».'
      : 'Не получилось скачать: нет связи с облаком.';
  } finally {
    window.clearTimeout(idle);
  }

  const name = `${book.title}.${EXT[book.format] ?? book.format}`;
  onStep?.({ stage: 'open', message: 'Открываю книгу' });
  // Этапы разбора файла пишутся в таблицу jobs — раз в полсекунды показываем текущий этап.
  const started = Date.now();
  const poll = window.setInterval(() => {
    void db.jobs.where('createdAt').aboveOrEqual(started).last().then((j) => {
      if (j?.message) onStep?.({ stage: 'open', message: j.message });
    });
  }, 500);
  try {
    const file = new File(parts as BlobPart[], name);
    if (file.size !== book.size || await sha256(await file.arrayBuffer()) !== book.hash) {
      return 'Скачанный файл не совпадает с оригиналом. Повтори загрузку.';
    }
    const res = await importFile(file, { addedFrom: book.addedFrom });
    if (res.error) return res.error;
    if (res.bookId !== book.id) return 'Файл не соответствует записи книги.';
  } finally {
    window.clearInterval(poll);
  }
  await db.meta.put({ key: `cloud:${book.hash}`, value: Date.now() });
  if (book.scan) {
    onStep?.({ stage: 'open', message: 'Подтягиваю распознанный текст' });
    await (await import('./ocr')).ensureScanText(book.id);
  }
  return null;
}

/* ── Распознанный текст сканов: тоже в облаке, чтобы другое устройство не распознавало книгу заново ── */

const ocrPath = (userId: string, book: Pick<Book, 'hash'>): string => `${userId}/${book.hash}.ocr.json.gz`;

async function gzip(text: string): Promise<Blob> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).blob();
}
async function gunzip(blob: Blob): Promise<string> {
  return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
}

export async function downloadOcr(book: Book): Promise<unknown | null> {
  const s = await session();
  if (!s || typeof DecompressionStream === 'undefined') return null;
  const { data, error } = await s.sb.storage.from(BUCKET).download(ocrPath(s.userId, book));
  if (error || !data) return null;
  try {
    return JSON.parse(await gunzip(data));
  } catch {
    return null;
  }
}
