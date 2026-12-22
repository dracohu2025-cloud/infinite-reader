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
