import type { Book, Chapter, ChapterContent } from '../types';
import { escapeHtml } from './chapters';
import { sanitizeBookHtml } from './sanitize';

/** Единый формат для читалки, поиска и экспорта. Не меняем смещения текста заметок. */
export function normalizeChapter(source: string, order: number) {
  const body = document.createElement('div');
  body.innerHTML = sanitizeBookHtml(source);
  for (const node of [...body.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
      const p = document.createElement('p');
      node.replaceWith(p);
      p.append(node);
    }
  }
  body.querySelectorAll('p,blockquote,li,pre,figure,table,h1,h2,h3,h4,h5,h6').forEach((block, index) => {
    block.setAttribute('data-block', 'c' + order + '-b' + index);
  });
  return { html: body.innerHTML, text: body.textContent ?? '' };
}

/** Полный автономный документ. Повторная очистка нужна и для книг старых версий. */
export function bookHtml(book: Pick<Book, 'title' | 'author' | 'lang'>,
  chapters: (Pick<Chapter, 'order' | 'title'> & { level?: number })[], contents: Pick<ChapterContent, 'order' | 'html'>[]): string {
  const byOrder = new Map(contents.map((c) => [c.order, c.html]));
  if (!chapters.length || chapters.some((c) => !byOrder.has(c.order))) {
    throw new Error('Открой книгу на этом устройстве и дождись загрузки всех глав.');
  }
  const toc: string[] = [];
  const sections = chapters.map(({ order, title, level = 0 }) => {
    const body = document.createElement('section');
    body.dataset.title = title;
    body.dataset.level = String(level);
    body.id = 'polka-chapter-' + order;
    body.innerHTML = normalizeChapter(byOrder.get(order)!, order).html;
    const heading = body.querySelector(':scope > :not(.pg)');
    if (!heading?.matches('h1,h2,h3,h4,h5,h6') || heading.textContent?.trim() !== title.trim()) {
      const h = document.createElement('h2');
      h.dataset.generated = 'title';
      h.textContent = title;
      body.prepend(h);
    }
    toc.push('<li style="margin-inline-start:' + Math.min(6, level) + 'em"><a href="#' + body.id + '">' + escapeHtml(title) + '</a></li>');
    return body.outerHTML;
  });
  return `<!doctype html>
<html lang="${escapeHtml(book.lang || 'ru')}"><head><meta charset="utf-8">
<meta name="polka-format" content="1">
<meta name="author" content="${escapeHtml(book.author)}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'">
<title>${escapeHtml(book.title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:3rem auto;padding:0 5vw;max-width:68ch;font:1.2rem/1.65 Georgia,serif;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.2} section{margin:4rem 0;break-before:page}
img{max-width:100%;height:auto} figure{margin:1em 0}
aside.annotation{font-size:.88em;border-top:1px solid;padding-top:.6em;margin-top:1em}
a.noteref{font-size:.85em;vertical-align:super}
table,pre{display:block;overflow:auto;max-width:100%}table{border-collapse:collapse}td,th{padding:.4em;border:1px solid}
blockquote{border-inline-start:3px solid;padding-inline-start:1em;margin-inline:0}
</style></head><body><header><h1>${escapeHtml(book.title)}</h1><p>${escapeHtml(book.author)}</p></header>
<nav><h2>Содержание</h2><ol>${toc.join('')}</ol></nav>
<main>${sections.join('\n')}</main></body></html>`;
}
