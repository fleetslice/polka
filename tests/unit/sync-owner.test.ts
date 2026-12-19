import { expect, it, vi } from 'vitest';

async function open(id: string | null) {
  vi.resetModules();
  const lib = await import('@/lib/db');
  await lib.selectLibrary(id ? { id } : null);
  return lib.db;
}

it('переход между аккаунтами не переносит книги, очередь, курсор и отметки Storage', async () => {
  const guest = await open(null);
  await guest.shelves.put({ id: 's', name: 'Моя', order: 0, color: '', updatedAt: 1, deviceId: 'a' });
  await guest.outbox.add({ table: 'shelves', key: 's', updatedAt: 1 });
  guest.close();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const bob = await open('bob');
  expect(await bob.outbox.count()).toBe(0);
  bob.close();
  const alice = await open('alice');
  expect(await alice.outbox.count()).toBe(1);
  await alice.meta.put({ key: 'cloud:hash', value: 1 });
  await alice.meta.put({ key: 'sync.cursor.v2', value: 'time' });
  alice.close();
  for (const id of [null, 'bob']) {
    const other = await open(id);
    expect(await other.shelves.count()).toBe(0);
    expect(await other.outbox.count()).toBe(0);
    expect(await other.meta.get('cloud:hash')).toBeUndefined();
    expect(await other.meta.get('sync.cursor.v2')).toBeUndefined();
    other.close();
  }
  const again = await open('alice');
  expect((await again.shelves.get('s'))?.name).toBe('Моя');
  expect(await again.outbox.count()).toBe(1);
  expect(confirm).toHaveBeenCalledTimes(2);
  confirm.mockRestore();
  again.close();
});
