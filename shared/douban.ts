export type DoubanRatingStatus =
  | 'pending'
  | 'matched'
  | 'needs_confirm'
  | 'no_rating'
  | 'not_found'
  | 'unavailable';

export type DoubanMatchKind =
  | 'exact_isbn'
  | 'source_print_edition'
  | 'multi_volume_first'
  | 'work_verified'
  | 'user_confirmed';

export interface DoubanCandidate {
  subjectId: string;
  url: string;
  title: string;
  subtitle?: string | null;
  authors: string[];
  translators: string[];
  publisher: string | null;
  pubDate: string | null;
  isbn: string | null;
  rating: number | null;
  ratingCount: number | null;
  noRating: boolean;
  volumeLabel?: string | null;
  matchReason?: string;
}

/** Lightweight projection returned on shelf listings so the 3D bookshelf can draw spine seals directly. */
export interface DoubanSummary {
  status: DoubanRatingStatus;
  subjectId: string | null;
  url: string | null;
  rating: number | null;
  ratingCount: number | null;
  matchKind: DoubanMatchKind | null;
  volumeLabel: string | null;
  fetchedAt: number | null;
}

/** Full per-book Douban lookup record returned on detail / douban endpoints. */
export interface DoubanRecord extends DoubanSummary {
  title: string | null;
  publisher: string | null;
  pubDate: string | null;
  isbn: string | null;
  translators: string[];
  candidates: DoubanCandidate[];
  volumes: DoubanCandidate[];
  worksUrl: string | null;
  attemptedAt: number | null;
  error: string | null;
  confirmedByUser: boolean;
  resolverVersion: number;
}

export const DOUBAN_RESOLVER_VERSION = 1;

export function doubanSubjectUrl(subjectId: string): string {
  return `https://book.douban.com/subject/${subjectId}/`;
}

/** Strictly extract a numeric Douban book subject ID from a canonical URL or raw ID. */
export function parseDoubanSubjectId(input: string): string | null {
  const trimmed = input.trim();
  if (/^\d{4,12}$/.test(trimmed)) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.hostname.toLowerCase() !== 'book.douban.com') return null;
  const m = /^\/subject\/(\d{4,12})(?:\/|$)/.exec(parsed.pathname);
  return m ? m[1]! : null;
}

/** Extract a canonical Douban subject ID from either /subject/<id>/ or /people/.../annotation/<id>/. */
export function extractDoubanSubjectIdFromSearchUrl(url: string): { subjectId: string; exactPage: boolean; source: 'subject' | 'annotation' } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.hostname.toLowerCase() !== 'book.douban.com') return null;
  const subjectMatch = /^\/subject\/(\d{4,12})(\/?)$/.exec(parsed.pathname);
  if (subjectMatch) return { subjectId: subjectMatch[1]!, exactPage: true, source: 'subject' };
  const subpageMatch = /^\/subject\/(\d{4,12})\/(?:offers|reviews|comments|annotation|buylinks|collections|doings|wishes|discussions?)\b/i.exec(parsed.pathname);
  if (subpageMatch) return { subjectId: subpageMatch[1]!, exactPage: false, source: 'subject' };
  const annMatch = /^\/people\/[^/]+\/annotation\/(\d{4,12})(?:\/|$)/i.exec(parsed.pathname);
  if (annMatch) return { subjectId: annMatch[1]!, exactPage: false, source: 'annotation' };
  return null;
}

export function extractDoubanWorksUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.hostname.toLowerCase() !== 'book.douban.com') {
    return null;
  }
  const m = /^\/works\/(\d{4,12})(?:\/|$)/.exec(parsed.pathname);
  return m ? `https://book.douban.com/works/${m[1]}` : null;
}

/** Only show the spine seal when the book edition is verified/confirmed AND has a positive score. */
export function shouldShowDoubanSpineSeal(d?: DoubanSummary | null): d is DoubanSummary & { rating: number } {
  return !!d && d.status === 'matched' && typeof d.rating === 'number' && Number.isFinite(d.rating) && d.rating > 0 && d.rating <= 10;
}

export function formatDoubanRating(rating: number): string {
  return rating.toFixed(1);
}
