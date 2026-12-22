import type { PodcastShareState } from '../../../shared/podcast';
import { primaryDatabase } from '../lib/readReplication';
import { now, randomToken, requireSecret, sha256Hex } from '../lib/util';

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface PodcastShareRow {
  token_hash: string;
  operation_id: string;
  book_id: string;
  user_id: string;
  target: string;
  token_enc: string;
  created_at: number;
}

export interface ActiveSharedPodcastRow {
  operation_id: string;
  book_id: string;
  user_id: string;
  target: string;
  book_title: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function deriveTokenKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`podcast-share-token-v1:${secret}`));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptShareToken(secret: string, rawToken: string): Promise<string> {
  const key = await deriveTokenKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(rawToken)));
  return `${bytesToBase64Url(iv)}.${bytesToBase64Url(cipher)}`;
}

export async function decryptShareToken(secret: string, tokenEnc: string): Promise<string | null> {
  const dot = tokenEnc.indexOf('.');
  if (dot <= 0 || tokenEnc.indexOf('.', dot + 1) !== -1) return null;
  const iv = base64UrlToBytes(tokenEnc.slice(0, dot));
  const cipher = base64UrlToBytes(tokenEnc.slice(dot + 1));
  if (!iv || iv.byteLength !== 12 || !cipher || cipher.byteLength < 16) return null;
  try {
    const key = await deriveTokenKey(secret);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, cipher as BufferSource);
    return dec.decode(plain);
  } catch {
    return null;
  }
}

export function buildSharePath(token: string): string {
  return `/s/${encodeURIComponent(token)}`;
}

export async function shareStateFromRow(env: Env, origin: string, row: PodcastShareRow | null): Promise<PodcastShareState> {
  if (!row) return { shared: false };
  const secret = env.SESSION_SECRET;
  const rawToken = secret && secret.length >= 16 ? await decryptShareToken(secret, row.token_enc) : null;
  if (!rawToken) return { shared: true, createdAt: row.created_at };
  const path = buildSharePath(rawToken);
  return { shared: true, path, url: `${origin}${path}`, createdAt: row.created_at };
}

export const readPodcastShareByOp = (db: D1Database, operationId: string, bookId: string, userId: string, target: string) =>
  primaryDatabase(db)
    .prepare('SELECT * FROM podcast_shares WHERE operation_id = ? AND book_id = ? AND user_id = ? AND target = ?')
    .bind(operationId, bookId, userId, target)
    .first<PodcastShareRow>();

export async function createOrGetPodcastShare(
  env: Env,
  origin: string,
  params: { operationId: string; bookId: string; userId: string; target: string; forceNew?: boolean },
): Promise<PodcastShareState> {
  const db = primaryDatabase(env.DB);
  const secret = requireSecret(env);
  if (params.forceNew) {
    await db
      .prepare('DELETE FROM podcast_shares WHERE operation_id = ? AND book_id = ? AND user_id = ? AND target = ?')
      .bind(params.operationId, params.bookId, params.userId, params.target)
      .run();
  } else {
    const existing = await readPodcastShareByOp(db, params.operationId, params.bookId, params.userId, params.target);
    if (existing) {
      const state = await shareStateFromRow(env, origin, existing);
      if (state.url) return state;
      // Secret rotated or corrupted ciphertext; replace atomically with a fresh share token.
      await db
        .prepare('DELETE FROM podcast_shares WHERE token_hash = ? AND operation_id = ?')
        .bind(existing.token_hash, params.operationId)
        .run();
    }
  }
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const tokenEnc = await encryptShareToken(secret, token);
  const createdAt = now();
  await db
    .prepare(
      'INSERT OR IGNORE INTO podcast_shares (token_hash, operation_id, book_id, user_id, target, token_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(tokenHash, params.operationId, params.bookId, params.userId, params.target, tokenEnc, createdAt)
    .run();
  const saved = await readPodcastShareByOp(db, params.operationId, params.bookId, params.userId, params.target);
  return shareStateFromRow(env, origin, saved);
}

export async function deletePodcastShareByOp(db: D1Database, operationId: string): Promise<void> {
  await primaryDatabase(db).prepare('DELETE FROM podcast_shares WHERE operation_id = ?').bind(operationId).run();
}

export async function deletePodcastShareForChapter(db: D1Database, bookId: string, userId: string, target: string): Promise<void> {
  await primaryDatabase(db)
    .prepare('DELETE FROM podcast_shares WHERE book_id = ? AND user_id = ? AND target = ?')
    .bind(bookId, userId, target)
    .run();
}

/**
 * Resolve a raw public share token on the primary database.
 * Enforces that the exact podcast operation is still ready and its owning book is not deleting.
 */
export async function resolveActiveSharedPodcast(db: D1Database, rawToken: string): Promise<ActiveSharedPodcastRow | null> {
  const tokenHash = await sha256Hex(rawToken);
  return primaryDatabase(db)
    .prepare(
      `SELECT s.operation_id, s.book_id, s.user_id, s.target, b.title AS book_title
       FROM podcast_shares s
       JOIN chapter_podcasts p
         ON p.operation_id = s.operation_id
        AND p.book_id = s.book_id
        AND p.user_id = s.user_id
        AND p.target = s.target
        AND p.status = 'ready'
       JOIN books b
         ON b.id = s.book_id
        AND b.user_id = s.user_id
        AND b.status != 'deleting'
       WHERE s.token_hash = ?`,
    )
    .bind(tokenHash)
    .first<ActiveSharedPodcastRow>();
}
