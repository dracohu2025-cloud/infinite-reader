import { startAiCall } from '../lib/aiUsage';
import { ocrPeakUsdPerPage } from '../lib/costPricing';
import { HttpError } from '../lib/util';
import type { OcrBatchRequest, OcrBatchResponse, OcrPageResult, OcrProvider } from './provider';

const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const DEEPSEEK_OCR_MODEL = 'deepseek-ocr';
const REQUEST_TIMEOUT_MS = 175_000;
const MAX_UPLOAD_PDF_BYTES = 95 * 1024 * 1024; // Official DeepSeek limit is 100 MiB

interface DeepSeekOcrPageWire {
  index?: unknown;
  text?: unknown;
  finish_reason?: unknown;
}

interface DeepSeekOcrEnvelope {
  id?: unknown;
  object?: unknown;
  purpose?: unknown;
  page_count?: unknown;
  pages?: unknown;
}

export class DeepSeekOcrProvider implements OcrProvider {
  readonly name = 'deepseek';
  readonly model = DEEPSEEK_OCR_MODEL;
  readonly requiresSubsetPdf = true;
  private readonly baseUrl: string;

  constructor(env: Pick<Env, 'DEEPSEEK_BASE_URL'>) {
    this.baseUrl = (env.DEEPSEEK_BASE_URL || DEFAULT_DEEPSEEK_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_DEEPSEEK_BASE_URL;
  }

  isConfigured(env: Env): boolean {
    return Boolean(env.DEEPSEEK_API_KEY?.trim());
  }

  usdPerPage(): number {
    return ocrPeakUsdPerPage('deepseek', this.model) ?? 0.000225;
  }

  async recognizeBatch(env: Env, req: OcrBatchRequest): Promise<OcrBatchResponse> {
    const apiKey = env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) {
      throw new HttpError(503, 'ocr_unavailable', '当前部署尚未配置云端 OCR 服务密钥。');
    }
    if (!req.pdfBytes || req.pdfBytes.byteLength === 0) {
      throw new HttpError(500, 'ocr_source_missing', 'PDF source unavailable for OCR.');
    }
    if (req.pdfBytes.byteLength > MAX_UPLOAD_PDF_BYTES) {
      throw new HttpError(413, 'ocr_batch_too_large', 'Single OCR batch exceeds DeepSeek 100 MiB limit.');
    }

    const form = new FormData();
    // DeepSeek /v1/tools/ocr accepts strictly `purpose` and `file`; extra fields return HTTP 400.
    form.set('purpose', 'rich_layout_recognition');
    const copy = new Uint8Array(req.pdfBytes.byteLength);
    copy.set(req.pdfBytes);
    form.set('file', new File([copy], 'batch.pdf', { type: 'application/pdf' }));

    const usage = await startAiCall(env, {
      ...req.usageContext,
      feature: 'pdf_ocr',
      provider: 'deepseek',
      model: this.model,
    });

    let errorCode: string | undefined;
    try {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}/v1/tools/ocr`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
          },
          body: form,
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
      if (res.status === 413) {
        errorCode = 'ocr_batch_too_large';
        throw new HttpError(413, errorCode, 'Single OCR batch exceeds provider size limit.');
      }
      if (res.status === 408 || res.status === 504) {
        errorCode = 'ocr_timeout';
        throw new HttpError(504, errorCode, 'PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。');
      }
      if (!res.ok) {
        errorCode = 'ocr_upstream';
        throw new HttpError(502, errorCode, 'PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。');
      }

      let data: DeepSeekOcrEnvelope;
      try {
        // DeepSeek /v1/tools/ocr may prepend keep-alive newline characters before the JSON payload.
        const rawText = (await res.text()).trim();
        data = JSON.parse(rawText) as DeepSeekOcrEnvelope;
      } catch {
        errorCode = 'ocr_invalid_response';
        throw new HttpError(502, errorCode, 'PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。');
      }

      if (!Array.isArray(data.pages)) {
        errorCode = 'ocr_invalid_response';
        throw new HttpError(502, errorCode, 'PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。');
      }

      const rawPages = data.pages as DeepSeekOcrPageWire[];
      const billedPages =
        typeof data.page_count === 'number' && Number.isSafeInteger(data.page_count) && data.page_count >= 0
          ? data.page_count
          : rawPages.length;

      usage.observe({
        id: data.id,
        model: this.model,
        usage: {
          ocr_billed_pages: billedPages,
        },
      });

      const pages: OcrPageResult[] = [];
      for (let i = 0; i < rawPages.length; i++) {
        const wire = rawPages[i]!;
        const idx = typeof wire.index === 'number' && Number.isInteger(wire.index) ? wire.index : i;
        const mapped = req.pageMap?.[idx] ?? req.pageMap?.[i];
        const pdfPage = mapped?.pdfPage ?? req.pages[i] ?? idx + 1;
        const subIndex = mapped?.subIndex;
        const sourceCrop = mapped?.sourceCrop;

        pages.push({
          pdfPage,
          ...(subIndex !== undefined ? { subIndex } : {}),
          ...(sourceCrop ? { sourceCrop } : {}),
          markdown: typeof wire.text === 'string' ? wire.text : '',
          images: [],
        });
      }

      return {
        provider: this.name,
        model: this.model,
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
