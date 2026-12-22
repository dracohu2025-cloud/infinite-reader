import type { SlidesResult } from './slides';

export type PodcastSpeaker = 'host' | 'guest';

export interface PodcastTurn {
  speaker: PodcastSpeaker;
  speakerName: string;
  voice: string;
  /** Clean spoken dialogue without TTS control tags (safe to display as captions). */
  text: string;
  /** Zero-based index into the active deck's slides[] array for synchronized auto-flip. */
  slideIndex: number;
  /** Optional zero-based index into the active slide's items[] for live card spotlight. */
  focusItem?: number | null;
  /** Speech start timestamp (ms) in audio.mp3. */
  startMs: number;
  /** Speech end timestamp (ms) in audio.mp3. */
  endMs: number;
  /** Optional slide-flip cue timestamp (ms); leads startMs slightly during cross-slide pauses. */
  cueAtMs?: number;
}

export interface PodcastResult {
  version?: 1 | 2;
  title: string;
  language: 'zh' | 'en';
  durationMs: number;
  turns: PodcastTurn[];
  /** V2 1:1 slide deck generated directly from the podcast script groups. */
  deck?: SlidesResult;
  audioUrl: string;
  generatedAt: number;
  operationId: string;
}

export type PodcastStage = 'draft' | 'polish' | 'deck' | 'audio';

export interface PodcastState {
  status: 'missing' | 'running' | 'ready' | 'failed' | 'interrupted';
  stage?: PodcastStage;
  completed?: number;
  total?: number;
  result?: PodcastResult;
  /** Present when a recorded video version has been saved for this podcast operation. */
  videoUrl?: string;
  videoContentType?: 'video/mp4' | 'video/webm';
  videoSizeBytes?: number;
  errorCode?: string;
  enabled?: boolean;
}

export interface PodcastShareState {
  shared: boolean;
  /** Absolute share URL resolved on the server (fallback/API consumers). */
  url?: string;
  /** Relative share path (`/s/<token>`) so browsers always copy the active origin. */
  path?: string;
  createdAt?: number;
}

export type SharedPodcastTurn = Omit<PodcastTurn, 'voice'>;
export type SharedSlideDeck = Omit<SlidesResult, 'operationId' | 'generatedAt'>;

/**
 * Strictly allowlisted public payload returned by GET /api/shared/podcast/:token.
 * Must never expose bookId, userId, chapter target, operationId, or any other book content.
 */
export interface SharedPodcastPayload {
  title: string;
  bookTitle: string;
  language: 'zh' | 'en';
  durationMs: number;
  turns: SharedPodcastTurn[];
  deck: SharedSlideDeck;
  audioUrl: string;
}

export const SHARED_PODCAST_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function sharedPodcastTokenFromPath(pathname: string): string | null {
  const m = /^\/s\/([^/]+)\/?$/.exec(pathname);
  if (!m) return null;
  try {
    const raw = decodeURIComponent(m[1]!);
    return SHARED_PODCAST_TOKEN_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}
