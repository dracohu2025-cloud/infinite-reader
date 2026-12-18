import type { AiUsageContext } from '../lib/aiUsage';
import type { ReadingDirection } from '../../../shared/pdfProfile';
import { DeepSeekOcrProvider } from './deepseek';
import { MistralOcrProvider } from './mistral';

export interface OcrExtractedImage {
  /** Provider-local image reference inside page markdown (e.g. "img-0.jpeg"). */
  id: string;
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  bytes: Uint8Array;
  width?: number;
  height?: number;
  /** Normalized [x0, y0, x1, y1] bounding box in [0, 1]. */
  bbox?: [number, number, number, number];
}

export interface OcrPageResult {
  /** 1-based physical PDF page number. */
  pdfPage: number;
  /** 0 or 1 when a 2-up spread physical page was split into two logical halves. */
  subIndex?: number;
  /** Normalized [x0, y0, x1, y1] slice on the physical page when split from a 2-up spread. */
  sourceCrop?: [number, number, number, number];
  markdown: string;
  images: OcrExtractedImage[];
  dimensions?: { width: number; height: number; dpi?: number };
}

export interface OcrStoredImageRef {
  /** Provider-local reference inside markdown (e.g. "img-0.jpeg"). */
  sourceId: string;
  /** Stored R2 asset filename under `doc/assets/{assetId}`. */
  assetId: string;
  width?: number;
  height?: number;
  bbox?: [number, number, number, number];
}

export interface OcrStoredPageResult {
  pdfPage: number;
  subIndex?: number;
  sourceCrop?: [number, number, number, number];
  markdown: string;
  images: OcrStoredImageRef[];
}

export interface OcrBatchRequest {
  bookId: string;
  userId: string;
  fileKey: string;
  /** Short-lived signed HTTPS URL to the original PDF when direct URL submission is possible. */
  signedPdfUrl: string | null;
  /** Pre-subsetted or spread-split mini-PDF bytes when URL submission is unavailable, splitSpread is enabled, or provider requires multipart upload. */
  pdfBytes?: Uint8Array;
  /** 1-based physical PDF page numbers requested for this batch. */
  pages: number[];
  /** Mapping from 0-based page index inside `pdfBytes` back to `{ pdfPage, subIndex, sourceCrop }`. */
  pageMap?: { pdfPage: number; subIndex?: number; sourceCrop?: [number, number, number, number] }[];
  splitSpread?: boolean;
  readingDirection?: ReadingDirection;
  usageContext: AiUsageContext;
}

export interface OcrBatchResponse {
  provider: string;
  model: string;
  pages: OcrPageResult[];
  billedPages: number;
}

export interface OcrProvider {
  readonly name: string;
  readonly model: string;
  /** When true, the worker always builds a compact subset PDF batch to submit directly. */
  readonly requiresSubsetPdf?: boolean;
  isConfigured(env: Env): boolean;
  usdPerPage(): number;
  recognizeBatch(env: Env, req: OcrBatchRequest): Promise<OcrBatchResponse>;
}

export function getDefaultOcrProvider(env: Env): OcrProvider {
  const pref = (env.OCR_PROVIDER || 'deepseek').trim().toLowerCase();
  if (pref === 'mistral') return new MistralOcrProvider(env);
  if (pref === 'auto') {
    const deepseek = new DeepSeekOcrProvider(env);
    if (deepseek.isConfigured(env)) return deepseek;
    const mistral = new MistralOcrProvider(env);
    if (mistral.isConfigured(env)) return mistral;
    return deepseek;
  }
  return new DeepSeekOcrProvider(env);
}
