import { startAiCall } from '../lib/aiUsage';
import { ocrPeakUsdPerPage } from '../lib/costPricing';
import { HttpError } from '../lib/util';
import type { OcrBatchRequest, OcrBatchResponse, OcrExtractedImage, OcrPageResult, OcrProvider } from './provider';

const DEFAULT_MISTRAL_BASE_URL = 'https://api.mistral.ai';
const DEFAULT_MISTRAL_OCR_MODEL = 'mistral-ocr-2512';
const REQUEST_TIMEOUT_MS = 90_000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGES_PER_PAGE = 12;
const MAX_INLINE_PDF_BYTES = 18 * 1024 * 1024;

interface MistralOcrImageWire {
  id?: unknown;
  top_left_x?: unknown;
  top_left_y?: unknown;
  bottom_right_x?: unknown;
  bottom_right_y?: unknown;
  image_base64?: unknown;
}

interface MistralOcrPageWire {
  index?: unknown;
  markdown?: unknown;
  images?: unknown;
  dimensions?: {
    dpi?: unknown;
    height?: unknown;
    width?: unknown;
  };
}

interface MistralOcrEnvelope {
  id?: unknown;
  model?: unknown;
  pages?: unknown;
  usage_info?: {
    pages_processed?: unknown;
    doc_size_bytes?: unknown;
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(raw: string): Uint8Array | null {
  const stripped = raw.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!stripped || stripped.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 16) return null;
  try {
    const bin = atob(stripped);
    if (bin.length === 0 || bin.length > MAX_IMAGE_BYTES) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function detectImageMime(bytes: Uint8Array): OcrExtractedImage['mime'] | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function normalizedBbox(
  img: MistralOcrImageWire,
  dim?: { width: number; height: number },
): [number, number, number, number] | undefined {
  const x0 = typeof img.top_left_x === 'number' ? img.top_left_x : null;
  const y0 = typeof img.top_left_y === 'number' ? img.top_left_y : null;
  const x1 = typeof img.bottom_right_x === 'number' ? img.bottom_right_x : null;
  const y1 = typeof img.bottom_right_y === 'number' ? img.bottom_right_y : null;
  if (x0 === null || y0 === null || x1 === null || y1 === null) return undefined;
  if (!dim || dim.width <= 0 || dim.height <= 0) return undefined;
  const clamp = (v: number) => Math.max(0, Math.min(1, Number(v.toFixed(4))));
  return [clamp(x0 / dim.width), clamp(y0 / dim.height), clamp(x1 / dim.width), clamp(y1 / dim.height)];
}

export class MistralOcrProvider implements OcrProvider {
  readonly name = 'mistral';
  readonly model: string;
  private readonly baseUrl: string;

  constructor(env: Pick<Env, 'MISTRAL_OCR_MODEL' | 'MISTRAL_BASE_URL'>) {
    this.model = (env.MISTRAL_OCR_MODEL || DEFAULT_MISTRAL_OCR_MODEL).trim() || DEFAULT_MISTRAL_OCR_MODEL;
    this.baseUrl = (env.MISTRAL_BASE_URL || DEFAULT_MISTRAL_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_MISTRAL_BASE_URL;
  }

  isConfigured(env: Env): boolean {
    return Boolean(env.MISTRAL_API_KEY?.trim());
  }

  usdPerPage(): number {
    return ocrPeakUsdPerPage('mistral', this.model) ?? 0.002;
  }

  async recognizeBatch(env: Env, req: OcrBatchRequest): Promise<OcrBatchResponse> {
    const apiKey = env.MISTRAL_API_KEY?.trim();
    if (!apiKey) {
      throw new HttpError(503, 'ocr_unavailable', '当前部署尚未配置云端 OCR 服务密钥。');
    }

    let documentUrl: string;
    let sendPagesParam: number[] | undefined;

    if (req.pdfBytes) {
      if (req.pdfBytes.byteLength > MAX_INLINE_PDF_BYTES) {
        throw new HttpError(413, 'ocr_batch_too_large', 'Single OCR batch exceeds inline transfer size limit.');
      }
      documentUrl = `data:application/pdf;base64,${bytesToBase64(req.pdfBytes)}`;
      sendPagesParam = undefined;
    } else if (req.signedPdfUrl) {
      documentUrl = req.signedPdfUrl;
      sendPagesParam = req.pages.map((p) => p - 1);
    } else {
      throw new HttpError(500, 'ocr_source_missing', 'PDF source unavailable for OCR.');
    }

    const payload: Record<string, unknown> = {
      model: this.model,
      document: {
        type: 'document_url',
        document_url: documentUrl,
      },
      include_image_base64: true,
    };
    if (sendPagesParam && sendPagesParam.length > 0) {
      payload.pages = sendPagesParam;
    }

    const usage = await startAiCall(env, {
      ...req.usageContext,
      feature: 'pdf_ocr',
      provider: 'mistral',
      model: this.model,
    });

    let errorCode: string | undefined;
    try {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}/v1/ocr`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
        errorCode = isTimeout ? 'ocr_timeout' : 'ocr_network';
        throw new HttpError(504, errorCode, 'PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。');
      }

      usage.http(res.status);
      if (res.status === 429) {
        errorCode = 'ocr_rate_limited';
        throw new HttpError(429, errorCode, 'PDF 识别请求频率受限，请稍后续跑。');
      }
      if (res.status === 401 || res.status === 403) {
        errorCode = 'ocr_unavailable';
        throw new HttpError(503, errorCode, 'PDF 识别服务暂不可用，请稍后重试。');
      }
      if (!res.ok) {
        errorCode = 'ocr_upstream';
        throw new HttpError(502, errorCode, 'PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。');
      }

      let data: MistralOcrEnvelope;
      try {
        data = (await res.json()) as MistralOcrEnvelope;
      } catch {
        errorCode = 'ocr_invalid_response';
        throw new HttpError(502, errorCode, 'PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。');
      }

      if (!Array.isArray(data.pages)) {
        errorCode = 'ocr_invalid_response';
        throw new HttpError(502, errorCode, 'PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。');
      }

      const rawPages = data.pages as MistralOcrPageWire[];
      const responseModel = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : this.model;
      const billedPages =
        typeof data.usage_info?.pages_processed === 'number' &&
        Number.isSafeInteger(data.usage_info.pages_processed) &&
        data.usage_info.pages_processed >= 0
          ? data.usage_info.pages_processed
          : rawPages.length;

      usage.observe({
        id: data.id,
        model: responseModel,
        usage: {
          ocr_billed_pages: billedPages,
        },
      });

      const pages: OcrPageResult[] = [];
      for (let i = 0; i < rawPages.length; i++) {
        const wire = rawPages[i]!;
        const idx = typeof wire.index === 'number' && Number.isInteger(wire.index) ? wire.index : i;
        let pdfPage: number;
        let subIndex: number | undefined;
        let sourceCrop: [number, number, number, number] | undefined;
        if (req.pageMap && req.pageMap[idx]) {
          pdfPage = req.pageMap[idx]!.pdfPage;
          subIndex = req.pageMap[idx]!.subIndex;
          sourceCrop = req.pageMap[idx]!.sourceCrop;
        } else if (req.pageMap && req.pageMap[i]) {
          pdfPage = req.pageMap[i]!.pdfPage;
          subIndex = req.pageMap[i]!.subIndex;
          sourceCrop = req.pageMap[i]!.sourceCrop;
        } else {
          // When calling Mistral with `pages: [0, 1, ...]`, `wire.index` is the 0-based page index in the source PDF.
          pdfPage = sendPagesParam ? idx + 1 : (req.pages[i] ?? idx + 1);
        }

        const dim =
          wire.dimensions &&
          typeof wire.dimensions.width === 'number' &&
          typeof wire.dimensions.height === 'number' &&
          wire.dimensions.width > 0 &&
          wire.dimensions.height > 0
            ? {
                width: wire.dimensions.width,
                height: wire.dimensions.height,
                dpi: typeof wire.dimensions.dpi === 'number' ? wire.dimensions.dpi : undefined,
              }
            : undefined;

        const images: OcrExtractedImage[] = [];
        if (Array.isArray(wire.images)) {
          for (const rawImg of (wire.images as MistralOcrImageWire[]).slice(0, MAX_IMAGES_PER_PAGE)) {
            if (typeof rawImg.id !== 'string' || !rawImg.id.trim() || typeof rawImg.image_base64 !== 'string') continue;
            const decoded = base64ToBytes(rawImg.image_base64);
            if (!decoded) continue;
            const mime = detectImageMime(decoded);
            if (!mime) continue;
            images.push({
              id: rawImg.id.trim(),
              mime,
              bytes: decoded,
              bbox: normalizedBbox(rawImg, dim),
            });
          }
        }

        pages.push({
          pdfPage,
          ...(subIndex !== undefined ? { subIndex } : {}),
          ...(sourceCrop ? { sourceCrop } : {}),
          markdown: typeof wire.markdown === 'string' ? wire.markdown : '',
          images,
          ...(dim ? { dimensions: dim } : {}),
        });
      }

      return {
        provider: this.name,
        model: responseModel,
        pages,
        billedPages,
      };
    } catch (err) {
      errorCode ??= err instanceof HttpError ? err.code : 'ocr_upstream';
      throw err;
    } finally {
      await usage.finish({ status: errorCode ? 'failed' : 'succeeded', errorCode });
    }
  }
}
