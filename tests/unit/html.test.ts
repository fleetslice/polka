import { expect, it } from 'vitest';
import { normalizeChapter, bookHtml } from '@/lib/import/bookHtml';
import { formatFromName } from '@/lib/import/detect';
import { htmlToText, sanitizeBookHtml } from '@/lib/import/sanitize';

it('не меняет текст локаторов и сохраняет сноски и страницы', () => {
  const source = 'Вступление<p>Фраза <a href="#note">1</a></p><aside id="note">Сноска</aside><span data-page="3"></span>';
  const result = normalizeChapter(source, 2);
  expect(result.text).toBe(htmlToText(sanitizeBookHtml(source)));
  expect(result.html).toContain('data-block="c2-b0"');
  expect(result.html).toContain('href="#note"');
  expect(result.html).toContain('data-page="3"');
  expect(normalizeChapter(result.html, 2)).toEqual(result);
});

it('экранирует метаданные, удаляет скрипты и внешние изображения', () => {
  const title = '</title><script>bad()</script>';
  const html = bookHtml({ title, author: '<img src=x>', lang: 'ru" onclick="bad()' },
    [{ title, order: 0 }], [{ order: 0, html: '<script>bad()</script><img src="https://example.org/a"><p onclick="bad()">Привет</p>' }]);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  expect(doc.title).toBe(title);
  expect(doc.querySelector('img,script,[onclick]')).toBeNull();
  expect(doc.querySelector('main p')?.textContent).toBe('Привет');
});

it('не экспортирует неполную книгу', () => {
  expect(() => bookHtml({ title: 'Тест', author: '' }, [{ order: 0, title: 'Глава' }], [])).toThrow(/загрузки/);
});

it('распознаёт оба расширения Markdown', () => {
  expect(formatFromName('Книга.MD')).toBe('md');
  expect(formatFromName('Книга.markdown')).toBe('md');
});

it('повторный импорт HTML сохраняет главу, подглаву и текст без добавленных заголовков', async () => {
  const { parseHtml } = await import('@/lib/import/html');
  const { buildRecords } = await import('@/lib/import');
  const book = { title: 'Тест', author: 'Автор & соавтор', lang: 'ru' };
  const chapters = [{ title: 'Часть', order: 0 }, { title: 'Раздел', order: 1, level: 1 }];
  const html = bookHtml(book, chapters, [{ order: 0, html: '<p>Начало</p>' }, { order: 1, html: '<p>Финал</p>' }]);
  const parsed = await parseHtml(new TextEncoder().encode(html), 'Без названия', '');
  expect(parsed).toMatchObject(book);
  const result = buildRecords(parsed, 'id');
  expect(result.contents.map((c) => c.text)).toEqual(['Начало', 'Финал']);
  expect(result.chapters[1]).toMatchObject({ title: 'Раздел', parentId: 'id:0' });
});
