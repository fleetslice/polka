import { detectHeadings, escapeHtml, joinWrapped } from './chapters';
import type { ParsedChapter } from '../types';

export interface Fragment { x: number; y: number; width: number; h: number; text: string }
export interface Illustration { y: number; src: string }
export interface Block { text: string; html: string; heading?: boolean; paragraph?: boolean }
export interface Bookmark { title: string; page: number; level: number }
interface Row { y: number; h: number; cells: Fragment[]; text: string }

// Координата y растёт сверху вниз. Группируем по базовой линии, затем по X,
// даже когда PDF хранит таблицу по столбцам.
function groupRows(items: Fragment[]): Row[] {
  const groups: Fragment[][] = [];
  for (const item of items.filter((f) => f.text.trim()).sort((a, b) => a.y - b.y)) {
    const last = groups.at(-1);
    if (last && Math.abs(last[0]!.y - item.y) < Math.max(item.h, last[0]!.h) * 0.48) last.push(item);
    else groups.push([item]);
  }
  return groups.map((group) => {
    const cells: Fragment[] = [];
    const h = Math.max(...group.map((f) => f.h));
    for (const f of group.sort((a, b) => a.x - b.x)) {
      const last = cells.at(-1);
      const gap = last ? f.x - last.x - last.width : 0;
      if (!last || gap > h * 1.55) cells.push({ ...f });
      else {
        last.text += (gap > h * 0.15 ? ' ' : '') + f.text;
        last.width = Math.max(last.width, f.x + f.width - last.x);
      }
    }
    return { y: group[0]!.y, h, cells, text: cells.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim() };
  });
}

function tableLength(rows: Row[], start: number): number {
  const first = rows[start]!;
  if (first.cells.length < 2) return 0;
  let end = start + 1;
  for (; end < rows.length; end++) {
    const row = rows[end]!;
    if (row.y - rows[end - 1]!.y > first.h * 2.8 || row.cells.length !== first.cells.length ||
        !row.cells.every((c, i) => Math.abs(c.x - first.cells[i]!.x) < first.h)) break;
  }
  const length = end - start;
  // Не превращаем две колонки сплошного текста в строки таблицы.
  if (length < 2 || (first.cells.length === 2 && !rows.slice(start, end).every((r) =>
    r.cells.some((c) => c.text.trim().length <= 24)))) return 0;
  return length;
}

const reference = /\[(\d{1,3})\]|[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu;
const numberOf = (s: string) => s.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/gu, (n) => String('⁰¹²³⁴⁵⁶⁷⁸⁹'.indexOf(n))).replace(/[\[\]]/g, '');

export function layoutPage(items: Fragment[], images: Illustration[], height: number, page: number): Block[] {
  // PDF часто хранит верхний индекс отдельной цифрой меньшего кегля.
  const candidates = new Set(items.filter((f) => f.y >= height * 0.7)
    .map((f) => /^(\d{1,3})(?:[.)]|\s|$)/.exec(f.text.trim())?.[1]));
  const rows = groupRows(items.map((f) => {
    const digits = f.text.trim();
    if (!candidates.has(digits) || f.y > height * 0.7) return f;
    const base = items.find((b) => b.h > f.h * 1.2 && b.y - f.y > b.h * 0.15 && b.y - f.y < b.h * 0.8 &&
      Math.abs(f.x - b.x - b.width) <= b.h * 0.5);
    return base ? { ...f, y: base.y, text: digits.replace(/\d/g, (n) => '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(n)]!) } : f;
  }));
  const sizes = rows.map((r) => r.h).sort((a, b) => a - b);
  const normal = sizes[Math.floor((sizes.length - 1) / 2)] ?? 12;
  const notes = new Map<string, Row>();
  const refs = new Set<string>();
  for (const row of rows) {
    const key = /^(\[\d{1,3}\]|[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\d{1,3})[.)]?\s+\S/u.exec(row.text)?.[1];
    if (key && row.y >= height * 0.7 && refs.has(numberOf(key))) notes.set(numberOf(key), row);
    else for (const match of row.text.matchAll(reference)) refs.add(numberOf(match[0]));
  }
  const linked = (value: string) => escapeHtml(value).replace(reference, (marker) => {
    const id = numberOf(marker);
    return notes.has(id) ? '<a class="noteref" href="#pdf-' + page + '-' + id + '">' + marker + '</a>' : marker;
  });
  const blocks: Block[] = [];
  const figures = [...images].sort((a, b) => a.y - b.y);
  const left = Math.min(...rows.map((r) => r.cells[0]!.x));
  let lines: string[] = [];
  const flush = () => {
    if (!lines.length) return;
    const text = joinWrapped(lines);
    blocks.push({ text, html: '<p>' + linked(text) + '</p>', paragraph: true });
    lines = [];
  };
  const insertFigures = (until: number) => {
    while (figures.length && figures[0]!.y <= until) {
      flush();
      const image = figures.shift()!;
      blocks.push({ text: '', html: '<figure><img alt="Иллюстрация, стр. ' + page + '" src="' + escapeHtml(image.src) + '"></figure>' });
    }
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    insertFigures(row.y);
    const count = tableLength(rows, i);
    const note = [...notes].find(([, value]) => value === row);
    if (count) {
      flush();
      const group = rows.slice(i, i + count);
      const html = group.map((r, index) => {
        const tag = !index && r.cells.every((c) => /\p{L}/u.test(c.text)) ? 'th' : 'td';
        return '<tr>' + r.cells.map((c) => '<' + tag + '>' + linked(c.text.trim()) + '</' + tag + '>').join(' ') + '</tr>';
      }).join('\n');
      blocks.push({ text: group.map((r) => r.text).join('\n'), html: '<table><tbody>' + html + '</tbody></table>' });
      i += count - 1;
    } else if (note) {
      flush();
      const parts = [row.text];
      while (rows[i + 1] && rows[i + 1]!.y - rows[i]!.y < row.h * 1.6 &&
        rows[i + 1]!.h <= row.h * 1.1 && ![...notes.values()].includes(rows[i + 1]!)) parts.push(rows[++i]!.text);
      const text = joinWrapped(parts);
      blocks.push({ text, html: '<aside class="annotation" id="pdf-' + page + '-' + note[0] + '">' + escapeHtml(text) + '</aside>' });
    } else if (row.text.length <= 110 && (row.h >= normal * 1.28 ||
        /^(глава|часть|chapter|part)\s+[0-9IVX]+(?:[. :]|$)/i.test(row.text))) {
      flush();
      blocks.push({ text: row.text, html: '<h2>' + linked(row.text) + '</h2>', heading: true });
    } else {
      const prev = rows[i - 1];
      const indent = row.cells[0]!.x - left;
      if (prev && (row.y - prev.y > prev.h * 1.9 || (indent > 6 && indent < 80 && /[.!?…:»"”]$/.test(prev.text)))) flush();
      lines.push(row.text);
    }
  }
  insertFigures(Infinity);
  flush();
  return blocks;
}

export function assemblePdf(pages: Block[][], outline: Bookmark[], title: string): ParsedChapter[] {
  const flat = pages.flatMap((blocks, i) => (blocks.length ? blocks : [{ text: '', html: '' }])
    .map((block) => ({ ...block, page: i + 1 })));
  const starts = new Map<number, Bookmark>();
  const indices = new Map<number, number>();
  flat.forEach((block, i) => { if (!indices.has(block.page)) indices.set(block.page, i); });
  for (const mark of outline) {
    const start = indices.get(mark.page);
    if (start === undefined) continue;
    let pos = start;
    for (let i = start; flat[i]?.page === mark.page; i++) {
      if (flat[i]!.text.toLowerCase() === mark.title.toLowerCase()) { pos = i; break; }
    }
    if (!starts.has(start)) pos = start;
    if (!starts.has(pos)) starts.set(pos, mark);
  }
  if (!starts.size) {
    const detected = detectHeadings(flat.flatMap((b) => [b.paragraph || b.heading ? b.text : '', '']));
    const long = detected.length >= 2 && flat.reduce((n, b) => n + b.text.length, 0) >= 1500 * detected.length;
    const levels = new Map(detected.map((h) => [h.line / 2, h.level]));
    flat.forEach((b, i) => {
      if (b.heading || (long && levels.has(i))) starts.set(i, { title: b.text, level: levels.get(i) ?? 0, page: b.page });
    });
  }
  const chapters: ParsedChapter[] = [];
  let previousPage = 0;
  flat.forEach((block, i) => {
    const mark = starts.get(i);
    let chapter = chapters.at(-1);
    if (!chapter || mark || (!starts.size && block.page - chapter.startPage! >= 20)) {
      chapter = { title: mark?.title ?? (starts.size ? 'Начало' : pages.length <= 20 ? title :
        'Стр. ' + block.page + '–' + Math.min(pages.length, block.page + 19)), level: mark?.level ?? 0,
        startPage: block.page, html: '' };
      chapters.push(chapter);
      previousPage = 0;
    }
    if (previousPage !== block.page) chapter.html += '<span class="pg" data-page="' + block.page + '"></span>';
    const titleParagraph = mark && block.paragraph && block.text === mark.title;
    const html = titleParagraph ? block.html.replace(/^<p>/, '<h2>').replace(/<\/p>$/, '</h2>') : block.html;
    chapter.html += html + '\n';
    chapter.endPage = previousPage = block.page;
  });
  return chapters;
}
