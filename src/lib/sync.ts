import { db, libraryOwner, SYNCED_TABLES, type SyncedTable } from './db';
import type { Synced } from './types';

/**
 * Синхронизация last-write-wins.
 * Между вкладками одного браузера работает сама: IndexedDB общая, Dexie рассылает изменения.
 * Между устройствами — через Supabase (если заданы NEXT_PUBLIC_SUPABASE_URL / ANON_KEY):
 * исходящие изменения копятся в очереди outbox (в том числе офлайн) и уходят при появлении сети,
 * входящие приходят через Realtime и первичную догрузку.
 */

export const syncConfigured = (): boolean =>
  !!process.env.NEXT_PUBLIC_SUPABASE_URL && !!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

/** true — входящая запись новее локальной. При равном времени побеждает больший deviceId (детерминированно). */
export function remoteWins(local: Synced | undefined, remote: Synced): boolean {
  if (!local) return true;
  if (remote.updatedAt !== local.updatedAt) return remote.updatedAt > local.updatedAt;
  return remote.deviceId > local.deviceId;
}

export const keyOf = (table: SyncedTable, row: Record<string, unknown>): string => {
  if (table === 'chapterProgress') return `${row.bookId}|${row.chapterId}`;
  if (table === 'positions') return `${row.bookId}|${row.deviceId}`;
  return String(row.id);
};

const dexieKey = (table: SyncedTable, key: string): string | [string, string] =>
  table === 'chapterProgress' || table === 'positions' ? (key.split('|') as [string, string]) : key;

/** Применяет входящую запись, если она новее локальной. Возвращает true, если запись принята. */
export async function applyRemote(table: SyncedTable, row: Synced & Record<string, unknown>): Promise<boolean> {
  const t = db.table(table);
  return db.transaction('rw', t, async () => {
    const local = (await t.get(dexieKey(table, keyOf(table, row)) as never)) as Synced | undefined;
    if (!remoteWins(local, row)) return false;
    await t.put(row);
    return true;
  });
}

type SupabaseClient = import('@supabase/supabase-js').SupabaseClient;
let client: SupabaseClient | null = null;

export async function supabase(): Promise<SupabaseClient | null> {
  if (!syncConfigured()) return null;
  if (!client) {
    const { createClient } = await import('@supabase/supabase-js');
    client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);
  }
  return client;
}

// Фиксируем токен на время обмена. Смена сессии в другой вкладке
// не должна отправить следующую запись от имени другого владельца.
export async function exchangeSession() {
  const auth = await supabase();
  if (!auth || !libraryOwner) return null;
  const { data: { session }, error } = await auth.auth.getSession();
  if (error) throw error;
  if (!session || session.user.id !== libraryOwner) throw new Error('Сессия изменилась. Обнови страницу.');
  const { createClient } = await import('@supabase/supabase-js');
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    accessToken: async () => session.access_token,
  });
  return { sb, userId: libraryOwner };
}

export async function pushOutbox(sb: SupabaseClient): Promise<number> {
  // Снимок очереди: новые правки получают новый seq и остаются на следующий обмен.
  const items = await db.outbox.orderBy('seq').toArray();
  let sent = 0;
  for (const item of items) {
    if (!SYNCED_TABLES.includes(item.table as SyncedTable)) {
      throw new Error('Неизвестная таблица в очереди: ' + item.table);
    }
    const table = item.table as SyncedTable;
    const row = (await db.table(table).get(dexieKey(table, item.key) as never)) as (Synced & Record<string, unknown>) | undefined;
    if (table === 'books' && row?.deleted) {
      await db.outbox.delete(item.seq!);
      continue;
    }
    if (row) {
      const { error } = await sb.rpc('upsert_record', {
        p_tbl: table, p_key: item.key, p_data: row, p_updated_at: row.updatedAt, p_device_id: row.deviceId,
      });
      if (error) throw new Error(error.message);
    }
    await db.outbox.delete(item.seq!);
    sent += 1;
  }
  return sent;
}

export async function pullAll(sb: SupabaseClient): Promise<number> {
  // Курсор — серверное время приёма записи (synced_at), а не клиентское updated_at:
  // запись, сделанная офлайн «в прошлом», всё равно окажется после курсора, когда доедет до сервера.
  const since = ((await db.meta.get('sync.cursor.v2'))?.value as string | undefined) ?? '1970-01-01T00:00:00Z';
  let applied = 0;
  let from = 0;
  let maxSeen = since;
  for (;;) {
    const { data, error } = await sb.from('records').select('tbl,data,synced_at').gte('synced_at', since)
      .order('synced_at').order('tbl').order('key').range(from, from + 499);
    if (error || !data) throw new Error(error?.message ?? 'Нет ответа от Supabase.');
    for (const r of data as { tbl: string; data: Synced & Record<string, unknown>; synced_at: string }[]) {
      if (SYNCED_TABLES.includes(r.tbl as SyncedTable) && (await applyRemote(r.tbl as SyncedTable, r.data))) applied += 1;
      if (r.synced_at > maxSeen) maxSeen = r.synced_at;
    }
    if (data.length < 500) break;
    from += 500;
  }
  await db.meta.put({ key: 'sync.cursor.v2', value: maxSeen });
  return applied;
}

/* ── Вход владельца ── */

export async function currentEmail(): Promise<string | null> {
  const sb = await supabase();
  if (!sb) return null;
  const { data } = await sb.auth.getSession();
  return data.session?.user.email ?? null;
}

/** Вход по e-mail и паролю. Возвращает текст ошибки или null. */
export async function signIn(email: string, password: string): Promise<string | null> {
  const sb = await supabase();
  if (!sb) return 'Синхронизация не настроена.';
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (!error) return null;
  if (/confirm/i.test(error.message)) return 'Почта ещё не подтверждена: открой письмо от Supabase и нажми на ссылку, потом войди снова.';
  if (/invalid/i.test(error.message)) return 'Неверная почта или пароль. Если аккаунта ещё нет — нажми «Создать аккаунт».';
  return `Не получилось войти: ${error.message}`;
}

/** Регистрация. 'confirm' — нужно подтвердить почту по ссылке из письма. */
export async function signUp(email: string, password: string): Promise<{ error: string | null; confirm: boolean }> {
  const sb = await supabase();
  if (!sb) return { error: 'Синхронизация не настроена.', confirm: false };
  const { data, error } = await sb.auth.signUp({ email, password });
  if (error) return { error: /registered/i.test(error.message) ? 'Такой аккаунт уже есть — нажми «Войти».' : `Не получилось создать аккаунт: ${error.message}`, confirm: false };
  return { error: null, confirm: !data.session };
}

export async function signOut(): Promise<void> {
  const result = await (await supabase())?.auth.signOut({ scope: 'local' });
  if (result?.error) throw result.error;
}

/** Подписка на вход и выход. Возвращает функцию отписки. */
export function onAuth(cb: (email: string | null) => void): () => void {
  let unsub = (): void => {};
  let stopped = false;
  void supabase().then((sb) => {
    if (!sb || stopped) return;
    void sb.auth.getSession().then(({ data }) => cb(data.session?.user.email ?? null));
    const { data } = sb.auth.onAuthStateChange((_event, session) => cb(session?.user.email ?? null));
    unsub = () => data.subscription.unsubscribe();
  });
  return () => {
    stopped = true;
    unsub();
  };
}

let active: Promise<string | null> | undefined;

export function syncNow(): Promise<string | null> {
  return active ??= exchange().finally(() => { active = undefined; });
}

async function exchange(): Promise<string | null> {
  try {
    if (!navigator.onLine) return 'Нет сети. Изменения сохранены на устройстве.';
    const session = await exchangeSession();
    if (!session) return 'Сначала войди в аккаунт.';
    const { sb } = session;
    await pushOutbox(sb);
    await pullAll(sb);
    const { uploadAll } = await import('./cloudFiles');
    const files = await uploadAll();
    const pending = await db.outbox.count();
    if (files.length || pending) {
      if (pending) files.push('В очереди изменений: ' + pending);
      return files.join(' · ');
    }
    await db.meta.put({ key: 'sync.lastOk', value: Date.now() });
    return null;
  } catch (e) {
    return e instanceof Error && e.message ? e.message : 'Обмен прерван. Повторим при следующей синхронизации.';
  }
}

/** Запускает фоновую синхронизацию. Возвращает функцию остановки. */
export function startSync(): () => void {
  if (!syncConfigured() || typeof window === 'undefined') return () => {};
  let stopped = false;
  let channel: { unsubscribe: () => void } | null = null;
  const tick = async (): Promise<void> => {
    if (!stopped && libraryOwner && navigator.onLine) await syncNow();
  };
  // Канал Realtime открывается после входа (RLS отдаёт строки только владельцу) и закрывается при выходе.
  const stopAuth = onAuth((email) => {
    void (async () => {
      const sb = await supabase();
      if (!sb || stopped) return;
      if (!email || !libraryOwner) {
        channel?.unsubscribe();
        channel = null;
        return;
      }
      channel ??= sb.channel('records').on('postgres_changes', { event: '*', schema: 'public', table: 'records', filter: 'user_id=eq.' + libraryOwner }, (payload) => {
        const r = payload.new as { user_id?: string; tbl?: string; data?: Synced & Record<string, unknown> };
        if (r?.user_id === libraryOwner && r.tbl && r.data && SYNCED_TABLES.includes(r.tbl as SyncedTable)) void applyRemote(r.tbl as SyncedTable, r.data);
      }).subscribe();
      await tick();
    })();
  });
  const timer = window.setInterval(() => void tick(), 20_000);
  const onOnline = (): void => void tick();
  window.addEventListener('online', onOnline);
  return () => {
    stopped = true;
    stopAuth();
    window.clearInterval(timer);
    window.removeEventListener('online', onOnline);
    channel?.unsubscribe();
  };
}
