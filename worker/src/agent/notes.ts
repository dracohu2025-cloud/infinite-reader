import type { AskRequest } from "./protocol";
import { safeJson } from "../lib/util";

interface NoteRow {
  id: string;
  book_id: string;
  text: string;
  color: string;
  annotation_id: string | null;
  anchor: string | null;
  created_at: number;
  updated_at: number;
  book_title?: string;
  book_updated_at?: number;
}

interface AnnotationRow {
  id: string;
  book_id: string;
  kind: string;
  color: string;
  anchor: string;
  text: string | null;
  note_id: string | null;
  created_at: number;
  updated_at: number;
  book_title?: string;
  book_updated_at?: number;
}

export interface ReadingNotesQuery {
  userId: string;
  currentBookId: string;
  targetBook?: { id: string; title: string } | null;
  allBooks?: boolean;
  query?: string;
  tag?: string;
  chapter?: number;
  chapterHref?: string;
  start?: number;
  end?: number;
  includeHighlights?: boolean;
  offset?: number;
  limit?: number;
}

export interface ReadingNoteEntry {
  noteId: string | null;
  annotationId: string | null;
  bookId: string;
  bookTitle: string;
  kind: "note" | "highlight" | "underline";
  markKind?: "highlight" | "underline";
  hasNote: boolean;
  chapter: number | null;
  start: number | null;
  end: number | null;
  href?: string;
  quote?: string;
  note?: string;
  tags?: string[];
  createdAt: number;
  updatedAt: number;
}

interface InternalEntry extends ReadingNoteEntry {
  fullQuote?: string;
  fullNote?: string;
  bookOrderUpdatedAt: number;
}

const MAX_QUOTE_CHARS = 1000;
const MAX_NOTE_CHARS = 3000;
const MAX_RESPONSE_CHARS = 24_000;

function clipText(raw: string, max: number): string {
  if (raw.length <= max) return raw;
  let end = max;
  const code = raw.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${raw.slice(0, end).trimEnd()}…`;
}

function asAnchorRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function finiteNonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function finiteNonNegNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function anchorText(anchor: Record<string, unknown> | null, key: string): string | undefined {
  const value = anchor?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stripHash(href: string): string {
  return href.split("#")[0]!.trim();
}

function normalizeTag(raw: string): string | null {
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim().replace(/^(?:[#＃]+\s*)+/u, "").trim().replace(/\s+/g, " ");
  return cleaned || null;
}

function extractTags(anchor: Record<string, unknown> | null): string[] | undefined {
  const raw = anchor?.tags;
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = normalizeTag(item);
    if (!tag) continue;
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length === 5) break;
  }
  return out.length ? out : undefined;
}

function matchesQuery(entry: InternalEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [entry.fullNote ?? "", ...(entry.tags ?? []), entry.fullQuote ?? "", entry.bookTitle, entry.href ?? ""]
    .join("\n")
    .toLowerCase();
  if (haystack.includes(needle)) return true;
  const tokens = needle.split(/\s+/).filter(Boolean);
  return tokens.length > 1 && tokens.every((token) => haystack.includes(token));
}

function matchesLocation(entry: ReadingNoteEntry, params: ReadingNotesQuery): boolean {
  if (params.chapter !== undefined || params.chapterHref) {
    const reqHref = params.chapterHref ? stripHash(params.chapterHref) : undefined;
    const hrefMatch = Boolean(reqHref && entry.href && stripHash(entry.href) === reqHref);
    const chapterMatch = params.chapter !== undefined && entry.chapter === params.chapter;
    if (reqHref && entry.href) {
      if (!hrefMatch) return false;
    } else if (params.chapter !== undefined) {
      if (!chapterMatch) return false;
    } else if (!hrefMatch) {
      return false;
    }
  }
  if (params.start !== undefined || params.end !== undefined) {
    if (entry.start === null || entry.end === null) return false;
    const qStart = params.start ?? 0;
    const qEnd = params.end ?? params.start ?? 0;
    if (qEnd > qStart) {
      if (entry.start === entry.end) return entry.start >= qStart && entry.start <= qEnd;
      return entry.start < qEnd && entry.end > qStart;
    }
    return entry.start <= qStart && entry.end >= qStart;
  }
  return true;
}

function buildEntry(
  bookId: string,
  bookTitle: string,
  bookOrderUpdatedAt: number,
  ann: AnnotationRow | undefined,
  note: NoteRow | undefined,
): InternalEntry | null {
  const annAnchor = ann ? asAnchorRecord(safeJson(ann.anchor)) : null;
  const noteAnchor = note?.anchor ? asAnchorRecord(safeJson(note.anchor)) : null;
  const tags = extractTags(noteAnchor) ?? extractTags(annAnchor);
  const rawNote = note?.text?.trim() ?? "";
  const hasNote = rawNote.length > 0 || Boolean(tags?.length);
  if (!hasNote && (!ann || ann.kind === "judou")) return null;

  const rawQuote = (ann?.text ?? anchorText(annAnchor, "quote") ?? anchorText(noteAnchor, "quote") ?? "").trim();
  const chapter =
    finiteNonNegInt(annAnchor?.chapter ?? annAnchor?.spineIndex ?? noteAnchor?.chapter ?? noteAnchor?.spineIndex) ?? null;
  const start = finiteNonNegNum(annAnchor?.start ?? noteAnchor?.start) ?? null;
  const rawEnd = finiteNonNegNum(annAnchor?.end ?? noteAnchor?.end);
  const end = rawEnd !== null && (start === null || rawEnd >= start) ? rawEnd : start;
  const href = anchorText(annAnchor, "href") ?? anchorText(noteAnchor, "href");
  const markKind = ann?.kind === "highlight" || ann?.kind === "underline" ? ann.kind : undefined;
  const kind: ReadingNoteEntry["kind"] = hasNote ? "note" : markKind ?? "highlight";

  return {
    noteId: note?.id ?? null,
    annotationId: ann?.id ?? note?.annotation_id ?? null,
    bookId,
    bookTitle,
    kind,
    ...(markKind ? { markKind } : {}),
    hasNote,
    chapter,
    start,
    end,
    ...(href ? { href } : {}),
    ...(rawQuote ? { quote: clipText(rawQuote, MAX_QUOTE_CHARS), fullQuote: rawQuote } : {}),
    ...(rawNote ? { note: clipText(rawNote, MAX_NOTE_CHARS), fullNote: rawNote } : {}),
    ...(tags ? { tags } : {}),
    createdAt: note?.created_at ?? ann!.created_at,
    updatedAt: Math.max(note?.updated_at ?? 0, ann?.updated_at ?? 0),
    bookOrderUpdatedAt,
  };
}

function publicEntry(entry: InternalEntry): ReadingNoteEntry {
  const { fullQuote: _fq, fullNote: _fn, bookOrderUpdatedAt: _bu, ...clean } = entry;
  return clean;
}

async function loadEntries(
  env: Env,
  userId: string,
  targetBook: { id: string; title: string } | null | undefined,
  shelfScope: boolean,
): Promise<InternalEntry[]> {
  let noteRows: NoteRow[];
  let annRows: AnnotationRow[];

  if (shelfScope) {
    const [notesRes, annsRes] = await Promise.all([
      env.DB.prepare(
        `SELECT n.id, n.book_id, n.text, n.color, n.annotation_id, n.anchor, n.created_at, n.updated_at,
                b.title AS book_title, b.updated_at AS book_updated_at
         FROM notes n
         INNER JOIN books b ON b.id = n.book_id
         WHERE n.user_id = ?1 AND b.user_id = ?1 AND b.status != 'deleting'`,
      )
        .bind(userId)
        .all<NoteRow>(),
      env.DB.prepare(
        `SELECT a.id, a.book_id, a.kind, a.color, a.anchor, a.text, a.note_id, a.created_at, a.updated_at,
                b.title AS book_title, b.updated_at AS book_updated_at
         FROM annotations a
         INNER JOIN books b ON b.id = a.book_id
         WHERE a.user_id = ?1 AND b.user_id = ?1 AND b.status != 'deleting'
           AND (a.kind != 'judou' OR a.note_id IS NOT NULL)`,
      )
        .bind(userId)
        .all<AnnotationRow>(),
    ]);
    noteRows = notesRes.results;
    annRows = annsRes.results;
  } else {
    const book = targetBook!;
    const [notesRes, annsRes] = await Promise.all([
      env.DB.prepare(
        `SELECT id, book_id, text, color, annotation_id, anchor, created_at, updated_at
         FROM notes WHERE book_id = ?1 AND user_id = ?2`,
      )
        .bind(book.id, userId)
        .all<NoteRow>(),
      env.DB.prepare(
        `SELECT id, book_id, kind, color, anchor, text, note_id, created_at, updated_at
         FROM annotations WHERE book_id = ?1 AND user_id = ?2
           AND (kind != 'judou' OR note_id IS NOT NULL)`,
      )
        .bind(book.id, userId)
        .all<AnnotationRow>(),
    ]);
    noteRows = notesRes.results;
    annRows = annsRes.results;
  }

  const annById = new Map<string, AnnotationRow>();
  const annByNoteId = new Map<string, AnnotationRow>();
  for (const ann of annRows) {
    annById.set(ann.id, ann);
    if (ann.note_id) annByNoteId.set(ann.note_id, ann);
  }

  const pairedAnnIds = new Set<string>();
  const entries: InternalEntry[] = [];

  for (const note of noteRows) {
    const linked =
      (note.annotation_id ? annById.get(note.annotation_id) : undefined) ??
      annByNoteId.get(note.id) ??
      (note.id.startsWith("n_") ? annById.get(note.id.slice(2)) : undefined);
    if (linked) pairedAnnIds.add(linked.id);
    const title = note.book_title ?? linked?.book_title ?? targetBook?.title ?? "";
    const bookUpdated = note.book_updated_at ?? linked?.book_updated_at ?? 0;
    const item = buildEntry(note.book_id, title, bookUpdated, linked, note);
    if (item) entries.push(item);
  }

  for (const ann of annRows) {
    if (pairedAnnIds.has(ann.id)) continue;
    const title = ann.book_title ?? targetBook?.title ?? "";
    const bookUpdated = ann.book_updated_at ?? 0;
    const item = buildEntry(ann.book_id, title, bookUpdated, ann, undefined);
    if (item) entries.push(item);
  }

  return entries;
}

export async function queryReadingNotes(env: Env, params: ReadingNotesQuery) {
  const shelfScope = Boolean(params.allBooks && !params.targetBook);
  const entries = await loadEntries(env, params.userId, params.targetBook, shelfScope);

  entries.sort((a, b) => {
    if (shelfScope) {
      const aCur = a.bookId === params.currentBookId ? 0 : 1;
      const bCur = b.bookId === params.currentBookId ? 0 : 1;
      if (aCur !== bCur) return aCur - bCur;
      if (b.bookOrderUpdatedAt !== a.bookOrderUpdatedAt) return b.bookOrderUpdatedAt - a.bookOrderUpdatedAt;
      if (a.bookId !== b.bookId) return a.bookId.localeCompare(b.bookId);
    }
    // Written notes and tagged notes always sort ahead of highlight-only marks so pagination never hides notes.
    if (a.hasNote !== b.hasNote) return a.hasNote ? -1 : 1;
    const chA = a.chapter ?? Number.MAX_SAFE_INTEGER;
    const chB = b.chapter ?? Number.MAX_SAFE_INTEGER;
    if (chA !== chB) return chA - chB;
    const sA = a.start ?? Number.MAX_SAFE_INTEGER;
    const sB = b.start ?? Number.MAX_SAFE_INTEGER;
    if (sA !== sB) return sA - sB;
    return a.createdAt - b.createdAt;
  });

  const totalNotes = entries.filter((e) => e.hasNote).length;
  const totalHighlightsOnly = entries.length - totalNotes;
  const booksWithNotes = new Set(entries.filter((e) => e.hasNote).map((e) => e.bookId)).size;
  const noteChapters = [...new Set(entries.filter((e) => e.hasNote && e.chapter !== null).map((e) => e.chapter!))].sort((a, b) => a - b);
  const normalizedTag = params.tag ? normalizeTag(params.tag)?.toLocaleLowerCase() ?? null : null;

  const matched = entries.filter((entry) => {
    if (!params.includeHighlights && !entry.hasNote) return false;
    if (normalizedTag && !(entry.tags ?? []).some((t) => t.toLocaleLowerCase() === normalizedTag)) return false;
    if (params.query && !matchesQuery(entry, params.query)) return false;
    if (!matchesLocation(entry, params)) return false;
    return true;
  });

  const offset = Math.max(0, params.offset ?? 0);
  const limit = Math.min(50, Math.max(1, params.limit ?? 30));
  const slice = matched.slice(offset, offset + limit);
  const items: ReadingNoteEntry[] = [];
  let charBudget = 0;
  for (const entry of slice) {
    const pub = publicEntry(entry);
    const size = JSON.stringify(pub).length;
    if (items.length > 0 && charBudget + size > MAX_RESPONSE_CHARS) break;
    items.push(pub);
    charBudget += size;
  }

  const nextOffset = offset + items.length < matched.length ? offset + items.length : null;
  const hasFilters = Boolean(
    params.query || params.tag || params.chapter !== undefined || params.chapterHref || params.start !== undefined || params.end !== undefined,
  );

  let hint: string | undefined;
  if (items.length === 0) {
    if (params.chapter !== undefined && (params.start !== undefined || params.end !== undefined)) {
      const altRange = entries.filter((e) => (params.includeHighlights || e.hasNote) && matchesLocation(e, { ...params, chapter: undefined, chapterHref: undefined }));
      if (altRange.length > 0) {
        const chs = [...new Set(altRange.map((e) => e.chapter).filter((c): c is number => c !== null))];
        hint = `No entries matched chapter ${params.chapter}, likely because server outline index differs from client parser index. Matching offset entries exist in client chapter(s) [${chs.join(", ")}]. Re-call with chapter: ${chs[0] ?? "omitted"} or omit chapter/range filters (prefer includeHighlights: false to list written notes first).`;
      }
    }
    if (!hint && hasFilters && (totalNotes > 0 || (params.includeHighlights && totalHighlightsOnly > 0))) {
      hint = `No entries matched the filter, but ${totalNotes} written note(s)${noteChapters.length ? ` (in client chapters [${noteChapters.join(", ")}])` : ""} and ${totalHighlightsOnly} highlight-only mark(s) exist in this scope. Call get_reading_notes without chapter/range/query filters (keep includeHighlights: false for written notes).`;
    } else if (!hint && !params.includeHighlights && totalHighlightsOnly > 0) {
      hint = `No written notes exist in this scope, but ${totalHighlightsOnly} highlight/underline mark(s) exist without note text. Call get_reading_notes with includeHighlights: true to inspect them.`;
    }
  } else if (nextOffset !== null) {
    hint = `More entries available; pass offset: ${nextOffset} to continue.`;
  }

  return {
    scope: shelfScope ? ("shelf" as const) : ("book" as const),
    bookId: shelfScope ? null : params.targetBook!.id,
    bookTitle: shelfScope ? null : params.targetBook!.title,
    notes: items,
    matchedCount: matched.length,
    returnedCount: items.length,
    hasMore: nextOffset !== null,
    nextOffset,
    summary: {
      totalNotes,
      totalHighlightsOnly,
      ...(shelfScope ? { booksWithNotes } : noteChapters.length ? { noteChapters } : {}),
    },
    ...(hint ? { hint } : {}),
    note: "Reading notes and highlights are the user's private annotations, not numbered [n] book citations. Cite book passages separately via read_book_passage/search_book when verifying text; never invent notes and never send private notes to search_web.",
  };
}

function normalizeMatchText(raw: string): string {
  return raw.replace(/\s+/g, "").toLowerCase();
}

/** Resolve annotations and inline notes overlapping the active passage selection live from D1. */
export async function findSelectionNotes(
  env: Env,
  userId: string,
  bookId: string,
  selection: AskRequest["selection"],
): Promise<ReadingNoteEntry[]> {
  if (!selection) return [];
  const book = await env.DB.prepare("SELECT id, title FROM books WHERE id = ?1 AND user_id = ?2 AND status != 'deleting'")
    .bind(bookId, userId)
    .first<{ id: string; title: string }>();
  if (!book) return [];

  const anchor = asAnchorRecord(selection.anchor);
  const selChapter = finiteNonNegInt(anchor?.chapter);
  const selStart = finiteNonNegNum(anchor?.start);
  const selEnd = finiteNonNegNum(anchor?.end);

  const allEntries = await loadEntries(env, userId, book, false);

  let matches: InternalEntry[] = [];
  if (selChapter !== null && selStart !== null && selEnd !== null) {
    matches = allEntries.filter((entry) => matchesLocation(entry, {
      userId,
      currentBookId: bookId,
      chapter: selChapter,
      start: selStart,
      end: selEnd,
    }));
  }

  if (matches.length === 0 && selection.text) {
    const normSel = normalizeMatchText(selection.text);
    if (normSel.length >= 6) {
      matches = allEntries.filter((entry) => {
        const normQuote = normalizeMatchText(entry.fullQuote ?? "");
        if (normQuote.length < 6) return false;
        return normSel.includes(normQuote) || normQuote.includes(normSel);
      });
    }
  }

  matches.sort((a, b) => {
    if (a.hasNote !== b.hasNote) return a.hasNote ? -1 : 1;
    return (a.start ?? 0) - (b.start ?? 0);
  });

  return matches.slice(0, 8).map(publicEntry);
}
