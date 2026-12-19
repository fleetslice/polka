import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test('Markdown → читалка → автономная HTML-книга с оглавлением', async ({ page }) => {
  await page.goto('/cloud');
  const source = '# Пролог\n\nВетер **крепчал**.\n\n# Финал\n\n- Север\n- Юг\n\n> Домой!';
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'Путешествие.md', mimeType: 'text/markdown', buffer: Buffer.from(source),
  });
  await expect(page.getByText(/Готово · на полке/)).toBeVisible();
  await page.goto('/reader');
  await expect(page.locator('.book-text strong')).toHaveText('крепчал');
  await page.goto('/book');
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать HTML' }).click();
  const file = await pending;
  expect(file.suggestedFilename()).toBe('Путешествие.html');
  const html = await readFile(await file.path(), 'utf8');
  await page.goto('/cloud');
  await page.locator('input[type=file]').first().setInputFiles({
    name: file.suggestedFilename(), mimeType: 'text/html', buffer: Buffer.from(html),
  });
  await expect(page.getByText(/Готово · на полке/)).toHaveCount(2);
  await page.goto('about:blank');
  await page.setContent(html);
  await expect(page.locator('nav a')).toHaveText(['Пролог', 'Финал']);
  await expect(page.locator('main li')).toHaveText(['Север', 'Юг']);
  await expect(page.locator('blockquote')).toContainText('Домой!');
});
