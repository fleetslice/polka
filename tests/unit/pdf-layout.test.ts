import { expect, it } from 'vitest';
import { layoutPage, assemblePdf, type Fragment } from '@/lib/import/pdfLayout';
import { buildRecords } from '@/lib/import';

const f = (text: string, x: number, y: number, h = 12, width = 50): Fragment => ({ text, x, y, h, width });

it('собирает таблицу из столбцов в порядке строк, сохраняет рисунок и экранирует текст', () => {
  const blocks = layoutPage([
    f('Заголовок', 10, 20, 21), f('Город', 10, 100), f('Омск', 10, 120),
    f('Температура', 140, 100), f('<5', 140, 120), f('Итог', 10, 190),
  ], [{ y: 60, src: 'data:image/png;base64,AAAA' }], 800, 1);
  expect(blocks.map((b) => b.html.split('>')[0])).toEqual(['<h2', '<figure', '<table', '<p']);
  expect(blocks[2]!.html).toContain('<td>Омск</td> <td>&lt;5</td>');
});

it('не принимает абзацы в двух колонках и одиночные строки за таблицу', () => {
  const lines = [30, 48, 66].flatMap((y) => [20, 290].map((x) => f('Обычная строка длинного текста в колонке.', x, y, 12, 230)));
  expect(layoutPage(lines, [], 800, 1).some((b) => b.html.includes('table'))).toBe(false);
  expect(layoutPage([f('Слева', 5, 100), f('Справа', 120, 100)], [], 800, 1)[0]!.html).toBe('<p>Слева Справа</p>');
});

it('склеивает переносы и не превращает цитирование без примечания в ссылку', () => {
  const blocks = layoutPage([f('Адаптив-', 10, 10), f('ный текст [2]', 10, 26)], [], 800, 1);
  expect(blocks[0]!.html).toBe('<p>Адаптивный текст [2]</p>');
});

it('связывает надстрочный номер с многострочной сноской на той же странице', () => {
  const blocks = layoutPage([
    f('Источник', 10, 50), f('1', 61, 45, 8, 4), f('1. См. главу', 10, 720, 9), f('о ветрах', 10, 732, 9),
  ], [], 800, 7);
  expect(blocks[0]!.html).toContain('href="#pdf-7-1"');
  expect(blocks[1]!.html).toContain('id="pdf-7-1">1. См. главу о ветрах');
});

it('разделяет закладки и подглавы на одной странице, сохраняет вводную страницу', () => {
  const pages = [layoutPage([f('Вступление', 10, 20)], [], 800, 1),
    layoutPage([f('Часть 1', 10, 20, 20), f('Глава 1', 10, 60, 16), f('Текст', 10, 100)], [], 800, 2)];
  const chapters = assemblePdf(pages, [
    { title: 'Часть 1', level: 0, page: 2 }, { title: 'Глава 1', level: 1, page: 2 },
  ], 'Тест');
  const result = buildRecords({ kind: 'text', sourceLabel: 'PDF', title: 'Тест', author: '', chapters }, 'id');
  expect(result.chapters.map((c) => c.title)).toEqual(['Начало', 'Часть 1', 'Глава 1']);
  expect(result.chapters[2]!.parentId).toBe('id:1');
  expect(result.contents[2]!.html).toContain('data-page="2"');
});

it('находит главы без закладок и сохраняет страницы без текста', () => {
  const pages = [1, 2].map((n) => layoutPage([f('Глава ' + n, 10, 50), f('Текст', 10, 100)], [], 800, n));
  const chapters = assemblePdf([...pages, []], [], 'Тест');
  expect(chapters.map((c) => c.title)).toEqual(['Глава 1', 'Глава 2']);
  expect(chapters[1]!.html).toContain('data-page="3"');
});

it('отмечает название из оглавления даже при одинаковом размере шрифта', () => {
  const page = layoutPage([f('Приложение', 10, 20), f('Данные', 10, 90)], [], 800, 1);
  const [chapter] = assemblePdf([page], [{ title: 'Приложение', level: 1, page: 1 }], 'Тест');
  expect(chapter!.html).toContain('<h2>Приложение</h2>');
});
