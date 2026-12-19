import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { db, selectLibrary } from '@/lib/db';
import { queue } from '@/lib/device';
import { syncNow } from '@/lib/sync';
import { deleteBook } from '@/lib/actions';
import type { Book } from '@/lib/types';

const api = vi.hoisted(() => ({
  rpc: vi.fn(), range: vi.fn(), upload: vi.fn(), user: 'alice',
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: api.user }, access_token: 'mock' } } }) },
    rpc: api.rpc,
    from: () => ({
      select() { return this; }, gte() { return this; }, order() { return this; }, range: api.range,
    }),
    storage: { from: () => ({ upload: api.upload }) },
  }),
}));

beforeAll(async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.invalid');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'test');
  await selectLibrary({ id: 'alice' });
});

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
  api.user = 'alice';
  api.rpc.mockReset().mockResolvedValue({ error: null });
  api.range.mockReset().mockResolvedValue({ data: [], error: null });
  api.upload.mockReset().mockResolvedValue({ error: null });
});

const shelf = { id: 's', name: 'Проза', color: '', order: 0, updatedAt: 1, deviceId: 'a' };
const book = { id: 'b', hash: 'hash', title: 'Книга', size: 1, pages: 1, updatedAt: 1, deviceId: 'a' } as Book;

async function edit() {
  await db.shelves.put(shelf);
  await queue('shelves', shelf.id);
}

it('ошибка RPC не удаляет правку, повторный обмен отправляет её один раз', async () => {
  await edit();
  api.rpc.mockResolvedValueOnce({ error: { message: 'rpc failed' } });
  expect(await syncNow()).toBe('rpc failed');
  expect(await db.outbox.count()).toBe(1);
  expect(await db.meta.get('sync.lastOk')).toBeUndefined();
  expect(await Promise.all([syncNow(), syncNow()])).toEqual([null, null]);
  expect(api.rpc).toHaveBeenCalledTimes(2);
  expect(await db.outbox.count()).toBe(0);
  expect(await db.meta.get('sync.lastOk')).toBeDefined();
});

it('изменение во время отправки остаётся в очереди', async () => {
  await edit();
  api.rpc.mockImplementationOnce(async () => {
    await db.shelves.update('s', { updatedAt: 5 });
    await queue('shelves', 's');
    return { error: null };
  });
  expect(await syncNow()).toContain('очереди');
  expect(await db.outbox.count()).toBe(1);
  expect(await syncNow()).toBeNull();
  expect(api.rpc.mock.lastCall?.[1].p_updated_at).toBe(5);
});

it('ошибка второй страницы не сдвигает курсор, свежая локальная запись сохраняется', async () => {
  await db.shelves.put({ ...shelf, updatedAt: 5 });
  const row = { tbl: 'shelves', data: shelf, synced_at: '2026-01-01T00:00:00Z' };
  api.range.mockResolvedValueOnce({ data: Array(500).fill(row) })
    .mockResolvedValueOnce({ error: { message: 'read failed' } });
  expect(await syncNow()).toBe('read failed');
  expect(await db.meta.get('sync.cursor.v2')).toBeUndefined();
  expect(await db.meta.get('sync.lastOk')).toBeUndefined();
  expect((await db.shelves.get('s'))?.updatedAt).toBe(5);
  api.range.mockResolvedValueOnce({ data: [{ ...row, data: { ...shelf, updatedAt: 6 } }] });
  expect(await syncNow()).toBeNull();
  expect((await db.shelves.get('s'))?.updatedAt).toBe(6);
  expect((await db.meta.get('sync.cursor.v2'))?.value).toBe(row.synced_at);
});

it('чужая сессия не получает очередь', async () => {
  await edit();
  api.user = 'bob';
  expect(await syncNow()).toContain('Сессия');
  expect(api.rpc).not.toHaveBeenCalled();
  expect(await db.outbox.count()).toBe(1);
});

it('ошибка Storage оставляет файл для повтора', async () => {
  await db.books.put(book);
  await db.files.put({ bookId: book.id, blob: new Blob(['x']), name: 'b', type: '' });
  api.upload.mockResolvedValueOnce({ error: { message: 'upload failed' } });
  expect(await syncNow()).toContain('upload failed');
  expect(await db.meta.get('cloud:hash')).toBeUndefined();
  expect(await db.meta.get('sync.lastOk')).toBeUndefined();
  expect(await db.files.count()).toBe(1);
  expect(await syncNow()).toBeNull();
  expect(api.upload.mock.lastCall?.[0]).toBe('alice/hash');
});

it('удаление с устройства не отправляет удаление в облако', async () => {
  await db.books.put(book);
  await queue('books', book.id);
  await db.ocr.put({ bookId: book.id, page: 1, paragraphs: [], lines: [] });
  await deleteBook(book.id);
  expect(await syncNow()).toBeNull();
  expect(api.rpc).not.toHaveBeenCalled();
  expect(await db.ocr.count()).toBe(0);
});

it('при восстановлении скана сохраняются оглавление и прогресс другого устройства', async () => {
  const { ensureScanText } = await import('@/lib/ocr');
  const scanOutline = [1, 2].map((page) => ({ page, title: 'Раздел ' + page, level: 0 }));
  await db.books.put({ ...book, pages: 2, kind: 'text', scan: true, scanOutline });
  for (const page of [1, 2]) {
    await db.ocr.put({ bookId: book.id, page, lines: [], paragraphs: ['Текст '.repeat(30)] });
  }
  const progress = { bookId: 'b', chapterId: 'b:1', percent: 0.4, updatedAt: 1, deviceId: 'other', lastReadAt: 1 };
  await db.chapterProgress.put(progress);
  expect(await ensureScanText(book.id)).toBe(true);
  expect((await db.chapters.get('b:1'))?.title).toBe('Раздел 2');
  expect(await db.chapterProgress.toArray()).toEqual([progress]);
  expect(await db.outbox.count()).toBe(0);
});

it('сбой архива OCR не требует заново отправлять оригинал', async () => {
  const { Blob } = await import('node:buffer');
  vi.stubGlobal('Blob', Blob);
  try {
    await db.books.put({ ...book, scan: true, kind: 'text' });
    await db.files.put({ bookId: book.id, blob: new window.Blob(['x']), name: 'b', type: '' });
    await db.ocr.put({ bookId: book.id, page: 1, paragraphs: ['Пример'], lines: [] });
    api.upload.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: { message: 'offline' } });
    expect(await syncNow()).toContain('OCR');
    expect(await db.meta.get('sync.lastOk')).toBeUndefined();
    expect(await db.ocr.count()).toBe(1);
    expect(await syncNow()).toBeNull();
    expect(api.upload.mock.calls.map((call) => call[0])).toEqual([
      'alice/hash', 'alice/hash.ocr.json.gz', 'alice/hash.ocr.json.gz',
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
