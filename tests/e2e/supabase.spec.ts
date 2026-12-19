import { expect, test } from '@playwright/test';

test('два профиля: импорт, отправка, скачивание и чтение через имитацию Supabase', async ({ browser, baseURL }) => {
  const rows = new Map<string, unknown>();
  let file: Buffer | undefined;
  const text = 'Пример книги для синхронизации. '.repeat(80);
  const contexts = await Promise.all([0, 1].map(() => browser.newContext({ serviceWorkers: 'block' })));

  async function device(index: number) {
    const ctx = contexts[index]!;
    await ctx.routeWebSocket('**/*', () => {});
    await ctx.route('**/*', async (route) => {
      const req = route.request();
      const { origin, pathname } = new URL(req.url());
      if (origin === new URL(baseURL!).origin) return route.continue();
      const send = (json: unknown) => route.fulfill({ json });
      if (pathname === '/auth/v1/token') return send({
        access_token: 'fake-token', refresh_token: 'fake-refresh', expires_in: 3600, token_type: 'bearer',
        user: { id: 'owner', email: 'owner@example.invalid', app_metadata: {}, user_metadata: {} },
      });
      if (pathname === '/rest/v1/rpc/upsert_record') {
        const { p_tbl: tbl, p_key: key, p_data: data } = req.postDataJSON();
        rows.set(tbl + key, { tbl, key, data, synced_at: new Date().toISOString() });
        return route.fulfill({ status: 204 });
      }
      if (pathname === '/rest/v1/records') return send([...rows.values()]);
      if (pathname.startsWith('/storage/v1/object/books/owner/')) {
        const body = new Response(new Uint8Array(req.postDataBuffer()!), { headers: req.headers() });
        const form = await body.formData();
        const blob = [...form.values()].find((v) => typeof v !== 'string') as File;
        file = Buffer.from(await blob.arrayBuffer());
        return send({ Key: pathname });
      }
      if (pathname.startsWith('/storage/v1/object/sign/books/owner/')) return send({ signedURL: '/test-file' });
      if (pathname === '/storage/v1/test-file' && file) return route.fulfill({ body: file });
      return route.abort();
    });
    const page = await ctx.newPage();
    await page.goto(baseURL + '/cloud');
    await page.fill('input[name=email]', 'owner@example.invalid');
    await page.fill('input[name=password]', 'dummy-password');
    await Promise.all([
      page.waitForEvent('load'),
      page.getByRole('button', { name: 'Войти', exact: true }).click(),
    ]);
    await expect(page.getByText('Вход выполнен:')).toBeVisible();
    return page;
  }

  try {
    const first = await device(0);
    await first.locator('input[type=file]').first().setInputFiles({
      name: 'SyncBook.txt', mimeType: 'text/plain', buffer: Buffer.from(text),
    });
    await expect(first.getByText(/Готово · на полке/)).toBeVisible();
    await first.getByText('Синхронизировать сейчас', { exact: true }).click();
    await expect(first.getByText('Синхронизация завершена.')).toBeVisible();
    expect(file?.toString()).toBe(text);
    const second = await device(1);
    await second.getByText('Синхронизировать сейчас', { exact: true }).click();
    await expect(second.getByText('Синхронизация завершена.')).toBeVisible();
    await second.goto(baseURL + '/reader');
    await expect(second.locator('.book-text')).toContainText(text.trim(), { timeout: 12000 });
  } finally {
    await Promise.all(contexts.map((ctx) => ctx.close()));
  }
});
