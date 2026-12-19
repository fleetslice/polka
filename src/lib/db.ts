import Dexie, { type Table } from 'dexie';
import type {
  AiInsight, Book, Bookmark, Chapter, ChapterContent, ChapterProgress, CloudSource, Device,
  Flashcard, Highlight, ImportJob, Note, Position, ReadingSession, Shelf,
} from './types';

export interface StoredFile { bookId: string; name: string; type: string; blob: Blob }
export interface Meta { key: string; value: unknown }
/** Распознанный текст страницы скана: строки со словами в долях ширины и высоты страницы. */
export interface OcrWord { t: string; x0: number; y0: number; x1: number; y1: number }
export interface OcrPage { bookId: string; page: number; lines: OcrWord[][]; paragraphs: string[] }
/** Очередь изменений для досинхронизации с сервером, когда появится сеть. */
export interface OutboxItem { seq?: number; table: string; key: string; updatedAt: number }

export class PolkaDB extends Dexie {
  books!: Table<Book, string>;
  files!: Table<StoredFile, string>;
  shelves!: Table<Shelf, string>;
  chapters!: Table<Chapter, string>;
  contents!: Table<ChapterContent, [string, number]>;
  chapterProgress!: Table<ChapterProgress, [string, string]>;
  positions!: Table<Position, [string, string]>;
  sessions!: Table<ReadingSession, string>;
  highlights!: Table<Highlight, string>;
  notes!: Table<Note, string>;
  flashcards!: Table<Flashcard, string>;
  bookmarks!: Table<Bookmark, string>;
  devices!: Table<Device, string>;
  insights!: Table<AiInsight, string>;
  jobs!: Table<ImportJob, string>;
  cloudSources!: Table<CloudSource, string>;
  meta!: Table<Meta, string>;
  ocr!: Table<OcrPage, [string, number]>;
  outbox!: Table<OutboxItem, number>;

  constructor(name = 'polka') {
    super(name);
    this.version(1).stores({
      books: 'id, shelfId, hash, lastReadAt, createdAt, updatedAt',
      files: 'bookId',
      shelves: 'id, order, updatedAt',
      chapters: 'id, bookId, [bookId+order]',
      contents: '[bookId+order], bookId',
      chapterProgress: '[bookId+chapterId], bookId, updatedAt',
      positions: '[bookId+deviceId], bookId, updatedAt',
      sessions: 'id, bookId, endedAt, updatedAt',
      highlights: 'id, bookId, [bookId+chapter], updatedAt',
      notes: 'id, bookId, kind, createdAt, updatedAt',
      flashcards: 'id, noteId, bookId, dueAt, updatedAt',
      bookmarks: 'id, bookId, updatedAt',
      devices: 'id, updatedAt',
      insights: 'key, bookId',
      jobs: 'id, createdAt',
      cloudSources: 'id',
      meta: 'key',
      outbox: '++seq, [table+key]',
    });
    this.version(2).stores({ ocr: '[bookId+page], bookId' });
  }
}

export let db = new PolkaDB();
export let libraryOwner: string | null = null;

// Выбор до монтирования экранов. Старую IndexedDB не копируем и не удаляем.
// При смене сессии перезагружаем страницу, чтобы завершавшиеся операции
// старого пользователя не получили ссылку на новую базу.
export async function selectLibrary(user: { id: string; email?: string } | null): Promise<void> {
  const legacy = db;
  const key = 'library.owner';
  const separate = 'library.separate:' + user?.id;
  const owner = (await legacy.meta.get(key))?.value;
  let claim = false;
  if (user && !owner && !(await legacy.meta.get(separate))) {
    const populated = await legacy.books.count() || await legacy.notes.count() || await legacy.shelves.count()
      || await legacy.outbox.filter((item) => item.table !== 'devices').count();
    claim = !populated || window.confirm(
      'Привязать местную библиотеку и отправить её в аккаунт ' + (user.email ?? user.id) +
      '? Подтверждай только для своей библиотеки. При отмене откроется отдельная база, местная останется доступна после выхода.');
  }
  const name = await legacy.transaction('rw', legacy.meta, async () => {
    const current = (await legacy.meta.get(key))?.value;
    if (!user) return current ? 'polka:guest' : 'polka';
    if (current === user.id) return 'polka';
    if (!current && claim && !(await legacy.meta.get(separate))) {
      await legacy.meta.put({ key, value: user.id });
      return 'polka';
    }
    await legacy.meta.put({ key: separate, value: true });
    return 'polka:user:' + user.id;
  });
  if (name !== legacy.name) {
    legacy.close();
    db = new PolkaDB(name);
  }
  libraryOwner = user?.id ?? null;
}

export const uid = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** Таблицы, которые синхронизируются между устройствами. */
export const SYNCED_TABLES = [
  'books', 'shelves', 'chapterProgress', 'positions', 'sessions',
  'highlights', 'notes', 'flashcards', 'bookmarks', 'devices',
] as const;
export type SyncedTable = (typeof SYNCED_TABLES)[number];
