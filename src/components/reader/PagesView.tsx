'use client';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useRef, useState } from 'react';
import { db, type OcrPage } from '@/lib/db';
import { ocrPage, ocrProgress, ocrWholeBook, onOcrProgress, openPdf } from '@/lib/ocr';
import { formatDuration } from '@/lib/progress';
import type { Book } from '@/lib/types';

type Pdf = import('pdfjs-dist').PDFDocumentProxy;
interface Source { pdf?: Pdf; zip?: import('jszip'); names?: string[] }

let measureCtx: CanvasRenderingContext2D | null = null;
const textWidth = (t: string, px: number): number => {
  measureCtx ??= document.createElement('canvas').getContext('2d');
  if (!measureCtx) return t.length * px * 0.5;
  measureCtx.font = `${px}px sans-serif`;
  return measureCtx.measureText(t).width;
};

/**
 * Невидимый слой распознанного текста поверх скана: слова лежат там же, где на картинке,
 * поэтому их можно выделять и копировать как обычный текст.
 */
function TextLayer({ ocr, width, height }: { ocr: OcrPage; width: number; height: number }) {
  return (
    <div className="scan-text" aria-label="Распознанный текст страницы" style={{ position: 'absolute', inset: 0 }}>
      {ocr.lines.map((line, li) => (
        <div key={li}>
          {line.map((w, wi) => {
            const h = (w.y1 - w.y0) * height;
            const px = Math.max(6, h * 0.9);
            const wantW = (w.x1 - w.x0) * width;
            const text = wi < line.length - 1 ? `${w.t} ` : `${w.t}\n`;
            const sx = wantW / Math.max(1, textWidth(w.t, px));
            return (
              <span key={wi} style={{
                position: 'absolute', left: w.x0 * width, top: w.y0 * height, fontSize: px, lineHeight: `${h}px`,
                fontFamily: 'sans-serif', transform: `scaleX(${sx})`, transformOrigin: '0 0', whiteSpace: 'pre',
              }}>{text}</span>
            );
          })}
        </div>
      ))}
      <style>{`
        .scan-text span { color: transparent; cursor: text; }
        .scan-text span::selection { background: rgba(80, 140, 255, .35); color: transparent; }
      `}</style>
    </div>
  );
}

/** Одна страница: рисуется, только пока она рядом с экраном. Скан PDF ещё и распознаётся, чтобы текст можно было выделять. */
function PageBody({ bookId, source, n, width, height }: { bookId: string; source: Source; n: number; width: number; height: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [img, setImg] = useState<string | null>(null);
  const ocr = useLiveQuery(() => (source.pdf ? db.ocr.get([bookId, n]) : undefined), [bookId, n, !!source.pdf]);

  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    let task: { cancel: () => void } | null = null;
    void (async () => {
      if (source.pdf) {
        const p = await source.pdf.getPage(n);
        const c = canvas.current;
        if (cancelled || !c) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const vp = p.getViewport({ scale: (width / p.getViewport({ scale: 1 }).width) * dpr });
        c.width = Math.ceil(vp.width);
        c.height = Math.ceil(vp.height);
        const ctx = c.getContext('2d');
        if (!ctx) return;
        const render = p.render({ canvasContext: ctx, viewport: vp });
        task = render;
        await render.promise.catch(() => undefined);
      } else if (source.zip && source.names) {
        const name = source.names[n - 1];
        const blob = name ? await source.zip.file(name)?.async('blob') : null;
        if (blob && !cancelled) {
          url = URL.createObjectURL(blob);
          setImg(url);
        }
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, n, width]);

  // Распознаём страницу, когда она на экране (если ещё не распознана).
  useEffect(() => {
    if (!source.pdf || ocr !== undefined) return;
    const t = window.setTimeout(() => void ocrPage(bookId, n).catch(() => undefined), 400);
    return () => window.clearTimeout(t);
  }, [source.pdf, ocr, bookId, n]);

  if (source.pdf) {
    return (
      <div style={{ position: 'relative', width, height }}>
        <canvas ref={canvas} role="img" aria-label={`Страница ${n}`} style={{ width: '100%', height: '100%', display: 'block' }} />
        {ocr && <TextLayer ocr={ocr} width={width} height={height} />}
      </div>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element
  return img ? <img src={img} alt={`Страница ${n}`} style={{ width: '100%', display: 'block' }} /> : null;
}

/** Плашка распознавания всей книги: после него появляются главы, поиск, заметки и ИИ-конспекты. */
function WholeBookOcr({ book }: { book: Book }) {
  const [, force] = useState(0);
  useEffect(() => onOcrProgress(() => force((x) => x + 1)), []);
  const done = useLiveQuery(() => db.ocr.where('bookId').equals(book.id).count(), [book.id]) ?? 0;
  const prog = ocrProgress(book.id);
  if (book.kind === 'text') return null;
  if (prog) {
    const per = prog.done > 0 ? (Date.now() - prog.startedAt) / prog.done : 0;
    const left = per ? Math.round(((prog.total - prog.done) * per) / 60_000) : 0;
    return (
      <div className="w-full max-w-[640px] border border-line-3 bg-bg p-4 text-[14px]" aria-live="polite">
        <p>Распознаю книгу: страница {prog.done} из {prog.total}{left ? ` · осталось ${formatDuration(left)}` : ''}</p>
        <div className="bar mt-2" aria-hidden><i style={{ width: `${(prog.done / prog.total) * 100}%` }} /></div>
        <p className="mt-2 text-muted">Можно читать дальше, только не закрывай сайт. Распознанные страницы сохраняются: если прервётся — продолжится с того же места.</p>
      </div>
    );
  }
  return (
    <div className="w-full max-w-[640px] border border-line-3 bg-bg p-4 text-[14px]">
      <p>Это скан: текст распознаётся на страницах, которые ты листаешь, — их уже можно выделять и копировать{done ? ` (готово страниц: ${done} из ${book.pages})` : ''}.</p>
      <p className="mt-1 text-text-2">Чтобы появились содержание по главам, поиск, заметки и ИИ-конспекты, распознай книгу целиком. На ноутбуке это быстрее, а телефон потом подтянет готовый текст из облака.</p>
      <button type="button" className="pill pill-sm pill-accent mt-3" onClick={() => void ocrWholeBook(book).catch(() => undefined)}>Распознать всю книгу</button>
    </div>
  );
}

/**
 * Постраничные книги (сканы PDF, комиксы CBZ) сплошной лентой: страницы идут друг за другом и прокручиваются,
 * как обычный текст. page — номер страницы с 1; onPage сообщает страницу у верхнего края экрана.
 */
export function PagesView({ book, page, zoom, onPage }: { book: Book; page: number; zoom: number; onPage: (p: number) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<Source | null>(null);
  const [ratio, setRatio] = useState(1.414); // высота / ширина
  const [base, setBase] = useState(800);
  const [near, setNear] = useState<Set<number>>(new Set());
  const list = useRef<HTMLOListElement>(null);
  const reported = useRef(page);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const file = await db.files.get(book.id);
      if (!file) {
        setError('Файла этой книги нет на этом устройстве. Закинь его ещё раз — прогресс и заметки сохранятся.');
        return;
      }
      if (book.format === 'pdf') {
        const pdf = await openPdf(book.id);
        const vp = (await pdf.getPage(1)).getViewport({ scale: 1 });
        if (cancelled) return;
        setRatio(vp.height / vp.width);
        setSource({ pdf });
      } else {
        const { default: JSZip } = await import('jszip');
        const zip = await JSZip.loadAsync(await file.blob.arrayBuffer());
        const names = Object.values(zip.files).filter((f) => !f.dir && /\.(jpe?g|png|gif|webp)$/i.test(f.name)).map((f) => f.name)
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        const first = names[0] ? await zip.file(names[0])?.async('blob') : null;
        if (first) {
          const bmp = await createImageBitmap(first).catch(() => null);
          if (bmp && !cancelled) setRatio(bmp.height / bmp.width);
        }
        if (!cancelled) setSource({ zip, names });
      }
    })().catch(() => setError('Не получилось открыть файл книги.'));
    return () => {
      cancelled = true;
    };
  }, [book.id, book.format]);

  // Ширина страницы подстраивается под экран.
  useEffect(() => {
    const update = (): void => setBase(Math.min(900, window.innerWidth - 24));
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  // Какие страницы рядом с экраном (их рисуем) и какая сейчас у верхнего края (её сообщаем наверх).
  useEffect(() => {
    const root = list.current;
    if (!root || !source) return;
    const io = new IntersectionObserver((entries) => {
      setNear((prev) => {
        const next = new Set(prev);
        for (const e of entries) {
          const n = Number((e.target as HTMLElement).dataset.page);
          if (e.isIntersecting) next.add(n);
          else next.delete(n);
        }
        return next;
      });
    }, { rootMargin: '900px 0px' });
    root.querySelectorAll('[data-page]').forEach((el) => io.observe(el));

    let frame = 0;
    const onScroll = (): void => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const line = Math.min(window.innerHeight * 0.4, 260);
        for (const el of root.querySelectorAll<HTMLElement>('[data-page]')) {
          const r = el.getBoundingClientRect();
          if (r.bottom > line) {
            const n = Number(el.dataset.page);
            if (n !== reported.current) {
              reported.current = n;
              onPage(n);
            }
            break;
          }
        }
      });
    };
    document.addEventListener('scroll', onScroll, true);
    return () => {
      io.disconnect();
      document.removeEventListener('scroll', onScroll, true);
      window.cancelAnimationFrame(frame);
    };
  }, [source, book.pages]); // eslint-disable-line react-hooks/exhaustive-deps

  // Переход извне (оглавление, полоса глав, клавиши) и первое открытие — прокручиваем к странице.
  const first = useRef(true);
  useEffect(() => {
    if (!source) return;
    if (!first.current && page === reported.current) return;
    first.current = false;
    reported.current = page;
    list.current?.querySelector(`[data-page="${page}"]`)?.scrollIntoView({ block: 'start' });
  }, [page, source, zoom, base]);

  if (error) return <p className="m-auto max-w-[420px] p-8 text-center text-text-2">{error}</p>;
  const width = Math.round(base * zoom);
  const height = Math.round(width * ratio);

  return (
    <div className="flex min-h-full flex-col items-center gap-3 px-3 pb-10">
      {book.format === 'pdf' && <WholeBookOcr book={book} />}
      {!source && <p className="mono">Открываю страницы…</p>}
      <div className="max-w-full overflow-x-auto">
        <ol ref={list} className="flex flex-col gap-3" aria-label="Страницы книги">
          {source && Array.from({ length: book.pages }, (_, i) => i + 1).map((n) => (
            <li key={n} data-page={n} className="bg-surface" style={{ width, minHeight: height, scrollMarginTop: 72 }}>
              {near.has(n) && <PageBody bookId={book.id} source={source} n={n} width={width} height={height} />}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
