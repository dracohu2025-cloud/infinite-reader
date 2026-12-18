import type { OcrScope, PdfOcrEstimate, PdfOcrState } from '../../../shared/pdfOcr.ts'
import { api, jsonBody } from './http.ts'

const enc = encodeURIComponent

export interface OcrEstimateParams {
  scope?: OcrScope
  ranges?: string
  splitSpread?: boolean
}

export interface OcrStartParams {
  scope?: OcrScope
  ranges?: string
  splitSpread?: boolean
  resume?: boolean
}

export const ocrApi = {
  estimate(bookId: string, params: OcrEstimateParams = {}, signal?: AbortSignal): Promise<PdfOcrEstimate> {
    const q = new URLSearchParams()
    if (params.scope) q.set('scope', params.scope)
    if (params.ranges) q.set('ranges', params.ranges)
    if (params.splitSpread !== undefined) q.set('splitSpread', params.splitSpread ? '1' : '0')
    const qs = q.toString()
    return api<PdfOcrEstimate>(`/books/${enc(bookId)}/ocr/estimate${qs ? `?${qs}` : ''}`, { signal })
  },

  status(bookId: string, signal?: AbortSignal): Promise<PdfOcrState> {
    return api<PdfOcrState>(`/books/${enc(bookId)}/ocr`, { signal })
  },

  start(bookId: string, params: OcrStartParams = {}): Promise<PdfOcrState> {
    return api<PdfOcrState>(`/books/${enc(bookId)}/ocr`, {
      method: 'POST',
      body: jsonBody(params),
    })
  },

  cancel(bookId: string): Promise<PdfOcrState> {
    return api<PdfOcrState>(`/books/${enc(bookId)}/ocr/cancel`, {
      method: 'POST',
      body: '{}',
    })
  },
}
