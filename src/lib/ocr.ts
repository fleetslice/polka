import { BASE } from './base';
import { db, type OcrPage, type OcrWord } from './db';
import { queue, stamp } from './device';
import { buildRecords } from './import';
import { chaptersFromPages, loadPdfJs } from './import/pdf';
import type { Book, ChapterProgress } from './types';

/**
 * Распознавание сканов прямо в браузере (tesseract.js, русский + английский).
 * Движок и словари лежат на нашем же сайте (public/ocr), загружаются один раз и кэшируются браузером.
 */

type TWorker = import('tesseract.js').Worker;
let workerP: Promise<TWorker> | null = null;

function worker(): Promise<TWorker> {
  workerP ??= import('tesseract.js').then(async ({ createWorker, PSM }) => {
    const w = await createWorker(['rus', 'eng'], 1, {
      workerPath: `${BASE}/ocr/worker.min.js`,
      corePath: `${BASE}/ocr`,
      langPath: `${BASE}/ocr`,
      gzip: true,
      workerBlobURL: false,
    });
    // Автоматическая разметка страницы: на реальных сканах она не принимает линейки и виньетки за текст.
    await w.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
    return w;
  });
  workerP.catch(() => {
    workerP = null;
  });
  return workerP;
}

/** Ширина, до которой растягивается страница перед распознаванием: мельче — хуже качество, крупнее — дольше. */
const OCR_WIDTH = 1500;
const PAGE_NUMBER = /^\W*\d{1,4}\W*$/;

type Pdf = import('pdfjs-dist').PDFDocumentProxy;
const docs = new Map<string, Promise<Pdf>>();

/** Документ PDF книги, открытый один раз на всё распознавание. */
export function openPdf(bookId: string): Promise<Pdf> {
  let p = docs.get(bookId);
  if (!p) {
    p = (async () => {
      const file = await db.files.get(bookId);
      if (!file) throw new Error('Файла книги нет на этом устройстве.');
      const pdfjs = await loadPdfJs();
      return pdfjs.getDocument({ data: new Uint8Array(await file.blob.arrayBuffer()) }).promise;
    })();
    p.catch(() => docs.delete(bookId));
    docs.set(bookId, p);
  }
  return p;
}

async function renderForOcr(pdf: Pdf, n: number): Promise<HTMLCanvasElement> {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: OCR_WIDTH / base.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  page.cleanup();
  return canvas;
}

async function recognize(bookId: string, n: number): Promise<OcrPage> {
  const pdf = await openPdf(bookId);
  const canvas = await renderForOcr(pdf, n);
  const w = await worker();
  const { data } = await w.recognize(canvas, {}, { blocks: true, text: false });
  const W = canvas.width;
  const H = canvas.height;
  const lines: OcrWord[][] = [];
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        const words = line.words
          .filter((wd) => wd.text.trim() && wd.confidence > 0)
          .map((wd) => ({ t: wd.text, x0: wd.bbox.x0 / W, y0: wd.bbox.y0 / H, x1: wd.bbox.x1 / W, y1: wd.bbox.y1 / H }));
        // Мусор от линеек, пятен и виньеток: в строке почти нет букв.
        const text = words.map((wd) => wd.t).join('');
        const letters = (text.match(/[a-zа-яё0-9]/gi) ?? []).length;
        if (words.length && letters >= Math.max(1, text.length * 0.6)) lines.push(words);
      }
    }
  }
  const paragraphs = linesToParagraphs(lines);
  const rec: OcrPage = { bookId, page: n, lines, paragraphs };
  await db.ocr.put(rec);
  return rec;
}

/** «ГЛАВАТ», «Глава 1» после распознавания → «ГЛАВА I»: римские цифры OCR часто путает с Т, l, 1, |. */
export function normalizeHeading(text: string): string {
  const m = /^(глава|часть|книга)\s*([IVXLCDMТlІ|]{1,6})\.?$/i.exec(text.trim().replace(/^[^a-zа-яё]+/i, ''));
  if (!m) return text;
  return `${m[1]} ${m[2]!.replace(/[ТlІ|]/g, 'I').toUpperCase()}`;
}

/**
 * Абзацы страницы по геометрии строк (абзацы самого движка часто склеивают заголовок с текстом):
 * новый абзац — после увеличенного интервала, с красной строки, а строка по центру (заголовок) — отдельно.
 */
export function linesToParagraphs(lines: OcrWord[][]): string[] {
  const rows = lines.map((ws) => ({
    x0: Math.min(...ws.map((w) => w.x0)), x1: Math.max(...ws.map((w) => w.x1)),
    y0: Math.min(...ws.map((w) => w.y0)), y1: Math.max(...ws.map((w) => w.y1)),
    text: ws.map((w) => w.t).join(' '),
  })).sort((a, b) => a.y0 - b.y0);
  if (!rows.length) return [];
  const minX = Math.min(...rows.map((r) => r.x0));
  const maxX = Math.max(...rows.map((r) => r.x1));
  const hs = rows.map((r) => r.y1 - r.y0).sort((a, b) => a - b);
  const mh = hs[Math.floor(hs.length / 2)]!;
  const centered = (r: (typeof rows)[number]): boolean => r.text.length < 60 && r.x0 - minX > 0.12 && maxX - r.x1 > 0.12;
  const out: string[] = [];
  let cur: string[] = [];
  const flush = (): void => {
    const text = cur.reduce((acc, l) => (!acc ? l : /[a-zа-яё]-$/i.test(acc) ? acc.slice(0, -1) + l : `${acc} ${l}`), '').trim();
    if (text && !PAGE_NUMBER.test(text)) out.push(normalizeHeading(text));
    cur = [];
  };
  rows.forEach((r, i) => {
    const prev = rows[i - 1];
    const gap = prev ? r.y0 - prev.y1 : 0;
    if (prev && (gap > mh * 0.9 || r.x0 - minX > 0.025 || centered(r) || centered(prev))) flush();
    cur.push(r.text);
  });
  flush();
  return out;
}

/* Очередь: одна страница за раз. Страницы, которые сейчас на экране, идут вперёд всей книги. */
const pending = new Map<string, Promise<OcrPage>>();
let chain: Promise<unknown> = Promise.resolve();

export function ocrPage(bookId: string, n: number): Promise<OcrPage> {
  const key = `${bookId}:${n}`;
  let p = pending.get(key);
  if (!p) {
    p = (async () => (await db.ocr.get([bookId, n])) ?? (await (chain = chain.then(() => recognize(bookId, n), () => recognize(bookId, n)))) as OcrPage)();
    p.finally(() => pending.delete(key)).catch(() => undefined);
    pending.set(key, p);
  }
  return p;
}

export interface WholeProgress { done: number; total: number; startedAt: number }
const running = new Map<string, WholeProgress>();
const listeners = new Set<() => void>();
export const ocrProgress = (bookId: string): WholeProgress | undefined => running.get(bookId);
export function onOcrProgress(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const emit = (): void => listeners.forEach((fn) => fn());

/**
 * Распознаёт всю книгу и превращает скан в текстовую книгу: появляются главы, поиск, заметки и ИИ.
 * Вид страниц скана остаётся доступен. Работает, пока открыт сайт; уже распознанные страницы не повторяются.
 */
export async function ocrWholeBook(book: Book): Promise<void> {
  if (running.has(book.id)) return;
  const total = book.pages;
  const prog: WholeProgress = { done: 0, total, startedAt: Date.now() };
  running.set(book.id, prog);
  emit();
  try {
    const pages: string[][] = [];
    for (let n = 1; n <= total; n += 1) {
      const rec = await ocrPage(book.id, n);
      pages.push(rec.paragraphs);
      prog.done = n;
      emit();
    }
    const pdf = await openPdf(book.id);
    const marks: { title: string; level: number; page: number }[] = [];
    try {
      const outline = (await pdf.getOutline()) as { title: string; dest: unknown }[] | null;
      for (const node of outline ?? []) {
        let dest = node.dest;
        if (typeof dest === 'string') dest = await pdf.getDestination(dest);
        if (Array.isArray(dest) && dest[0]) {
          const idx = await pdf.getPageIndex(dest[0] as Parameters<typeof pdf.getPageIndex>[0]).catch(() => -1);
          if (idx >= 0) marks.push({ title: node.title.trim(), level: 0, page: idx + 1 });
        }
      }
    } catch {
      /* без оглавления */
    }
    await convertToText({ ...book, scanOutline: marks }, chaptersFromPages(pages, marks, total, book.title));
    // Фоновый обмен отправит архив, даже если сейчас нет сети.
  } finally {
    running.delete(book.id);
    emit();
  }
}

/** Заменяет постраничные «главы» скана текстовыми; позиция и прочитанное переносятся по номерам страниц. */
async function convertToText(book: Book, parsedChapters: ReturnType<typeof chaptersFromPages>, restoring = false): Promise<void> {
  const rec = buildRecords({ kind: 'text', title: book.title, author: book.author, pages: book.pages, sourceLabel: 'PDF → РАСПОЗНАННЫЙ ТЕКСТ', chapters: parsedChapters }, book.id);
  const positions = await db.positions.where('bookId').equals(book.id).toArray();
  const oldChapters = await db.chapters.where('bookId').equals(book.id).sortBy('order');
  const pageOf = (chapterIdx: number, offset: number): number => (oldChapters[chapterIdx]?.startPage ?? 1) + offset;
  const lastPage = positions.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const readPage = lastPage ? pageOf(lastPage.locator.chapter, lastPage.locator.offset) : 0;

  await db.transaction('rw', [db.books, db.chapters, db.contents, db.chapterProgress, db.positions, db.outbox], async () => {
    await db.chapters.where('bookId').equals(book.id).delete();

    await db.chapters.bulkPut(rec.chapters);
    await db.contents.bulkPut(rec.contents);
    // На втором устройстве локаторы уже текстовые. Не пересчитывать их как номера страниц.
    if (restoring) return;
    await db.chapterProgress.where('bookId').equals(book.id).delete();
    const now = Date.now();
    const progress: ChapterProgress[] = [];
    for (const c of rec.chapters) {
      const pct = c.endPage < readPage ? 1 : c.startPage <= readPage
        ? Math.min(1, (readPage - c.startPage + 1) / Math.max(1, c.endPage - c.startPage + 1)) : 0;
      if (pct > 0) progress.push({ bookId: book.id, chapterId: c.id, percent: pct, lastReadAt: now, finishedAt: pct >= 1 ? now : undefined, ...stamp() });
    }
    await db.chapterProgress.bulkPut(progress);
    const cur = rec.chapters.find((c) => readPage >= c.startPage && readPage <= c.endPage);
    if (cur && lastPage) {
      const span = Math.max(1, cur.endPage - cur.startPage + 1);
      const offset = Math.round(((readPage - cur.startPage) / span) * cur.lengthChars);
      await queue('positions', book.id + '|' + stamp().deviceId);
      await db.positions.put({ ...lastPage, chapterId: cur.id, locator: { chapter: cur.order, offset }, ...stamp() });
    }
    await db.books.update(book.id, { kind: 'text', scan: true, scanOutline: book.scanOutline, sourceLabel: 'PDF → РАСПОЗНАННЫЙ ТЕКСТ', lengthChars: rec.lengthChars, ...stamp() });
    for (const p of progress) await queue('chapterProgress', `${book.id}|${p.chapterId}`);
    await queue('books', book.id);
  });
}

/**
 * Книга помечена как распознанный скан, но текста на этом устройстве нет (файл только что скачан или пришёл с другого устройства):
 * берём распознанное из локального кэша или из облака и строим текстовые главы. true — текст готов.
 */
export async function ensureScanText(bookId: string): Promise<boolean> {
  const book = await db.books.get(bookId);
  if (!book?.scan) return false;
  if ((await db.contents.where('bookId').equals(bookId).count()) > 0 && book.kind === 'text') return true;
  let pages = await db.ocr.where('bookId').equals(bookId).sortBy('page');
  if (pages.length < book.pages) {
    const remote = (await (await import('./cloudFiles')).downloadOcr(book)) as { page: number; lines: OcrWord[][]; paragraphs: string[] }[] | null;
    if (!Array.isArray(remote) || remote.length !== book.pages ||
        remote.some((p, i) => p?.page !== i + 1 || !Array.isArray(p.lines) || !Array.isArray(p.paragraphs))) return false;
    await db.ocr.bulkPut(remote.map((p) => ({ bookId, page: p.page, lines: p.lines, paragraphs: p.paragraphs })));
    await db.meta.put({ key: 'cloud.ocr:' + book.id, value: Date.now() });
    pages = await db.ocr.where('bookId').equals(bookId).sortBy('page');
  }
  if (pages.length < book.pages) return false;
  const byPage: string[][] = Array.from({ length: book.pages }, (_, i) => pages.find((p) => p.page === i + 1)?.paragraphs ?? []);
  await convertToText({ ...book, kind: 'pages' }, chaptersFromPages(byPage, book.scanOutline ?? [], book.pages, book.title), true);
  return true;
}
