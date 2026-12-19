import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Минимальный PDF с реальным текстовым слоем, растровой картинкой и вложенной закладкой.
function pdfFixture() {
  const text = (x: number, y: number, size: number, value: string) =>
    'BT /F ' + size + ' Tf ' + x + ' ' + y + ' Td (' + value + ') Tj ET';
  const stream = (data: string, attrs = '') =>
    '<< ' + attrs + ' /Length ' + data.length + ' >>\nstream\n' + data + '\nendstream';
  const content = [
    text(40, 735, 22, 'Chapter 1'), text(40, 700, 12, 'Our first weather report [1] from the northern island.'),
    'q 160 0 0 80 40 570 cm /Im Do Q',
    ...['Station', 'North', 'South'].map((s, i) => text(40, 530 - i * 20, 12, s)),
    ...['Wind', '12', '16'].map((s, i) => text(250, 530 - i * 20, 12, s)),
    text(40, 65, 9, '[1] Measured at sunrise.'),
  ].join('\n');
  const page = (n: number) => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 550 780] /Resources << /Font << /F 5 0 R >> /XObject << /Im 8 0 R >> >> /Contents ' + n + ' 0 R >>';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 9 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>', page(6), page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(content),
    stream(text(40, 735, 20, 'Appendix') + '\n' + text(40, 690, 12, 'The next observation was recorded on Monday.')),
    stream('ff000000ff000000ffffff00>', '/Type /XObject /Subtype /Image /Width 2 /Height 2 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /ASCIIHexDecode'),
    '<< /Type /Outlines /First 10 0 R /Last 10 0 R /Count 2 >>',
    '<< /Title (Chapter 1) /Parent 9 0 R /Dest [3 0 R /Fit] /First 11 0 R /Last 11 0 R /Count 1 >>',
    '<< /Title (Appendix) /Parent 10 0 R /Dest [4 0 R /Fit] >>',
  ];
  let data = '%PDF-1.4\n';
  let xref = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  objects.forEach((object, i) => {
    xref += String(data.length).padStart(10, '0') + ' 00000 n \n';
    data += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
  });
  return Buffer.from(data + xref + 'trailer\n<< /Size 12 /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF');
}

test('PDF → HTML на телефоне: иллюстрация, таблица, сноска, вложенная глава', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/cloud');
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'Weather.pdf', mimeType: 'application/pdf', buffer: pdfFixture(),
  });
  await expect(page.getByText(/Готово · на полке/)).toBeVisible({ timeout: 20000 });
  await page.goto('/reader');
  const reader = page.locator('.book-text');
  await expect(reader.locator('figure img')).toHaveAttribute('src', /^data:image/);
  await expect(reader.locator('td')).toHaveText(['North', '12', 'South', '16']);
  await reader.locator('a.noteref').click();
  await expect(page.getByRole('dialog', { name: 'Сноска' })).toContainText('Measured at sunrise');
  await page.goto('/book');
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать HTML' }).click();
  const html = await readFile(await (await pending).path(), 'utf8');
  await page.goto('about:blank');
  await page.setContent(html);
  await expect(page.locator('nav a')).toHaveText(['Chapter 1', 'Appendix']);
  await expect(page.locator('main > section').last()).toHaveAttribute('data-level', '1');
  await expect(page.locator('main h2')).toHaveText(['Chapter 1', 'Appendix']);
  await expect(page.locator('main p').filter({ hasText: /^Appendix$/ })).toHaveCount(0);
  await expect(page.locator('th')).toHaveText(['Station', 'Wind']);
  await expect(page.locator('#pdf-1-1')).toContainText('Measured at sunrise');
  expect(await page.locator('figure img').evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, 100, 50);
    const [r, g] = ctx.getImageData(10, 5, 1, 1).data;
    return r! > g! + 80;
  })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
