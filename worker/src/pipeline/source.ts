import { canonicalChapterPlainText, isCanonicalDocV1, type CanonicalDocV1 } from '../../../shared/canonicalDoc';
import { HttpError } from '../lib/util';

export interface BookSourceRef {
  id: string;
  user_id: string;
  format?: string | null;
  file_key: string;
  text_doc_key?: string | null;
  ocr_doc_key?: string | null;
}

/**
 * Load the best available CanonicalDocV1 for a PDF book (prefers OCR over text-layer).
 * Returns null if no canonical structured document has been generated yet.
 */
export async function loadCanonicalDoc(env: Env, book: Pick<BookSourceRef, 'ocr_doc_key' | 'text_doc_key'>): Promise<CanonicalDocV1 | null> {
  const keys = [book.ocr_doc_key, book.text_doc_key].filter((k): k is string => Boolean(k));
  for (const key of keys) {
    const obj = await env.BOOKS.get(key);
    if (!obj) continue;
    try {
      const parsed = await obj.json();
      if (isCanonicalDocV1(parsed)) return parsed;
    } catch {
      /* try next fallback */
    }
  }
  return null;
}

/** Extract ordered plain text for every chapter in a CanonicalDocV1. */
export function canonicalDocFullText(doc: CanonicalDocV1): string {
  return doc.chapters.map((ch) => canonicalChapterPlainText(ch)).filter(Boolean).join('\n\n');
}

/** Delete all derived objects under `users/{userId}/books/{bookId}/` (docs, OCR batches, assets, caches). */
export async function deleteBookDerivedObjects(bucket: R2Bucket, userId: string, bookId: string): Promise<void> {
  const prefix = `users/${userId}/books/${bookId}/`;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/** Ensure a PDF book has an extracted/OCR canonical document before invoking chapter-based AI features. */
export async function requireCanonicalDoc(env: Env, book: BookSourceRef): Promise<CanonicalDocV1> {
  const doc = await loadCanonicalDoc(env, book);
  if (!doc || doc.chapters.length === 0) {
    throw new HttpError(422, 'pdf_text_unavailable', '该 PDF 尚未提取到可用文本。请等待解析完成，或先进行 OCR 识别后再试。');
  }
  return doc;
}
