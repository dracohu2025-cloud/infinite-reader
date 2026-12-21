export type PodcastSpeaker = 'host' | 'guest';

export interface PodcastTurn {
  speaker: PodcastSpeaker;
  speakerName: string;
  voice: string;
  text: string;
  /** Zero-based index into the chapter's slides[] array for synchronized auto-flip. */
  slideIndex: number;
  startMs: number;
  endMs: number;
}

export interface PodcastResult {
  title: string;
  language: 'zh' | 'en';
  durationMs: number;
  turns: PodcastTurn[];
  audioUrl: string;
  generatedAt: number;
  operationId: string;
}

export interface PodcastState {
  status: 'missing' | 'running' | 'ready' | 'failed' | 'interrupted';
  completed?: number;
  total?: number;
  result?: PodcastResult;
  errorCode?: string;
  enabled?: boolean;
}
