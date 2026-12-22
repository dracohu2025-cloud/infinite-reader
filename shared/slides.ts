/** Content-adaptive visual themes for chapter slide decks (strictly allowlisted CSS classes). */
export type SlideTheme = 'editorial' | 'history' | 'science' | 'philosophy' | 'literature';

/** Strictly allowlisted slide layouts inspired by editorial magazine and infographic templates. */
export const SLIDE_LAYOUTS = [
  'overview',
  'points',
  'spread',
  'quote',
  'numbered',
  'stats',
  'timeline',
  'flow',
  'comparison',
  'hub',
] as const;

export type SlideLayout = (typeof SLIDE_LAYOUTS)[number];

/** Structured content rendered as HTML; model output is never executed as markup. */
export interface ChapterSlide {
  layout: SlideLayout;
  title: string;
  takeaway: string;
  items: { heading: string; text: string }[];
}
export interface SlidesResult {
  title: string;
  theme?: SlideTheme;
  slides: ChapterSlide[];
  generatedAt: number;
  operationId: string;
}
export interface SlidesState {
  status: 'missing' | 'running' | 'ready' | 'failed' | 'interrupted';
  completed?: number;
  total?: number;
  result?: SlidesResult;
  errorCode?: string;
}
