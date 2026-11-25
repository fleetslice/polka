import { addFlashcard } from './actions';
import { generate, type BookInsight } from './ai';
import { db } from './db';
import type { Book, Chapter } from './types';

export const insightKey = (bookId: string): string => `${bookId}:book`;

/** Выдержки для толкования: начало каждой главы, пока не наберётся лимит. */
async function excerpts(bookId: string, chapters: Chapter[]): Promise<string> {
  const per = Math.max(600, Math.min(4000, Math.floor(100_000 / Math.max(1, chapters.length))));
  let out = '';
  for (const c of chapters) {
    const content = await db.contents.get([bookId, c.order]);
    if (content?.text.trim()) out += `### ${c.title}\n${content.text.slice(0, per)}\n\n`;
  }
  return out;
}

/** Готовит ИИ-толкование книги один раз и кэширует его; карточки создаются при первом толковании. */
export async function generateBookInsight(book: Book, chapters: Chapter[]): Promise<BookInsight> {
  const res = await generate<BookInsight>({ kind: 'book', title: book.title, author: book.author, excerpts: await excerpts(book.id, chapters) });
  await db.insights.put({ key: insightKey(book.id), bookId: book.id, section: 'summary', content: res.data, model: res.model, createdAt: Date.now() });
  const old = (await db.flashcards.where('bookId').equals(book.id).toArray()).filter((c) => !c.noteId);
  if (!old.length) for (const c of res.data.cards ?? []) await addFlashcard(c.front, c.back, book.id);
  return res.data;
}
